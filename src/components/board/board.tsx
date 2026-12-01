"use client";

import { boardScopeClashes } from "@/lib/domain/dag";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DragDropContext,
  type DragStart,
  type DragUpdate,
  type DropResult,
} from "@hello-pangea/dnd";
import { cn } from "@/components/ui/cn";
import { flushSync } from "react-dom";
import { Column, columnCount } from "./column";
import { columnFold } from "./fold";
import { EMPTY_VIEW, type ColumnView } from "./view";
import {
  emptyCollapsedEpics,
  loadCollapsedEpics,
  saveCollapsedEpics,
  type CollapsedEpics,
} from "./collapsed-epics";
import { loadColumnViews, saveColumnViews } from "./view-setting";
import { adjacentColumn, ownsGesture, slideTowards, swipeDirection, type SwipeDirection } from "./swipe";
import { BoardHeader } from "./header";
import { CardEnvContext, LEAVE_MS, type CardEnv, type ExtrasMap } from "./card";
import { useColony } from "@/components/colony/colony";
import { cardEl, colonyEl } from "@/components/colony/fx";
import { ghostOf, type Ghost } from "@/components/colony/epic-flight";
import { flyToNest } from "@/components/colony/archive-flight";
import type { AgentPreset, BoardCard, ColumnAgents } from "@/lib/domain/entities";
import type { Account } from "./account-menu";
import type { AssistantControls } from "./assistant";
import {
  COLUMNS,
  COLUMN_LABELS,
  type ColumnId,
  canUserMove,
  columnFor,
  columnOf,
  statusForUserDrop,
} from "@/lib/domain/status";
import type { CardTransition, TransitionResult } from "@/lib/domain/transitions";
import { byCompletion, byPosition } from "@/lib/ordering";
import { runningConflict } from "@/lib/domain/queue";
import { placeDrop } from "./placement";
import { QUEEN_CARRY_EVENT, type QueenCarryDetail } from "@/components/colony/queen-carry";
import { TOUR_COLUMN_EVENT, type TourColumnDetail } from "@/components/onboarding/tours";
import { useMediaQuery } from "@/lib/hooks/use-media-query";
import type { CaptureColumn } from "./new-item-dialog";
import type { ColumnAgentControls } from "./agent-select";
import { PlaytestButton } from "@/components/playtest/playtest-button";
import { useScrollEdges } from "./scroll-edges";
import { ARCHIVE_DROPPABLE_ID, ArchiveDropZone } from "./archive-drop-zone";
import { EdgeDropZones, edgeDestination, edgeTargets } from "./edge-drop-zones";

/** How long after a drag ends its touchend still counts as part of the drag. */
const DRAG_END_GRACE_MS = 400;

/** The next column a card can advance to with its arrow. */
const NEXT_COLUMN: Partial<Record<ColumnId, ColumnId>> = {
  backlog: "todo",
  todo: "in_progress",
  in_review: "done",
};

/** The column a card's mobile return arrow sends it back to. */
const PREVIOUS_COLUMN: Partial<Record<ColumnId, ColumnId>> = {
  todo: "backlog",
  in_progress: "todo",
  in_review: "in_progress",
};

export interface BoardProps {
  cards: BoardCard[];
  /** Pinned at the top of To Do, above its cards: the setup pull request while it waits. */
  setupCard?: React.ReactNode;
  extras?: ExtrasMap;
  projectName: string;
  repoFullName: string;
  onOpenCard: (card: BoardCard) => void;
  onShowcase?: (epic: BoardCard) => void;
  /** Opens the capture dialog: a column's "New request" button, and the mobile CTA. */
  onNewItem: (column: CaptureColumn) => void;
  /**
   * The single trigger. Returns the server's verdict; a rejection rolls the
   * card back to where it came from.
   */
  onTransition: (t: CardTransition) => Promise<TransitionResult>;
  /** A ticket was archived by dropping it on the archive drop zone. */
  onArchived?: (ticketId: string) => void;
  /** Whether any column's filter selects Archived, so the caller can supply those cards. */
  onArchivedWanted?: (wanted: boolean) => void;
  /** Who is signed in, for the header's account menu. */
  account?: Account;
  /** The repository runs no CI. */
  noCi?: boolean;
  /** No E2B key is set, so no agent can run: the board points to Settings. */
  noSandboxKey?: boolean;
  /** Whether Formic merges an approved ticket itself. */
  autoMerge?: boolean;
  /** The board's assistant, in the header. */
  assistant?: AssistantControls;
  /** Per-column agent choice. Omitted, columns show no agent selector. */
  agents?: {
    presets: AgentPreset[];
    columns: ColumnAgents;
    onAssign: (column: ColumnId, presetId: string | null) => Promise<void>;
    onEdit: (column: ColumnId, preset: AgentPreset | null) => void;
  };
}

