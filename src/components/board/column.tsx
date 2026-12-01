"use client";

import { memo, useMemo, useState } from "react";
import { Droppable } from "@hello-pangea/dnd";
import { cn } from "@/components/ui/cn";
import { CoinBadge } from "@/components/ui/coin-badge";
import { EpicGroup, KanbanCard, type ExtrasMap } from "./card";
import type { BoardCard } from "@/lib/domain/entities";
import { COLUMN_LABELS, type ColumnId } from "@/lib/domain/status";
import { layout } from "./placement";
import { AgentSelect, type ColumnAgentControls } from "./agent-select";
import { ViewMenu } from "./view-menu";
import { applyView, EMPTY_VIEW, isViewActive, type ColumnView } from "./view";
import { useCountdown } from "@/lib/hooks/use-countdown";

/** The header dot. Only In Progress breathes: it is the only live column. */
const COLUMN_DOT: Record<ColumnId, { color: string; live: boolean }> = {
  backlog: { color: "bg-idle", live: false },
  todo: { color: "bg-clay", live: false },
  in_progress: { color: "bg-terracotta", live: true },
  in_review: { color: "bg-rust", live: false },
  done: { color: "bg-jade", live: false },
};

/**
 * The count in a column header and on its mobile tab: work items, not render
 * nodes. An epic that has absorbed tickets here counts as those tickets; an
 * epic with none of its own in this column counts as itself.
 */
export function columnCount(cards: BoardCard[], id: ColumnId): number {
  return layout(cards, id).reduce(
    (n, item) =>
      n + (item.kind === "card" ? 1 : Math.max(1, item.children.length)),
    0,
  );
}

interface ColumnProps {
  id: ColumnId;
  cards: BoardCard[];
  extras: ExtrasMap;
  /**
   * Mobile: one column at a time, with the tab bar already carrying the label
   * and the count, so the well and its header would only be chrome.
   */
  bare?: boolean;
  /** Backlog leads with an inline composer; the other columns pass nothing. */
  composer?: React.ReactNode;
  /**
   * Which epics are folded shut. The board owns this when it needs to place
   * drops, since a collapsed accordion changes what a drag index points at.
   */
  collapsed?: ReadonlySet<string>;
  onToggleCollapse?: (epicId: string) => void;
  /**
   * Whether this column would take the card being dragged. Drawn as a dashed
   * edge under the pointer: terracotta for yes, crimson for no.
   */
  accepts?: (cardId: string) => boolean;
  /** Which agent works this column, and the controls to change it. */
  agent?: ColumnAgentControls;
  /** What a column with no agent shows in that slot instead: Done's Playtest. */
  action?: React.ReactNode;
  /** This column's search, sort, filter and fold. The board owns it. */
  view?: ColumnView;
  onViewChange?: (view: ColumnView) => void;
  onOpen: (card: BoardCard) => void;
  onShowcase?: (epic: BoardCard) => void;
  /**
   * Cards whose move the server has not answered, and the one sliding out
   * after its arrow. Given by the board, so a card's own state redraws only
   * the columns it concerns; left out, each card reads them from its env.
   */
  pending?: ReadonlySet<string>;
  leaving?: { id: string; direction: "forward" | "back" } | null;
  /** A slim rail instead of the column; the board decides (see fold.ts). */
  fold?: "manual" | "auto" | null;
  onUnfold?: () => void;
  className?: string;
}

