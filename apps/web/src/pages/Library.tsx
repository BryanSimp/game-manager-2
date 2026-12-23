import { Fragment, useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  cardLength,
  type BulkUpdateInput,
  type LibraryEntry,
  type OwnershipFormat,
} from "@gm/shared";
import { api } from "../lib/api.js";
import { Shell } from "../components/Shell.js";
import { SteamImportNotice, SteamLinkForm, useSteam } from "../components/SteamImport.js";
import { GameCard } from "../components/GameCard.js";
import { ConsoleSelect } from "../components/ConsolePicker.js";
import { Dropdown, DropdownCheckItem } from "../components/Dropdown.js";
import { statusChip, statusLabel } from "../lib/format.js";
import { useCategories } from "../lib/categories.js";
import { usePreferences } from "../lib/prefs.js";

type SortKey = "title" | "rating" | "release" | "added" | "ttb" | "estimated";

const SORTS: Array<{ key: SortKey; label: string }> = [
  { key: "title", label: "Title A–Z" },
  { key: "rating", label: "Highest rated" },
  { key: "release", label: "Newest release" },
  { key: "added", label: "Recently added" },
  { key: "ttb", label: "Shortest first" },
  { key: "estimated", label: "Estimated shortest" },
];

/**
 * Covers per row, keyed by the preference. Tailwind only ships the classes it
 * can see in the source, so these are whole literal strings rather than
 * `grid-cols-${n}` built at runtime. Narrow screens keep their own counts —
 * eight covers on a phone is a wall of thumbnails — so the setting is the
 * widest step, and 1 and 2 apply everywhere because that's the whole point of
 * picking them.
 */
const COLUMN_CLASSES: Record<number, string> = {
  1: "grid-cols-1",
  2: "grid-cols-2",
  3: "grid-cols-2 sm:grid-cols-3",
  4: "grid-cols-2 sm:grid-cols-3 md:grid-cols-4",
  5: "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5",
  6: "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6",
  7: "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-7",
  8: "grid-cols-2 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-8",
};

const COLUMN_CHOICES = [1, 2, 3, 4, 5, 6, 7, 8];

/**
 * Covers are 3:4, so a one-per-row grid across the whole page would draw a
 * poster rather than a card. Below five, the grid is capped at what the cards
 * would have been anyway and simply stops early; five and up it's wider than
 * the page and does nothing.
 */
const MAX_CARD_PX = 260;
const GRID_GAP_PX = 16;

function sortEntries(entries: LibraryEntry[], sort: SortKey): LibraryEntry[] {
  const list = [...entries];
  switch (sort) {
    case "title":
      return list.sort((a, b) => a.game.title.localeCompare(b.game.title));
    case "rating":
      return list.sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1));
    case "release":
      return list.sort((a, b) => (b.game.releaseDate ?? "").localeCompare(a.game.releaseDate ?? ""));
    case "added":
      return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    case "ttb":
      // the length each card is showing, so a game displaying your custom time
      // sorts by it instead of sinking as "unknown" with a time on its badge
      return list.sort(
        (a, b) =>
          (cardLength(a).seconds ?? Number.MAX_SAFE_INTEGER) -
          (cardLength(b).seconds ?? Number.MAX_SAFE_INTEGER),
      );
    case "estimated":
      // games you've part-finished float up; anything without a mission list
      // has no estimate and sinks, rather than pretending to be 0h
      return list.sort(
        (a, b) =>
          (a.estimatedRemainingSeconds ?? Number.MAX_SAFE_INTEGER) -
          (b.estimatedRemainingSeconds ?? Number.MAX_SAFE_INTEGER),
      );
  }
}

