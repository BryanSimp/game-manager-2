import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";

/** The linked Steam account, polled while a job is on. */
export function useSteam() {
  return useQuery({
    queryKey: ["steam"],
    queryFn: () => api.getSteamStatus(),
    refetchInterval: (query) =>
      query.state.data?.importing || query.state.data?.syncing ? 2000 : false,
  });
}

/** Name the account and go: linking it starts the import. */
export function SteamLinkForm() {
  const queryClient = useQueryClient();
  const [input, setInput] = useState("");

  const link = useMutation({
    mutationFn: () => api.linkSteam(input.trim()),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["steam"] }),
  });

  return (
    <form
      onSubmit={(ev) => {
        ev.preventDefault();
        if (input.trim()) link.mutate();
      }}
      className="text-left"
    >
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          value={input}
          onChange={(ev) => setInput(ev.target.value)}
          aria-label="Steam profile link, custom URL name or SteamID64"
          placeholder="steamcommunity.com/id/yourname"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className="min-w-0 flex-1 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-sm outline-none focus:border-indigo-500"
        />
        <button
          type="submit"
          disabled={!input.trim() || link.isPending}
          className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold hover:bg-indigo-500 disabled:opacity-50"
        >
          {link.isPending ? "Linking…" : "Import from Steam"}
        </button>
      </div>
      <p className="mt-2 text-xs text-zinc-500">
        Paste your{" "}
        <a
          href="https://steamcommunity.com/my/profile"
          target="_blank"
          rel="noreferrer"
          className="underline hover:text-zinc-300"
        >
          profile link
        </a>
        , or type your custom URL name or SteamID64. We never ask for your Steam password.
      </p>
      {link.isError && (
        <p
          role="alert"
          className="mt-3 rounded-lg border border-red-900 bg-red-950 px-3 py-2 text-sm text-red-300"
        >
          {link.error.message}
        </p>
      )}
    </form>
  );
}

/**
 * Where the import has got to, what went wrong, and what's left to review.
 * A running import always shows. How the last one ended shows only if you
 * were here to see it running, unless `always` is set.
 */
export function SteamImportNotice({
  always = false,
  actions = true,
  className = "",
}: {
  always?: boolean;
  /** off where the page has its own import button */
  actions?: boolean;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const s = useSteam().data;
  const [watched, setWatched] = useState(false);
  // refetch the library as games land in it — every couple of dozen rather
  // than every poll, since a big library is a big response
  const importing = s?.importing;
  const batch = Math.ceil((s?.importProgress.added ?? 0) / 25);
  const last = useRef({ importing, batch });
  useEffect(() => {
    const before = last.current;
    last.current = { importing, batch };
    if (!before.importing || (importing && before.batch === batch)) return;
    for (const key of ["library", "consoles", "dashboard"]) {
      queryClient.invalidateQueries({ queryKey: [key] });
    }
  }, [importing, batch, queryClient]);

  useEffect(() => {
    if (s?.importing) setWatched(true);
  }, [s?.importing]);

  const retry = useMutation({
    mutationFn: () => api.startSteamImport(),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["steam"] }),
  });

  if (!s) return null;
  const { phase, processed, total, added, error } = s.importProgress;

  if (s.importing) {
    const looking = total > 0 && processed < total;
    return (
      <div
        role="status"
        className={`rounded-xl border border-indigo-900 bg-indigo-950/40 p-4 text-left ${className}`}
      >
        <p className="text-sm font-semibold text-indigo-200">
          {looking
            ? `Importing from Steam: ${processed} of ${total} checked, ${added} added`
            : total > 0
              ? `Almost done: ${added} added, sorting out the last few`
              : "Getting your games from Steam…"}
        </p>
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-zinc-800">
          <div
            className="h-full rounded-full bg-indigo-500 transition-all"
            style={{ width: `${total > 0 ? (processed / total) * 100 : 2}%` }}
          />
        </div>
        <p className="mt-2 text-xs text-zinc-400">
          A big library can take several minutes. You can leave this page and it'll keep going.
        </p>
      </div>
    );
  }

  if (!always && !watched) return null;

  const failed = s.linked && phase === "failed";
  // linked before linking imported anything, or the import was cut short
  const neverImported = actions && s.linked && !failed && !s.lastImportAt;
  const done = s.linked && phase === "done";
  if (!failed && !neverImported && !done && !s.review) return null;

  return (
    <div className={`space-y-3 text-left ${className}`}>
      {failed && (
        <div role="alert" className="rounded-xl border border-red-900 bg-red-950/60 p-4 text-sm">
          {error === "private" ? (
            <>
              <p className="font-semibold text-red-200">Steam is hiding your games</p>
              <p className="mt-1 text-zinc-300">
                Open your{" "}
                <a
                  href="https://steamcommunity.com/my/edit/settings"
                  target="_blank"
                  rel="noreferrer"
                  className="underline hover:text-white"
                >
                  Steam privacy settings
                </a>
                , set My profile and Game details to Public, then try again.
              </p>
            </>
          ) : (
            <>
              <p className="font-semibold text-red-200">The Steam import stopped early</p>
              <p className="mt-1 text-zinc-300">
                {added > 0 ? `${added} games were added first. ` : ""}
                Trying again picks up where it left off.
              </p>
            </>
          )}
        </div>
      )}
      {done && (
        <p
          role="status"
          className="rounded-xl border border-emerald-900 bg-emerald-950/60 p-4 text-sm text-emerald-200"
        >
          {total === 0
            ? "Steam says this account doesn't own any games."
            : added === 0
              ? "Steam import finished. Nothing new to add."
              : `Steam import finished: ${added} ${added === 1 ? "game" : "games"} added.`}
        </p>
      )}
      {actions && (failed || neverImported) && (
        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => retry.mutate()}
            disabled={retry.isPending}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold hover:bg-indigo-500 disabled:opacity-50"
          >
            {failed ? "Try again" : "Import your Steam library"}
          </button>
          <Link to="/preferences" className="text-sm text-zinc-400 hover:text-zinc-200">
            Linked to {s.personaName ?? s.steamId}. Wrong account?
          </Link>
        </div>
      )}
      {s.review && (
        <p className="rounded-xl border border-amber-900 bg-amber-950/50 p-4 text-sm text-amber-200">
          {s.review.count === 1
            ? "1 Steam game needs a quick check before it's added."
            : `${s.review.count} Steam games need a quick check before they're added.`}{" "}
          <Link
            to="/import"
            search={{ job: s.review.jobId }}
            className="font-semibold underline hover:text-white"
          >
            Review
          </Link>
        </p>
      )}
    </div>
  );
}