export const Column = memo(function Column({
  id,
  cards,
  extras,
  composer,
  bare = false,
  collapsed: controlledCollapsed,
  onToggleCollapse,
  accepts,
  agent,
  action,
  view = EMPTY_VIEW,
  onViewChange,
  onOpen,
  onShowcase,
  pending,
  leaving,
  fold,
  onUnfold,
  className,
}: ColumnProps) {
  const dot = COLUMN_DOT[id];
  // The column's agent is out of usage on its plan: cards dropped here wait on
  // the usage-limit clock until it resets. Picking another agent lifts it at once.
  const limitedFor = useCountdown(agent?.selected?.limitedUntil);
  const limited = limitedFor !== null;
  const [ownCollapsed, setOwnCollapsed] = useState<Set<string>>(new Set());
  const collapsed = controlledCollapsed ?? ownCollapsed;

  const viewActive = isViewActive(view);
  const shownCards = useMemo(() => applyView(cards, view), [cards, view]);
  const items = useMemo(() => layout(shownCards, id), [shownCards, id]);
  const total = useMemo(() => columnCount(cards, id), [cards, id]);

  const count = items.reduce(
    (n, item) =>
      n + (item.kind === "card" ? 1 : Math.max(1, item.children.length)),
    0,
  );

  /*
   * Drag indices have to run 0..n-1 over exactly what is rendered, so they are
   * allotted here rather than inside the group: a collapsed epic contributes
   * one index, an expanded one contributes itself plus a child each.
   */
  const rendered: Array<{
    item: (typeof items)[number];
    index: number;
    shown: BoardCard[];
    isCollapsed?: boolean;
  }> = [];
  let next = 0;
  for (const item of items) {
    if (item.kind === "card") {
      rendered.push({ item, index: next++, shown: [] });
      continue;
    }
    const isCollapsed = collapsed.has(item.epic.id);
    const shown = isCollapsed ? [] : item.children;
    rendered.push({ item, index: next, shown, isCollapsed });
    next += 1 + shown.length;
  }

  const hidesSome = count !== total;
  const inlineMenu = bare && !!agent && !view.collapsed;
  const menu = onViewChange && <ViewMenu value={view} onChange={onViewChange} />;

  const toggle = (epicId: string) =>
    onToggleCollapse
      ? onToggleCollapse(epicId)
      : setOwnCollapsed((prev) => {
          const out = new Set(prev);
          if (!out.delete(epicId)) out.add(epicId);
          return out;
        });

  if (fold) {
    const unfold = () =>
      fold === "manual" ? onViewChange?.({ ...view, collapsed: false }) : onUnfold?.();
    return (
      <section
        aria-label={COLUMN_LABELS[id]}
        data-tour="column"
        data-fold={fold}
        className={cn(
          "bg-column border-column-line relative w-14 flex-none rounded-xl border",
          "transition-[width,min-width,flex-grow] duration-200 ease-out motion-reduce:transition-none",
          fold === "auto" &&
            "group-data-[dragging]/board:min-w-60 group-data-[dragging]/board:flex-1 group-data-[dragging]/board:transition-none",
          "snap-start",
        )}
      >
        {fold === "auto" && (
          <Droppable droppableId={id} isDropDisabled={viewActive}>
            {(provided, snapshot) => (
              <ul
                ref={provided.innerRef}
                {...provided.droppableProps}
                data-column-list
                className={cn(
                  // A full well only while a card is held; the button covers it at rest.
                  "absolute inset-0 flex flex-col overflow-hidden rounded-xl p-2 opacity-0 group-data-[dragging]/board:opacity-100",
                  snapshot.isDraggingOver &&
                    (snapshot.draggingOverWith && accepts && !accepts(snapshot.draggingOverWith)
                      ? "bg-crimson/5 outline-crimson outline-[1.5px] -outline-offset-[1.5px] outline-dashed"
                      : "bg-terracotta/6 outline-terracotta outline-[1.5px] -outline-offset-[1.5px] outline-dashed"),
                )}
              >
                {provided.placeholder}
              </ul>
            )}
          </Droppable>
        )}
        <button
          type="button"
          aria-label={`Unfold ${COLUMN_LABELS[id]}`}
          onClick={unfold}
          className="absolute inset-0 flex min-h-11 min-w-11 flex-col items-center gap-2 rounded-xl py-3 group-data-[dragging]/board:hidden"
        >
          <span
            aria-hidden
            className={cn("size-1.5 shrink-0 rounded-full", dot.color, dot.live && "pulse-dot")}
          />
          <CoinBadge ground="cream" title={`${total} cards`} className="shrink-0 text-[10px] tabular-nums">
            {String(total).padStart(2, "0")}
          </CoinBadge>
          <span className="text-ink text-[11px] font-semibold tracking-[0.1em] whitespace-nowrap uppercase [writing-mode:vertical-rl]">
            {COLUMN_LABELS[id]}
          </span>
        </button>
      </section>
    );
  }

  return (
    <section
      aria-label={COLUMN_LABELS[id]}
      data-limited={limited || undefined}
      data-tour="column"
      className={cn(
        "flex min-h-0 min-w-0 flex-1 flex-col gap-2.5",
        !bare && "bg-column border-column-line rounded-xl border p-3",
        className,
      )}
    >
      {!bare && (
      <div data-tour={agent ? undefined : "column-head"} className="flex items-center gap-2 px-0.5">
        <span
          aria-hidden
          className={cn("size-1.5 shrink-0 rounded-full", dot.color, dot.live && "pulse-dot")}
        />
        <h2 className="text-ink truncate text-[11px] whitespace-nowrap font-semibold tracking-[0.1em] uppercase">
          {COLUMN_LABELS[id]}
        </h2>
        <CoinBadge
          ground="cream"
          title={hidesSome ? `${count} of ${total} cards` : `${count} cards`}
          className="shrink-0 text-[10px] tabular-nums"
        >
          {String(count).padStart(2, "0")}
        </CoinBadge>
        {menu && <div className="ml-auto">{menu}</div>}
      </div>
      )}

      {bare && menu && !inlineMenu && <div className="flex justify-end">{menu}</div>}

      {!view.collapsed && agent && (
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <AgentSelect slot={id} {...agent} />
          </div>
          {inlineMenu && menu}
        </div>
      )}

      {!view.collapsed && !agent && action && (
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">{action}</div>
        </div>
      )}

      {!view.collapsed && composer}

      {!view.collapsed && (
      <Droppable droppableId={id} isDropDisabled={viewActive}>
        {(provided, snapshot) => (
          <ul
            ref={provided.innerRef}
            {...provided.droppableProps}
            data-colony-clip
            data-column-list
            className={cn(
              // Room around the cards for their lift, tilt and ants.
              "scroll-area -mx-2 flex min-h-16 flex-1 flex-col overflow-x-hidden rounded-lg px-2 pt-2.5 pb-3 transition-colors [&>li:not(:last-child)]:mb-2",
              snapshot.isDraggingOver &&
                (snapshot.draggingOverWith && accepts && !accepts(snapshot.draggingOverWith)
                  ? "bg-crimson/5 outline-crimson outline-[1.5px] -outline-offset-[1.5px] outline-dashed"
                  : "bg-terracotta/6 outline-terracotta outline-[1.5px] -outline-offset-[1.5px] outline-dashed"),
              limited && "opacity-50 grayscale",
            )}
          >
            {rendered.map(({ item, index, shown, isCollapsed }) =>
              item.kind === "card" ? (
                <KanbanCard
                  key={item.card.id}
                  card={item.card}
                  column={id}
                  index={index}
                  extras={extras}
                  onOpen={onOpen}
                  pending={pending ? pending.has(item.card.id) : undefined}
                  exit={leaving === undefined ? undefined : leaving?.id === item.card.id ? leaving.direction : null}
                />
              ) : (
                <EpicGroup
                  key={item.epic.id}
                  epic={item.epic}
                  tickets={shown}
                  column={id}
                  index={index}
                  extras={extras}
                  collapsed={isCollapsed ?? false}
                  onToggle={() => toggle(item.epic.id)}
                  onOpen={onOpen}
                  onShowcase={onShowcase}
                  pending={pending}
                />
              ),
            )}
            {provided.placeholder}
            {items.length === 0 && !snapshot.isDraggingOver && (
              <li className="border-line-dashed text-muted flex h-[72px] shrink-0 items-center justify-center rounded-lg border border-dashed text-[11px]">
                Nothing here.
              </li>
            )}
          </ul>
        )}
      </Droppable>
      )}
    </section>
  );
}, sameColumn);