export function Board({
  cards,
  setupCard,
  extras: liveExtras = {},
  projectName,
  repoFullName,
  onOpenCard,
  onShowcase,
  onNewItem,
  onTransition,
  onArchived,
  onArchivedWanted,
  agents,
  account,
  assistant,
  noCi = false,
  noSandboxKey = false,
  autoMerge = false,
}: BoardProps) {
  /** The ticket or Epic last dropped on the archive zone, which does the archiving. */
  const [dropped, setDropped] = useState<{ id: string; kind: "ticket" | "epic" } | null>(null);
  /** The dropped ticket as it last looked, for the crumble once it is archived. */
  const archiveGhost = useRef<Ghost | null>(null);
  // Empty until a drop. Seeded with the cards, it pinned every card to how it
  // first rendered, so nothing the server said about it afterwards showed.
  const [optimistic, setOptimistic] = useState<BoardCard[]>([]);
  const [error, setError] = useState<string | null>(null);
  /** A move that went through but started nothing: its column has no agent. */
  const [notice, setNotice] = useState<string | null>(null);
  /** Columns already explained this visit: a board run by hand is not told twice. */
  const explained = useRef(new Set<ColumnId>());
  const [activeTab, setActiveTab] = useState<ColumnId>("backlog");
  // Saved collapsed epics are only readable after mount, like the views below;
  // saving waits for `collapsedLoaded` so the empty initial state never overwrites them.
  const [collapsed, setCollapsed] = useState<CollapsedEpics>(emptyCollapsedEpics);
  const [collapsedLoaded, setCollapsedLoaded] = useState(false);
  // Each Epic's open siblings that share files with no order between them.
  const extras = useMemo(() => {
    const clashes = boardScopeClashes(cards);
    const out: ExtrasMap = { ...liveExtras };
    for (const [id, found] of Object.entries(clashes)) out[id] = { ...out[id], scopeClashes: found };
    return out;
  }, [cards, liveExtras]);
  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect -- browser storage is only readable after mount */
    setCollapsed(loadCollapsedEpics());
    setCollapsedLoaded(true);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, []);
  useEffect(() => {
    if (collapsedLoaded) saveCollapsedEpics(collapsed);
  }, [collapsed, collapsedLoaded]);

  const [views, setViews] = useState<Record<ColumnId, ColumnView>>(() => ({
    backlog: EMPTY_VIEW,
    todo: EMPTY_VIEW,
    in_progress: EMPTY_VIEW,
    in_review: EMPTY_VIEW,
    done: EMPTY_VIEW,
  }));

  // Each column starts from its own saved view, else the Settings choice
  // (browser storage is only readable after mount, so not in useState's
  // initialiser, which would differ from the server render). Saving waits
  // for `viewsLoaded` so the empty initial state never overwrites it.
  const [viewsLoaded, setViewsLoaded] = useState(false);
  // Only columns the person changed are saved, so the rest keep following Settings.
  const ownViews = useRef<Partial<Record<ColumnId, ColumnView>>>({});
  useEffect(() => {
    const own = loadColumnViews();
    ownViews.current = own;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- browser storage is only readable after mount
    setViews({
      backlog: own.backlog ?? EMPTY_VIEW,
      todo: own.todo ?? EMPTY_VIEW,
      in_progress: own.in_progress ?? EMPTY_VIEW,
      in_review: own.in_review ?? EMPTY_VIEW,
      done: own.done ?? EMPTY_VIEW,
    });
    setViewsLoaded(true);
  }, []);
  useEffect(() => {
    if (viewsLoaded) saveColumnViews(ownViews.current);
  }, [views, viewsLoaded]);

  const archivedWanted = COLUMNS.some((c) => views[c].types.includes("archived"));
  useEffect(() => {
    onArchivedWanted?.(archivedWanted);
  }, [archivedWanted, onArchivedWanted]);

  const isMobile = useMediaQuery("(max-width: 767px)");
  const isTablet = useMediaQuery("(min-width: 768px) and (max-width: 1279px)");
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  // useMediaQuery is false until mount, so the columns stay hidden until the
  // real viewport is known; otherwise mobile flashes the desktop row first.
  const [ready, setReady] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the viewport is only known after mount
    setReady(true);
  }, []);
  const colony = useColony();

  // A Queen picked up in the Colony panel: on a phone only one column shows,
  // so bring up To Do, where she is most likely wanted.
  useEffect(() => {
    if (!isMobile) return;
    const onCarry = (e: Event) => {
      if ((e as CustomEvent<QueenCarryDetail>).detail?.on) setActiveTab("todo");
    };
    window.addEventListener(QUEEN_CARRY_EVENT, onCarry);
    return () => window.removeEventListener(QUEEN_CARRY_EVENT, onCarry);
  }, [isMobile]);

  // A tour step in a column that is not on screen: on a phone, bring that
  // column up, and put back the one that was showing if the step is skipped.
  const tourReturn = useRef<ColumnId | null>(null);
  useEffect(() => {
    if (!isMobile) return;
    const onTour = (e: Event) => {
      const detail = (e as CustomEvent<TourColumnDetail>).detail;
      const column = detail?.column;
      if (column) {
        if (column === activeTab) return;
        tourReturn.current = activeTab;
        setActiveTab(column);
        detail.shown = true;
      } else if (tourReturn.current) {
        setActiveTab(tourReturn.current);
        tourReturn.current = null;
      }
    };
    window.addEventListener(TOUR_COLUMN_EVENT, onTour);
    return () => window.removeEventListener(TOUR_COLUMN_EVENT, onTour);
  }, [isMobile, activeTab]);

  const toggleCollapse = useCallback(
    (column: ColumnId, epicId: string) => {
      colony?.sfx(collapsed[column].has(epicId) ? "unfold" : "fold");
      setCollapsed((prev) => {
        const next = new Set(prev[column]);
        if (!next.delete(epicId)) next.add(epicId);
        return { ...prev, [column]: next };
      });
    },
    [collapsed, colony],
  );
  /** The column under a dragged card, for its sounds. Not state: a drag must not re-render the board. */
  const dragOver = useRef<ColumnId | null>(null);
  /**
   * The columns as last rendered before a drag began, held until it ends.
   * Agents stream status and progress over SSE while they work, and a tick
   * arriving mid-drag re-renders the board even though nothing about the
   * dragged card changed. @hello-pangea/dnd cannot survive a re-render of its
   * subtree mid-gesture: at best it drops the gesture (`onDragEnd` sees no
   * destination), at worst — if the event actually moves the dragged card to
   * a different column — its `<Draggable>` unmounts while the library still
   * has it pinned to the pointer with `position: fixed`, so the card the user
   * is holding vanishes outright. Freezing the rendered columns to this
   * snapshot for the life of the drag keeps any such update from touching
   * that subtree until the gesture is over.
   */
  // Empty columns tapped open this visit; memory only, so a reload folds them again.
  const [unfolded, setUnfolded] = useState<ReadonlySet<ColumnId>>(new Set());
  /** True from before the lift is measured: auto rails widen to full wells first. */
  const [lifting, setLifting] = useState(false);
  const [dragSnapshot, setDragSnapshot] = useState<React.ReactNode | null>(null);
  /** The card being dragged, for which edge zones to offer. */
  const [draggedId, setDraggedId] = useState<string | null>(null);
  /**
   * Whether a drag is on, or ended a moment ago. The touchend that releases a
   * card reaches the swipe handlers too, and must not change the tab.
   */
  const dragGuard = useRef<"active" | number | null>(null);

  // Server state wins whenever it changes; optimistic state only bridges the
  // gap between a drop and its response.
  const live = useMemo(() => {
    const pending = new Map(optimistic.map((c) => [c.id, c]));
    return cards.map((c) => pending.get(c.id) ?? c);
  }, [cards, optimistic]);

  const byColumn = useMemo(() => {
    const out: Record<ColumnId, BoardCard[]> = {
      backlog: [],
      todo: [],
      in_progress: [],
      in_review: [],
      done: [],
    };
    for (const card of live) {
      out[columnOf(card)].push(card);
    }
    // Done is the one column whose order is not the person's: a card's place
    // there is fully derived from when it finished. Everything else keeps
    // `position`, the drag order the person owns.
    for (const col of COLUMNS) out[col].sort(col === "done" ? byCompletion : byPosition);
    return out;
  }, [live]);

  const presets = agents?.presets;
  const agentColumns = agents?.columns;
  /** The reason a card dropped on `to` waits, when that column's agent is out of usage. */
  const limitOf = useCallback((to: ColumnId): string | null => {
    const preset = presets?.find((p) => p.id === agentColumns?.[to]);
    const until = preset?.limitedUntil ? new Date(preset.limitedUntil) : null;
    if (!preset || !until || until.getTime() <= Date.now()) return null;
    const at = until.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return `${preset.name} is out of usage until ${at}. Wait for it, or pick an agent on another account for ${COLUMN_LABELS[to]}.`;
  }, [presets, agentColumns]);
  /** `index` is the drag library's: among the destination's rendered rows. */
  const commit = useCallback(
    async (card: BoardCard, to: ColumnId, index: number) => {
      const from = columnOf(card);
      // Any drop is sent: one the rules do not allow still lands, and the
      // server says what is wrong with it. This only guesses the status it
      // lands in, so it renders in the right column until the answer.
      const home = columnFor(card.status, card.stalledIn);
      const fits = to === from || to === home || canUserMove(home, to).ok;

      const { position, detached } = placeDrop({
        card,
        destination: byColumn[to],
        column: to,
        from,
        collapsed: collapsed[to],
        index,
      });

      setError(null);
      setNotice(null);
      // Into a column with no agent it is only moved: nothing starts. Done
      // runs on the PM, so it has no agent of its own to be missing.
      const unstaffed = to !== from && to !== "done" && !!agents && !agents.columns[to];
      // The status the server will give it, so the card renders in the
      // column it was dropped in: the column is derived from status, and the
      // old one sent it straight back until the server answered.
      const depsMet = card.dependsOn.every(
        (id) => live.find((c) => c.id === id)?.status === "merged",
      );
      // Onto files another agent is writing, it queues behind that one.
      const queues = card.kind === "ticket" && to === "in_progress" && !!runningConflict(card, live);
      const limit = fits && to !== from && to !== home && to !== "done" && !unstaffed && !card.needsHuman && (depsMet || card.kind === "epic") ? limitOf(to) : null;
      const moved: BoardCard =
        limit
          ? {
              ...card,
              status: "blocked",
              stalledIn: to,
              blockedReason: limit,
              position,
              detached,
              misplacedIn: null,
              misplacedReason: null,
            }
          : fits
          ? {
              ...card,
              status:
                to === from || to === home
                  ? card.status
                  : queues
                    ? "queued"
                    : statusForUserDrop(to, depsMet),
              position,
              detached,
              stalledIn: to === from || to === home ? card.stalledIn : null,
              misplacedIn: to === from ? card.misplacedIn : null,
              misplacedReason: to === from ? card.misplacedReason : null,
            }
          : { ...card, position, detached, misplacedIn: to };
      setOptimistic((prev) => [...prev.filter((c) => c.id !== card.id), moved]);
      // Only this drop's own entry: a second drop of the same card, made while
      // this one was in flight, has replaced it and must not be undone by it.
      const settle = () => setOptimistic((prev) => prev.filter((c) => c !== moved));

      let result: TransitionResult;
      try {
        result = await onTransition({
          cardId: card.id,
          kind: card.kind,
          from,
          to,
          position,
          detached: card.kind === "ticket" ? detached : undefined,
          actor: "user",
        });
      } catch {
        result = { ok: false, reason: "That move did not go through.", revertTo: from };
      }

      if (!result.ok) {
        // Drop the optimistic entry and surface why. The card snaps back
        // because `live` falls through to server state.
        settle();
        setError(result.reason);
        // After the card has snapped back, so the flash lands on it. The
        // full reason is in the banner above and the card's "!"; the flash
        // itself just needs to say something went wrong.
        requestAnimationFrame(() => colony?.reject(card.id, result.needsAgent ? "Set an agent" : "Error"));
        return;
      }

      settle();
      if (unstaffed && !explained.current.has(to)) {
        explained.current.add(to);
        setNotice(
          `${COLUMN_LABELS[to]} has no agent, so nothing started on ${card.key}. Pick one from the column's agent menu, or keep moving cards by hand.`,
        );
      }
      if (result.problem) {
        // It stays where it was put; the "!" on it keeps saying why.
        setError(result.problem);
        requestAnimationFrame(() => colony?.reject(card.id, "Needs you"));
      }
    },
    [byColumn, collapsed, live, onTransition, colony, agents, limitOf],
  );

  /** Whether a column would take a card dragged out of `from`. */
  // The parts of `agents` that matter, so a parent that rebuilds the object
  // each render does not redraw every card.
  const accepts = useCallback(
    (from: ColumnId, to: ColumnId) => {
      if (from === to) return true;
      return canUserMove(from, to).ok;
    },
    [],
  );

  /* A swipe on the mobile board: where the touch began, unless it is not ours. */
  // Centre the active tab by scrolling the strip only: scrollIntoView would also scroll the page.
  const tabStrip = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const strip = tabStrip.current;
    const tab = strip?.querySelector<HTMLElement>("[aria-current]");
    if (!strip || !tab) return;
    const s = strip.getBoundingClientRect();
    const t = tab.getBoundingClientRect();
    strip.scrollLeft += t.left + t.width / 2 - (s.left + s.width / 2);
  }, [activeTab]);

  const swipeStart = useRef<{ x: number; y: number } | null>(null);
  const onSwipeStart = (e: React.TouchEvent<HTMLElement>) => {
    const t = e.touches[0];
    swipeStart.current =
      t && e.touches.length === 1 && !ownsGesture(e.target, e.currentTarget)
        ? { x: t.clientX, y: t.clientY }
        : null;
  };
  /* Which way the last swipe moved, so the new column slides in from that side. */
  const [slide, setSlide] = useState<SwipeDirection | null>(null);
  const onSwipeEnd = (e: React.TouchEvent<HTMLElement>) => {
    const start = swipeStart.current;
    const t = e.changedTouches[0];
    swipeStart.current = null;
    const guard = dragGuard.current;
    if (guard === "active" || (guard !== null && Date.now() - guard < DRAG_END_GRACE_MS)) return;
    if (!start || !t || document.querySelector("[role='dialog']")) return;
    const direction = swipeDirection(t.clientX - start.x, t.clientY - start.y);
    if (!direction) return;
    const next = adjacentColumn(activeTab, direction);
    if (next === activeTab) return;
    setSlide(direction);
    setActiveTab(next);
  };

  const jumpTo = (col: ColumnId) => {
    if (col === activeTab) return;
    setSlide(slideTowards(activeTab, col));
    setActiveTab(col);
  };

  const visibleColumns = isMobile ? [activeTab] : COLUMNS;

  const dragged = draggedId ? live.find((c) => c.id === draggedId) : undefined;
  const edges = useMemo(
    () =>
      dragged
        ? edgeTargets(columnOf(dragged), columnFor(dragged.status, dragged.stalledIn), accepts)
        : { next: null, previous: null },
    [dragged, accepts],
  );

  // The same map while no Epic changed, so a ticket's event does not reach every card through the env.
  const [epicsById, setEpicsById] = useState<ReadonlyMap<string, BoardCard>>(() => new Map());
  const epicsNow = useMemo(() => new Map(live.filter((c) => c.kind === "epic").map((c) => [c.id, c])), [live]);
  if (
    epicsNow.size !== epicsById.size ||
    [...epicsNow].some(([id, epic]) => epicsById.get(id) !== epic)
  ) {
    setEpicsById(epicsNow);
  }


  /*
   * A card's arrow: the one step forward a person may take it. Backlog to
   * To Do for anything, To Do to In Progress for a ticket that is ready,
   * and never into a column whose agent is out of usage.
   */
  const [leaving, setLeaving] = useState<CardEnv["leaving"]>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (leaveTimer.current) clearTimeout(leaveTimer.current);
  }, []);

  const pending = useMemo(() => new Set(optimistic.map((c) => c.id)), [optimistic]);

  /*
   * Everything a column is given must keep its identity from one render to the
   * next, or the column and all its cards redraw for any event. So the handlers
   * are built once per column and read the latest state through this ref, which
   * is filled after each render: they only ever run in events.
   */
  const latest = useRef({
    live,
    accepts,
    toggleCollapse,
    onNewItem,
    onOpenCard,
    onShowcase,
    agents,
  });
  useEffect(() => {
    latest.current = { live, accepts, toggleCollapse, onNewItem, onOpenCard, onShowcase, agents };
  });
  const handlers = useMemo(() => {
    const out = {} as Record<
      ColumnId,
      {
        onViewChange: (view: ColumnView) => void;
        accepts: (cardId: string) => boolean;
        onToggleCollapse: (epicId: string) => void;
        onNewItem: () => void;
        onUnfold: () => void;
        onAssign: (presetId: string | null) => Promise<void> | undefined;
        onEdit: (preset: AgentPreset | null) => void;
      }
    >;
    for (const col of COLUMNS) {
      out[col] = {
        onViewChange: (view) => {
          ownViews.current = { ...ownViews.current, [col]: view };
          setViews((prev) => ({ ...prev, [col]: view }));
        },
        accepts: (cardId) => {
          const { live, accepts } = latest.current;
          const card = live.find((c) => c.id === cardId);
          // Where it can work: its own column, or a move the rules allow
          // from there. Anywhere else still takes it, with a warning.
          return (
            !card ||
            col === columnOf(card) ||
            accepts(columnFor(card.status, card.stalledIn), col)
          );
        },
        onToggleCollapse: (epicId) => latest.current.toggleCollapse(col, epicId),
        onNewItem: () => latest.current.onNewItem(col as CaptureColumn),
        onUnfold: () => setUnfolded((prev) => new Set(prev).add(col)),
        onAssign: (presetId) => latest.current.agents?.onAssign(col, presetId),
        onEdit: (preset) => latest.current.agents?.onEdit(col, preset),
      };
    }
    return out;
  }, []);
  const openCard = useCallback((card: BoardCard) => latest.current.onOpenCard(card), []);
  const showcase = useCallback((epic: BoardCard) => latest.current.onShowcase?.(epic), []);
  const hasShowcase = !!onShowcase;
  const columnAgents = useMemo(() => {
    const out: Partial<Record<ColumnId, ColumnAgentControls>> = {};
    // Done has no agent of its own: it's the PM's column, managed from the
    // chat in the top bar, not a per-column picker.
    if (presets && agentColumns) {
      for (const col of COLUMNS) {
        if (col === "done") continue;
        out[col] = {
          presets,
          selected: presets.find((p) => p.id === agentColumns[col]),
          onAssign: handlers[col].onAssign as ColumnAgentControls["onAssign"],
          onEdit: handlers[col].onEdit,
        };
      }
    }
    return out;
  }, [presets, agentColumns, handlers]);
  const composers = useMemo(
    () => ({
      backlog: <NewRequestButton onClick={handlers.backlog.onNewItem} />,
      todo: (
        <>
          <NewRequestButton onClick={handlers.todo.onNewItem} />
          {setupCard}
        </>
      ),
    }),
    [handlers, setupCard],
  );

  // Done's slot, where the others have their agent. It reads its own state from PlaytestProvider.
  const playtestAction = useMemo(() => <PlaytestButton />, []);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const scrollEdges = useScrollEdges(scrollerRef);

  const columnElements = visibleColumns.map((col) => (
    <Column
      key={col}
      id={col}
      cards={byColumn[col]}
      extras={extras}
      bare={isMobile}
      className={isTablet ? "snap-start min-w-60 flex-1" : undefined}
      fold={columnFold({
        tablet: isTablet,
        empty: columnCount(byColumn[col], col) === 0,
        tapped: unfolded.has(col),
        manual: views[col].collapsed,
      })}
      onUnfold={handlers[col].onUnfold}
      collapsed={collapsed[col]}
      view={views[col]}
      onViewChange={handlers[col].onViewChange}
      accepts={handlers[col].accepts}
      onToggleCollapse={handlers[col].onToggleCollapse}
      agent={columnAgents[col]}
      action={col === "done" ? playtestAction : undefined}
      composer={col === "backlog" ? composers.backlog : col === "todo" ? composers.todo : undefined}
      onOpen={openCard}
      onShowcase={hasShowcase ? showcase : undefined}
      pending={pending}
      leaving={leaving}
    />
  ));

  // What the board shows in place of the columns' own list. It must keep the
  // same shape for the whole drag, or the dragged card remounts under the finger.
  const columnContent = isMobile ? (
    <div
      key={activeTab}
      data-slide={slide ?? undefined}
      className="column-slide flex min-h-0 flex-1 flex-col"
    >
      {columnElements}
    </div>
  ) : isTablet ? (
    // One scroll parent for the whole row; it is locked during a drag.
    <div
      ref={scrollerRef}
      data-testid="board-scroller"
      className={cn(
        "flex min-h-0 flex-1 snap-x snap-mandatory scroll-px-4 gap-3",
        dragSnapshot !== null ? "overflow-x-hidden" : "overflow-x-auto",
      )}
    >
      {columnElements}
    </div>
  ) : (
    columnElements
  );

  // Before the library measures the lists: widen auto rails to full wells.
  const onBeforeCapture = () => flushSync(() => setLifting(true));

  const onDragStart = (start: DragStart) => {
    dragOver.current = start.source.droppableId as ColumnId;
    dragGuard.current = "active";
    swipeStart.current = null;
    colony?.sfx("pickup");
    setDraggedId(start.draggableId);
    setDragSnapshot(columnContent);
  };

  const onDragUpdate = useCallback(
    (update: DragUpdate) => {
      const from = update.source.droppableId as ColumnId;
      const id = update.destination?.droppableId;
      const over = id ? ((edgeDestination(id, from) ?? id) as ColumnId) : null;
      if (over === dragOver.current) return;
      dragOver.current = over;
      if (over && over !== from) colony?.sfx(accepts(from, over) ? "hover" : "deny");
    },
    [accepts, colony],
  );

  const onDragEnd = useCallback(
    (result: DropResult) => {
      dragOver.current = null;
      dragGuard.current = Date.now();
      setLifting(false);
      setDragSnapshot(null);
      setDraggedId(null);
      const { source, destination, draggableId } = result;
      if (!destination) {
        colony?.sfx("drop");
        return;
      }
      if (
        destination.droppableId === source.droppableId &&
        destination.index === source.index
      ) {
        return;
      }
      const card = live.find((c) => c.id === draggableId);
      if (!card) return;
      if (destination.droppableId === ARCHIVE_DROPPABLE_ID) {
        const el = cardEl(card.id);
        archiveGhost.current = colony && el ? ghostOf(el) : null;
        setDropped({ id: card.id, kind: card.kind });
        return;
      }
      const edge = edgeDestination(destination.droppableId, source.droppableId as ColumnId);
      if (edge) {
        // Only a side that was offered: the rules are the same as for a column.
        if (edge === edges.next || edge === edges.previous) {
          void commit(card, edge, Number.MAX_SAFE_INTEGER);
        }
        return;
      }
      void commit(card, destination.droppableId as ColumnId, destination.index);
    },
    [commit, live, colony, edges],
  );

  /**
   * The crumble starts over the card in the same frame the board removes it,
   * so it never flashes. A failed archive never gets here, and plays nothing.
   */
  const archived = (id: string) => {
    // The drag library has put the card back by now: ghost it as it sits.
    const el = cardEl(id);
    const ghost = el?.isConnected ? ghostOf(el) : archiveGhost.current;
    archiveGhost.current = null;
    if (colony && ghost) {
      void flyToNest(ghost, colonyEl("nest"), {
        reduced: colony.fx.reducedMotion,
        onCrumble: () => colony.sfx("crumble"),
      });
    }
    onArchived?.(id);
  };


  // Rebuilt only when what a card shows from it changes. What moves with a
  // single card (pending, leaving, the live cards) is read when it is needed.
  const latestEnv = useRef({ live, commit, reducedMotion, leaving, pending });
  useEffect(() => {
    latestEnv.current = { live, commit, reducedMotion, leaving, pending };
  });
  const cardEnv = useMemo<CardEnv>(
    () => ({
      epics: epicsById,
      nextFor: (card, column) => {
        const to = NEXT_COLUMN[column];
        if (!to || card.misplacedIn || card.status === "running") return null;
        // In Review the arrow merges the pull request, which Formic does itself
        // with auto-merge on, and which waits while an agent works the card.
        if (card.status === "review") {
          if (autoMerge || card.kind !== "ticket" || !card.prNumber || card.workingSince) return null;
        }
        if (to === "in_progress" && (card.kind !== "ticket" || card.status !== "ready")) return null;
        return accepts(column, to) ? to : null;
      },
      // Mobile only: drag is replaced there by the cards' own arrows.
      returnFor: (card, column) => {
        const to = PREVIOUS_COLUMN[column];
        return isMobile && to && !card.misplacedIn && accepts(column, to) ? to : null;
      },
      mobile: isMobile,
      get leaving() {
        return latestEnv.current.leaving;
      },
      get pending() {
        return latestEnv.current.pending;
      },
      onAdvance: (card, to) => {
        const { commit, reducedMotion } = latestEnv.current;
        const move = () => void commit(card, to, Number.MAX_SAFE_INTEGER);
        // A phone shows one column, so the move would otherwise end the card
        // in one frame: let it slide away first, and ignore taps meanwhile.
        if (!isMobile || reducedMotion) return move();
        if (leaveTimer.current) return;
        setLeaving({ id: card.id, direction: PREVIOUS_COLUMN[columnOf(card)] === to ? "back" : "forward" });
        leaveTimer.current = setTimeout(() => {
          leaveTimer.current = null;
          setLeaving(null);
          move();
        }, LEAVE_MS);
      },
      queuedBehind: (card) => runningConflict(card, latestEnv.current.live),
      noCi,
      autoMerge,
    }),
    [epicsById, accepts, isMobile, noCi, autoMerge, setLeaving],
  );

  return (
    <>
      <BoardHeader
        projectName={projectName}
        repoFullName={repoFullName}
        account={account}
        assistant={assistant}
      />


      {/* Where the board is below 768px: one column shows, a swipe changes it. */}
      <ul
        ref={tabStrip}
        aria-label="Columns"
        className="border-line bg-cream flex h-13 shrink-0 items-center gap-2 overflow-x-auto border-b px-4 md:hidden"
      >
        {COLUMNS.map((col) => {
          const active = activeTab === col;
          return (
            <li
              key={col}
              aria-current={active ? "true" : undefined}
              className={cn(
                "inline-flex h-9 shrink-0 items-center rounded-full text-[13px] whitespace-nowrap transition-[color,background-color,padding] duration-200 ease-out",
                active
                  ? "bg-anthracite text-on-anthracite font-semibold"
                  : "border-line bg-card text-muted border font-medium",
              )}
            >
              <button
                type="button"
                onClick={() => jumpTo(col)}
                className={cn(
                  "focus-visible:ring-anthracite h-full rounded-full focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none",
                  active ? "px-3.5" : "px-3",
                )}
              >
                {COLUMN_LABELS[col]}{" "}
                <span className="ml-1 tabular-nums">
                  {columnCount(byColumn[col], col)}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <p aria-live="polite" className="sr-only md:hidden">
        {COLUMN_LABELS[activeTab]}
      </p>

      {noSandboxKey && (
        <div
          role="alert"
          className="bg-clay/15 text-ink mx-4 mt-2 flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-3 py-2 text-[12px] md:mx-6"
        >
          <span className="flex-1">
            Agents can&apos;t run yet: they need a sandbox key from E2B. It takes a minute to set up.
          </span>
          <a href="/settings#sandbox" className="text-ink font-semibold whitespace-nowrap underline">
            Add it in Settings
          </a>
        </div>
      )}

      {notice && !error && (
        <div
          role="status"
          data-testid="board-notice"
          className="bg-clay/15 text-ink mx-4 mt-2 flex shrink-0 items-start gap-2 rounded-md px-2 py-1.5 text-[12px] md:mx-6"
        >
          <span className="flex-1">{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            aria-label="Dismiss"
            className="text-muted hover:text-ink -my-1 px-1 text-[13px] leading-none"
          >
            ×
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="bg-crimson/12 text-ink mx-4 mt-2 shrink-0 rounded-md px-2 py-1.5 text-[12px] md:mx-6"
        >
          {error}
        </div>
      )}

      <CardEnvContext.Provider value={cardEnv}>
      <DragDropContext onBeforeCapture={onBeforeCapture} onDragStart={onDragStart} onDragUpdate={onDragUpdate} onDragEnd={onDragEnd}>
        <main
          data-colony="board"
          data-dragging={lifting || undefined}
          onTouchStart={isMobile ? onSwipeStart : undefined}
          onTouchEnd={isMobile ? onSwipeEnd : undefined}
          onTouchCancel={isMobile ? () => (swipeStart.current = null) : undefined}
          className={cn(
            "group/board relative flex min-h-0 flex-1",
            !ready && "invisible opacity-0",
            ready && !reducedMotion && "transition-opacity duration-150",
            isMobile
              ? "touch-pan-y flex-col gap-3 p-4"
              : isTablet
                ? "p-4 pb-0"
                : "gap-4 p-6 pb-16",
          )}
        >
          {dragSnapshot ?? columnContent}
          {isTablet && scrollEdges.start && (
            <div
              aria-hidden
              className="from-cream pointer-events-none absolute inset-y-0 left-4 z-10 w-8 bg-gradient-to-r to-transparent"
            />
          )}
          {isTablet && scrollEdges.end && (
            <div
              aria-hidden
              className="from-cream pointer-events-none absolute inset-y-0 right-4 z-10 w-8 bg-gradient-to-l to-transparent"
            />
          )}
          {isMobile && <EdgeDropZones dragging={dragSnapshot !== null} {...edges} />}
          <ArchiveDropZone
            dragging={dragSnapshot !== null}
            dropped={dropped}
            onArchived={archived}
          />
        </main>
      </DragDropContext>
      </CardEnvContext.Provider>
    </>
  );
}

/** The head of the Backlog: where a new request starts. */
function NewRequestButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="bg-card border-line-dashed text-muted hover:border-terracotta hover:text-ink flex h-10 shrink-0 items-center gap-2 rounded-lg border border-dashed px-3 text-[12px] font-medium transition-colors active:scale-[0.98]"
    >
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path d="M6 2.5v7M2.5 6h7" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
      New request
    </button>
  );
}