export function LibraryPage() {
  const prefs = usePreferences();
  const categories = useCategories();
  const queryClient = useQueryClient();
  // null until you pick a chip, so the saved default shows through once
  // preferences load — and clicking "All" is a real choice, not a reset
  const [filterDraft, setFilterDraft] = useState<string | null>(null);
  const statusFilter = filterDraft ?? prefs?.defaultLibraryFilter ?? "all";
  const [only100, setOnly100] = useState(false);
  // every platform you've ticked; empty means all of them
  const [platformFilter, setPlatformFilter] = useState<ReadonlySet<string>>(new Set());
  const [tagFilter, setTagFilter] = useState<string>("all");
  const [sort, setSort] = useState<SortKey>("title");
  const [search, setSearch] = useState("");
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  /**
   * The order the grid is drawing, frozen from the moment a quick-action
   * panel opens.
   *
   * Editing a game from its card is only half the fix for "I lost my place":
   * the other half is that the edit itself moves the card. Mark a backlog
   * game beaten while filtered to Backlog and it vanishes mid-edit; rate one
   * while sorted by rating and it leaps up the grid. So while quick edits are
   * outstanding the grid holds this order and keeps showing everything in it,
   * and the toolbar offers to let it settle when you're done.
   */
  const [heldOrder, setHeldOrder] = useState<string[] | null>(null);
  const [edited, setEdited] = useState<Set<string>>(new Set());
  const [bulkPlatform, setBulkPlatform] = useState<string | null>(null);
  const [bulkFormat, setBulkFormat] = useState<OwnershipFormat>("digital");
  // null until you change it, so the saved preference shows through once it loads
  const [columnDraft, setColumnDraft] = useState<number | null>(null);
  const columns = columnDraft ?? prefs?.libraryColumns ?? 5;

  const library = useQuery({ queryKey: ["library"], queryFn: () => api.getLibrary() });
  const steam = useSteam().data;

  const saveColumns = useMutation({
    mutationFn: (libraryColumns: number) => api.savePreferences({ libraryColumns }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["preferences"] }),
  });

  const bulkUpdate = useMutation({
    mutationFn: (patch: Omit<BulkUpdateInput, "ids">) =>
      api.bulkUpdateEntries({ ids: [...selected], ...patch }),
    onSuccess: () => {
      setSelected(new Set());
      queryClient.invalidateQueries({ queryKey: ["library"] });
      queryClient.invalidateQueries({ queryKey: ["dashboard"] });
      queryClient.invalidateQueries({ queryKey: ["consoles"] });
      queryClient.invalidateQueries({ queryKey: ["platforms"] });
    },
  });

  /** Let the grid settle: re-sort, re-filter, forget what was edited. */
  function releaseHold() {
    if (heldOrder === null) return;
    setHeldOrder(null);
    setEdited(new Set());
  }

  function toggleSelected(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /**
   * Tick or untick one platform in the filter. Ticking a platform that has
   * storefronts drops any of them that were ticked on their own: the parent
   * already covers them, and leaving them in would call "PC + Steam" two
   * platforms when it filters exactly like one.
   */
  function togglePlatform(id: string, childIds: string[] = []) {
    releaseHold();
    setPlatformFilter((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else {
        next.add(id);
        for (const child of childIds) next.delete(child);
      }
      return next;
    });
  }

  // Filter options derived from what's actually in the library. Storefronts
  // are listed under the platform they belong to, and ticking the parent (PC)
  // matches its stores too — a Steam game is a PC game.
  const { platformGroups, tagOptions } = useMemo(() => {
    const parents = new Map<string, { label: string; children: Map<string, string> }>();
    const tags = new Map<string, string>();
    for (const e of library.data ?? []) {
      for (const p of e.platforms) {
        if (p.parentPlatformId && p.parentName) {
          const parent = parents.get(p.parentPlatformId) ?? {
            label: p.parentName,
            children: new Map(),
          };
          parent.children.set(p.platformId, p.name);
          parents.set(p.parentPlatformId, parent);
        } else {
          const existing = parents.get(p.platformId);
          parents.set(p.platformId, {
            label: p.abbreviation ?? p.name,
            children: existing?.children ?? new Map(),
          });
        }
      }
      for (const t of e.tags) tags.set(t.id, t.name);
    }
    const groups = [...parents.entries()]
      .sort((a, b) => a[1].label.localeCompare(b[1].label))
      .map(([id, parent]) => ({
        id,
        label: parent.children.size > 0 ? `${parent.label} (all)` : parent.label,
        children: [...parent.children.entries()]
          .sort((a, b) => a[1].localeCompare(b[1]))
          .map(([childId, name]) => ({ id: childId, label: name })),
      }));
    return {
      platformGroups: groups,
      tagOptions: [...tags.entries()].sort((a, b) => a[1].localeCompare(b[1])),
    };
  }, [library.data]);

  // The ticked platforms that are still on offer. One that has left the
  // library since — a bulk "Remove platform" while filtered to it — would
  // otherwise filter to nothing, with no ticked box left to say why.
  const { activePlatforms, platformLabel, platformTitle } = useMemo(() => {
    const names = new Map<string, string>();
    for (const group of platformGroups) {
      names.set(group.id, group.label);
      for (const child of group.children) names.set(child.id, child.label);
    }
    // in menu order, so the button's tooltip lists them the way the menu does
    const active = new Set([...names.keys()].filter((id) => platformFilter.has(id)));
    const ticked = [...active].map((id) => names.get(id)!);
    return {
      activePlatforms: active,
      platformLabel:
        ticked.length === 0
          ? "All platforms"
          : ticked.length === 1
            ? ticked[0]!
            : `${ticked.length} platforms`,
      platformTitle: ticked.join(", "),
    };
  }, [platformGroups, platformFilter]);

  const { entries, offFilter } = useMemo(() => {
    const matches = (e: LibraryEntry) => {
      if (statusFilter !== "all" && e.status !== statusFilter) return false;
      if (statusFilter === "finished" && only100 && !e.completed100) return false;
      // any one of the ticked platforms is a match, and a parent platform
      // matches its storefronts as well as itself
      if (
        activePlatforms.size > 0 &&
        !e.platforms.some(
          (p) =>
            activePlatforms.has(p.platformId) ||
            (p.parentPlatformId !== null && activePlatforms.has(p.parentPlatformId)),
        )
      )
        return false;
      if (tagFilter !== "all" && !e.tags.some((t) => t.id === tagFilter)) return false;
      if (search && !e.game.title.toLowerCase().includes(search.toLowerCase())) return false;
      return true;
    };

    const held = heldOrder ? new Set(heldOrder) : null;
    // anything the hold is carrying stays on screen even once it stops
    // matching — a card can't vanish out from under the panel you're using
    const filtered = (library.data ?? []).filter((e) => matches(e) || held?.has(e.id));
    const sorted = sortEntries(filtered, sort);

    if (!heldOrder) return { entries: sorted, offFilter: new Set<string>() };

    // held cards keep the slot they had; anything new since goes to the end,
    // where a stable sort leaves it in the order it would have had anyway
    const rank = new Map(heldOrder.map((id, index) => [id, index]));
    const last = heldOrder.length;
    return {
      entries: sorted.sort((a, b) => (rank.get(a.id) ?? last) - (rank.get(b.id) ?? last)),
      offFilter: new Set(sorted.filter((e) => !matches(e)).map((e) => e.id)),
    };
  }, [library.data, statusFilter, only100, activePlatforms, tagFilter, search, sort, heldOrder]);

  const counts = new Map<string, number>();
  for (const e of library.data ?? []) {
    counts.set(e.status, (counts.get(e.status) ?? 0) + 1);
  }

  return (
    <Shell>
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <h1 className="mr-auto text-xl font-bold">
          Library{" "}
          <span className="text-sm font-normal text-zinc-500">
            {entries.length === library.data?.length
              ? `${library.data?.length ?? 0} games`
              : `${entries.length} of ${library.data?.length ?? 0}`}
          </span>
        </h1>
        <input
          value={search}
          onChange={(e) => {
            releaseHold();
            setSearch(e.target.value);
          }}
          placeholder="Filter by title…"
          className="w-44 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-sm outline-none focus:border-indigo-500"
        />
        {platformGroups.length > 0 && (
          <Dropdown
            label={<span className="min-w-0 flex-1 truncate text-left">{platformLabel}</span>}
            title={
              activePlatforms.size > 0
                ? `Showing games on: ${platformTitle}`
                : "Tick as many platforms as you like — a game on any of them is shown"
            }
            // a fixed width, like the selects beside it: the label changes with
            // every tick, and a button that resized would slide the open menu
            // sideways under the pointer in a toolbar that's right-aligned
            buttonClassName={`inline-flex w-36 items-center rounded-lg border px-2 py-1.5 text-sm ${
              activePlatforms.size > 0
                ? "border-indigo-500 bg-indigo-600/20 text-indigo-200"
                : "border-zinc-700 bg-zinc-800"
            }`}
          >
            {() => (
              <div className="max-h-80 overflow-y-auto">
                <DropdownCheckItem
                  checked={activePlatforms.size === 0}
                  onToggle={() => {
                    releaseHold();
                    setPlatformFilter(new Set());
                  }}
                >
                  All platforms
                </DropdownCheckItem>
                <div className="mx-2 my-1.5 border-t border-zinc-800" />
                {platformGroups.map((group) => {
                  const whole = activePlatforms.has(group.id);
                  return (
                    <Fragment key={group.id}>
                      <DropdownCheckItem
                        checked={whole}
                        onToggle={() =>
                          togglePlatform(
                            group.id,
                            group.children.map((child) => child.id),
                          )
                        }
                      >
                        {group.label}
                      </DropdownCheckItem>
                      {group.children.map((child) => (
                        <DropdownCheckItem
                          key={child.id}
                          indent
                          // the platform above already takes in its stores
                          checked={whole || activePlatforms.has(child.id)}
                          disabled={whole}
                          title={whole ? `Included in ${group.label}` : undefined}
                          onToggle={() => togglePlatform(child.id)}
                        >
                          {child.label}
                        </DropdownCheckItem>
                      ))}
                    </Fragment>
                  );
                })}
              </div>
            )}
          </Dropdown>
        )}
        {tagOptions.length > 0 && (
          <select
            value={tagFilter}
            onChange={(e) => {
              releaseHold();
              setTagFilter(e.target.value);
            }}
            className="rounded-lg border border-zinc-700 bg-zinc-800 px-2 py-1.5 text-sm"
          >
            <option value="all">All tags</option>
            {tagOptions.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        )}
        <select
          value={sort}
          onChange={(e) => {
            releaseHold();
            setSort(e.target.value as SortKey);
          }}
          className="rounded-lg border border-zinc-700 bg-zinc-800 px-2 py-1.5 text-sm"
        >
          {SORTS.map((s) => (
            <option key={s.key} value={s.key}>
              {s.label}
            </option>
          ))}
        </select>
        <select
          value={columns}
          onChange={(e) => {
            const next = Number(e.target.value);
            setColumnDraft(next);
            saveColumns.mutate(next);
          }}
          title="How many covers fit on a row"
          className="rounded-lg border border-zinc-700 bg-zinc-800 px-2 py-1.5 text-sm"
        >
          {COLUMN_CHOICES.map((n) => (
            <option key={n} value={n}>
              {n} per row
            </option>
          ))}
        </select>
        <button
          onClick={() => {
            releaseHold();
            setSelectMode(!selectMode);
            setSelected(new Set());
          }}
          className={`rounded-lg border px-3 py-1.5 text-sm font-medium transition ${
            selectMode
              ? "border-indigo-500 bg-indigo-600/20 text-indigo-200"
              : "border-zinc-700 text-zinc-300 hover:bg-zinc-800"
          }`}
        >
          {selectMode ? "Done selecting" : "Select"}
        </button>
      </div>

      {heldOrder && !selectMode && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-indigo-900 bg-indigo-950/40 px-4 py-2 text-sm">
          <span className="text-indigo-200">
            Holding your place
            {edited.size > 0 && ` · ${edited.size} game${edited.size === 1 ? "" : "s"} edited`}
            {offFilter.size > 0 &&
              ` · ${offFilter.size} no longer match${offFilter.size === 1 ? "es" : ""} this filter`}
          </span>
          <button
            onClick={releaseHold}
            title="Re-sort and re-filter now that you're done editing"
            className="rounded-lg border border-indigo-700 px-2.5 py-1 text-xs font-medium text-indigo-200 hover:bg-indigo-900/60"
          >
            ↻ Re-sort
          </button>
        </div>
      )}

      <div className="mb-6 flex flex-wrap gap-2">
        <FilterChip
          label={`All (${library.data?.length ?? 0})`}
          active={statusFilter === "all"}
          onClick={() => {
            releaseHold();
            setFilterDraft("all");
          }}
        />
        {(categories ?? [])
          // an empty category is nothing to filter by — but keep the one
          // you're currently filtering by, so you can always click back out
          .filter((cat) => (counts.get(cat.key) ?? 0) > 0 || statusFilter === cat.key)
          .map((cat) => {
          const s = cat.key;
          const chip = statusChip(s, prefs, categories);
          return (
            <span key={s} className="inline-flex items-center gap-1">
              <button
                onClick={() => {
                  releaseHold();
                  setFilterDraft(statusFilter === s ? "all" : s);
                  setOnly100(false);
                }}
                className={`rounded-full border px-3 py-1 text-sm font-medium transition ${
                  statusFilter === s
                    ? chip.className
                    : "border-zinc-700 text-zinc-400 hover:border-zinc-500 hover:text-zinc-200"
                }`}
                style={statusFilter === s ? chip.style : undefined}
              >
                {cat.label} ({counts.get(s) ?? 0})
              </button>
              {s === "finished" && statusFilter === "finished" && (
                <button
                  onClick={() => {
                    releaseHold();
                    setOnly100(!only100);
                  }}
                  title="Only games marked 100% completed"
                  className={`rounded-full border px-2.5 py-1 text-sm font-medium transition ${
                    only100
                      ? "border-amber-500 bg-amber-950 text-amber-300"
                      : "border-zinc-700 text-zinc-400 hover:border-zinc-500 hover:text-zinc-200"
                  }`}
                >
                  💯 ({(library.data ?? []).filter((e) => e.status === "finished" && e.completed100).length})
                </button>
              )}
            </span>
          );
        })}
      </div>

      {selectMode && (
        <div className="mb-6 flex flex-wrap items-center gap-2 rounded-xl border border-indigo-900 bg-indigo-950/40 px-4 py-3">
          <span className="text-sm font-semibold text-indigo-200">
            {selected.size} selected
          </span>
          <button
            onClick={() => setSelected(new Set(entries.map((e) => e.id)))}
            className="rounded-lg border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            Select all shown
          </button>
          <button
            onClick={() => setSelected(new Set())}
            className="rounded-lg border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
          >
            Clear
          </button>
          <span className="mx-1 h-5 w-px bg-zinc-700" />
          <span className="text-xs text-zinc-400">Set status:</span>
          {(categories ?? []).map(({ key: s }) => (
            <button
              key={s}
              disabled={selected.size === 0 || bulkUpdate.isPending}
              onClick={() => bulkUpdate.mutate({ status: s })}
              className="rounded-full border border-zinc-700 px-2.5 py-1 text-xs font-medium text-zinc-300 hover:border-zinc-500 hover:text-white disabled:opacity-40"
            >
              {statusLabel(s, categories)}
            </button>
          ))}
          <span className="mx-1 h-5 w-px bg-zinc-700" />
          <button
            disabled={selected.size === 0 || bulkUpdate.isPending}
            onClick={() => bulkUpdate.mutate({ ttbEnabled: false })}
            title="Exclude from backlog-time math (multiplayer / endless games)"
            className="rounded-lg border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:border-zinc-500 hover:text-white disabled:opacity-40"
          >
            ∞ Mark endless
          </button>
          <button
            disabled={selected.size === 0 || bulkUpdate.isPending}
            onClick={() => bulkUpdate.mutate({ completed100: true })}
            className="rounded-lg border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:border-zinc-500 hover:text-white disabled:opacity-40"
          >
            💯 Mark 100%
          </button>
          {bulkUpdate.isPending && <span className="text-xs text-zinc-400">Saving…</span>}

          <div className="flex w-full flex-wrap items-center gap-2 border-t border-indigo-900/60 pt-3">
            <span className="text-xs text-zinc-400">Platform:</span>
            <ConsoleSelect
              value={bulkPlatform}
              onChange={setBulkPlatform}
              placeholder="Pick a console…"
            />
            <button
              onClick={() => setBulkFormat(bulkFormat === "digital" ? "physical" : "digital")}
              title="Toggle physical/digital"
              className="rounded-lg border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:border-zinc-500 hover:text-white"
            >
              {bulkFormat === "physical" ? "📦 Physical" : "💾 Digital"}
            </button>
            {(
              [
                { mode: "add", label: "Add to platform", hint: "Keep any platforms they already have" },
                { mode: "replace", label: "Set as only platform", hint: "Replace every platform on these games" },
                { mode: "remove", label: "Remove platform", hint: "Take this platform off these games" },
              ] as const
            ).map((action) => (
              <button
                key={action.mode}
                disabled={selected.size === 0 || !bulkPlatform || bulkUpdate.isPending}
                title={action.hint}
                onClick={() =>
                  bulkUpdate.mutate({
                    platforms: [{ platformId: bulkPlatform!, format: bulkFormat }],
                    platformMode: action.mode,
                  })
                }
                className="rounded-lg border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:border-zinc-500 hover:text-white disabled:opacity-40"
              >
                {action.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {library.isLoading && <p className="text-zinc-500">Loading library…</p>}

      <SteamImportNotice always={library.data?.length === 0} className="mb-6" />

      {library.data?.length === 0 && !steam?.importing && (
        <div className="rounded-2xl border border-dashed border-zinc-700 p-6 text-center sm:p-12">
          <p className="mb-2 text-lg font-semibold">Your library is empty</p>
          {steam?.configured && !steam.linked && (
            <div className="mx-auto mb-8 max-w-lg">
              <p className="mb-4 text-sm text-zinc-400">
                Play on Steam? Link your account and your whole library is added for you.
              </p>
              <SteamLinkForm />
            </div>
          )}
          <p className="mb-6 text-sm text-zinc-400">
            {steam?.configured && !steam.linked
              ? "Or add games by searching, or paste your whole list at once."
              : "Add your first game by searching, or paste your whole list at once."}
          </p>
          <div className="flex justify-center gap-3">
            <Link
              to="/add"
              className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold hover:bg-indigo-500"
            >
              Add a game
            </Link>
            <Link
              to="/import"
              className="rounded-lg border border-zinc-700 px-4 py-2 text-sm font-semibold hover:bg-zinc-800"
            >
              Import a list
            </Link>
          </div>
        </div>
      )}

      <div
        className={`grid gap-4 ${COLUMN_CLASSES[columns] ?? COLUMN_CLASSES[5]}`}
        style={{ maxWidth: columns * MAX_CARD_PX + (columns - 1) * GRID_GAP_PX }}
      >
        {entries.map((entry) => (
          <GameCard
            key={entry.id}
            entry={entry}
            selectable={selectMode}
            selected={selected.has(entry.id)}
            onToggleSelect={() => toggleSelected(entry.id)}
            quickActions
            offFilter={offFilter.has(entry.id)}
            // opening the panel is the promise that this card stays put
            onQuickOpen={() => setHeldOrder((prev) => prev ?? entries.map((e) => e.id))}
            onQuickChange={() => setEdited((prev) => new Set(prev).add(entry.id))}
          />
        ))}
      </div>

      {library.data && library.data.length > 0 && entries.length === 0 && (
        <p className="text-zinc-500">No games match these filters.</p>
      )}
    </Shell>
  );
}

function FilterChip({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      onClick={onClick}
      className={`rounded-full border px-3 py-1 text-sm transition ${
        active
          ? "border-indigo-500 bg-indigo-600/20 text-indigo-200"
          : "border-zinc-700 text-zinc-400 hover:border-zinc-500 hover:text-zinc-200"
      }`}
    >
      {label}
    </button>
  );
}