/**
 * Props equal, except that `cards` is compared card by card (the board filters
 * into a new array each render) and that the maps keyed by card id only count
 * for this column's own cards. So an event on a card in another column leaves
 * this one alone.
 */
function sameColumn(a: ColumnProps, b: ColumnProps): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof ColumnProps>;
  for (const key of keys) {
    if (key === "cards" || key === "extras" || key === "pending" || key === "leaving") continue;
    if (a[key] !== b[key]) return false;
  }
  if (a.cards.length !== b.cards.length) return false;
  for (let i = 0; i < b.cards.length; i++) {
    const card = b.cards[i]!;
    if (a.cards[i] !== card) return false;
    if (a.extras[card.id] !== b.extras[card.id]) return false;
    if (!!a.pending?.has(card.id) !== !!b.pending?.has(card.id)) return false;
  }
  if (!!a.pending !== !!b.pending) return false;
  const owns = (id: string | undefined) => !!id && b.cards.some((c) => c.id === id);
  // A card of this column starting or ending its slide out redraws it.
  if (
    (owns(a.leaving?.id) || owns(b.leaving?.id)) &&
    (a.leaving?.id !== b.leaving?.id || a.leaving?.direction !== b.leaving?.direction)
  ) {
    return false;
  }
  return true;
}
