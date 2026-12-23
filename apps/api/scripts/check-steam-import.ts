/**
 * Linking Steam, end to end: linking starts the import, progress is visible
 * from the first poll, a private profile says so, trying again works, and
 * games the matcher isn't sure about can be reached for review.
 *
 * Like check:mcp this needs a migrated database (DATABASE_URL and
 * BETTER_AUTH_SECRET set); a scratch one is best, since it runs the real
 * pg-boss worker. Steam is faked by replacing `fetch`, and nothing else is
 * allowed out, so it needs no keys or network:
 *
 *   pnpm --filter @gm/api check:steam-import
 */
import { randomBytes } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import type { SteamStatus } from "@gm/shared";

process.env.STEAM_API_KEY = "check-steam-import";

const run = randomBytes(4).toString("hex");
const base = 1_500_000_000 + Math.floor(Math.random() * 100_000_000);
const APPS = [0, 1, 2].map((i) => ({ appid: base + i, name: `Known ${i} ${run}`, playtime_forever: i * 60 }));
const UNKNOWN = { appid: base + 3, name: `Zxqv ${run}`, playtime_forever: 5 };

type Profile = "public" | "private" | "broken" | "empty";
let profile: Profile = "private";
let ownedCalls = 0;
let release: (() => void) | null = null; // set to hold Steam's answer back

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
globalThis.fetch = async (input) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("GetPlayerSummaries")) return json({ response: { players: [{ personaname: "Checker" }] } });
  if (url.includes("GetOwnedGames")) {
    ownedCalls += 1;
    if (hold) await new Promise<void>((r) => (release = r));
    if (profile === "private") return json({ response: {} });
    if (profile === "broken") return json({}, 500);
    if (profile === "empty") return json({ response: { game_count: 0 } });
    return json({ response: { game_count: 4, games: [...APPS, UNKNOWN] } });
  }
  return json({}, 503);
};
let hold = false;

const { auth } = await import("../src/auth.js");
const { db, schema } = await import("../src/db/index.js");
const { buildServer } = await import("../src/server.js");
const { startSteamWorkers } = await import("../src/jobs/steam.js");
const { flushEvents } = await import("../src/services/analytics.js");
const { getBoss } = await import("../src/services/queue.js");

let failed = 0;
let passed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok || detail === undefined ? "" : `\n         ${JSON.stringify(detail)}`}`);
}

const app = await buildServer({ logger: false });
const email = `steam-check-${run}@example.test`;
const signUp = await auth.api.signUpEmail({
  body: { email, password: "steam-check-password-123", name: "Steam check" },
  asResponse: true,
});
const cookie = /(?:__Secure-)?better-auth\.session_token=[^;]+/.exec(signUp.headers.get("set-cookie") ?? "")![0];
const [user] = await db.select().from(schema.user).where(eq(schema.user.email, email));
const userId = user!.id;
const games = await db
  .insert(schema.games)
  .values(APPS.map((a) => ({ title: a.name, steamAppId: a.appid })))
  .returning({ id: schema.games.id });

const call = (method: "GET" | "PUT" | "POST" | "PATCH" | "DELETE", url: string, payload?: object) =>
  app.inject({ method, url, headers: { cookie }, ...(payload && { payload }) });
const status = async () => (await call("GET", "/api/steam")).json<SteamStatus>();
async function until(what: string, test: (s: SteamStatus) => boolean): Promise<SteamStatus> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const s = await status();
    if (test(s)) return s;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const settled = (s: SteamStatus) => !s.importing;
const link = () => call("PUT", "/api/steam", { steamId: "76561190000000000" });

try {
  await startSteamWorkers();

  check("starts idle", (await status()).importProgress.phase === "idle");

  // private profile
  const linked = await link();
  check("linking succeeds", linked.statusCode === 200, linked.body);
  let s = await status();
  check("the very next poll says importing", s.linked && s.importing, s);
  s = await until("the private failure", settled);
  check("a private profile is named as such", s.importProgress.error === "private" && s.importProgress.phase === "failed", s);
  check("a failed import isn't recorded as an import", s.lastImportAt === null);

  // Steam falling over is a different failure
  profile = "broken";
  await call("POST", "/api/steam/import");
  s = await until("the broken failure", settled);
  check("other failures are generic", s.importProgress.error === "failed", s);

  // try again, held open so the in-between state can be looked at
  profile = "public";
  hold = true;
  const before = ownedCalls;
  await call("POST", "/api/steam/import");
  await until("the worker to start", (x) => x.importProgress.phase === "running" && release !== null);
  check("a retry clears the old error", (await status()).importProgress.error === null);
  check("relinking mid-import is refused", (await link()).statusCode === 409);
  check("asking again mid-import is harmless", (await call("POST", "/api/steam/import")).statusCode === 202);
  hold = false;
  release!();
  s = await until("the import to finish", settled);
  check("finishes with every game counted", s.importProgress.phase === "done" && s.importProgress.processed === 4 && s.importProgress.total === 4, s);
  check("known games are added", s.importProgress.added === 3, s);
  check("the import is recorded", s.lastImportAt !== null);
  const library = (await call("GET", "/api/library")).json<unknown[]>();
  check("they're in the library", library.length === 3, library.length);

  // the leftover
  check("the unsure game is offered for review", s.review?.count === 1, s.review);
  const job = (await call("GET", `/api/imports/${s.review?.jobId}`)).json<{ status: string; items: Array<{ rawText: string }> }>();
  check("the review opens", job.status === "review" && job.items[0]?.rawText === UNKNOWN.name, job);
  await call("PATCH", `/api/imports/${s.review?.jobId}`, { status: "done" });
  check("finishing the review clears it", (await status()).review === null);

  // importing again adds nothing, and the mid-import request didn't queue a second job
  await call("POST", "/api/steam/import");
  s = await until("the repeat to finish", settled);
  check("a repeat adds nothing", s.importProgress.phase === "done" && s.importProgress.added === 0, s);
  check("one import ran per request", ownedCalls - before === 2, ownedCalls - before);

  profile = "empty";
  await call("POST", "/api/steam/import");
  s = await until("the empty import", settled);
  check("owning nothing isn't an error", s.importProgress.phase === "done" && s.importProgress.total === 0, s);

  await call("DELETE", "/api/steam");
  s = await status();
  check("unlinking forgets the last import", !s.linked && s.importProgress.phase === "idle", s);
} catch (err) {
  failed += 1;
  console.error(err);
} finally {
  await flushEvents();
  await db.delete(schema.analyticsEvents).where(eq(schema.analyticsEvents.userId, userId));
  await db.delete(schema.user).where(eq(schema.user.id, userId));
  await db.delete(schema.games).where(inArray(schema.games.id, games.map((g) => g.id)));
  await (await getBoss()).stop({ graceful: false });
  await app.close();
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
