"use client";

import { ONBOARDING_TICKET_TITLE } from "@/lib/board/onboarding-ticket";
import { createContext, memo, useContext, useEffect, useId, useRef, useState } from "react";
import { useColonySettings } from "@/components/colony/colony-settings";
import { QueenIcon } from "@/components/colony/queen-icon";
import { Draggable } from "@hello-pangea/dnd";
import { cn } from "@/components/ui/cn";
import { WalkingAnt } from "@/components/colony/walking-ant";
import { CoinBadge } from "@/components/ui/coin-badge";
import { StatusChip } from "@/components/ui/status-pill";
import { ProgressBar } from "@/components/ui/progress-bar";
import { ColumnTrail } from "@/components/ui/pheromone-trail";
import {
  type AgentRole,
  type BoardCard,
} from "@/lib/domain/entities";
import { COLUMN_LABELS, cardProblem, isDrafting, type ColumnId } from "@/lib/domain/status";
import { bugSeverityOf, isBug } from "@/lib/colony/game";
import { spRadius, spVerts } from "@/components/colony/fx";
import { useColony } from "@/components/colony/colony";
import { formatCountdown, useElapsed } from "@/lib/hooks/use-countdown";
import { classifyNotice, type Notice } from "@/lib/domain/notice";
import type { ScopeClash } from "@/lib/domain/dag";
import { isQuestion } from "@/lib/domain/question";
import { openWaits } from "@/lib/domain/stack";
import { compact } from "@/components/ui/compact-number";
import { formatDuration } from "./format-duration";
import { LinkifiedText } from "./linkified-text";
import { TypeTag } from "./type-tag";

/**
 * Display-only detail that hangs off a card but is not part of the domain
 * model: what the agent is doing right now, what CI said, what the merge
 * commit was. Live values arrive on the event stream; the demo board seeds
 * them from fixtures.
 */
export interface CardExtras {
  ci?: "pending" | "passing" | "failing" | "none";
  progress?: { label: string; fraction: number | null };
  /** One-line summary under a backlog epic's title. */
  summary?: string;
  /** Stage caption on a Backlog Epic, e.g. "PRD draft". */
  stageLabel?: string;
  /** Caption under a To Do epic, e.g. "DAG ready · 4 tickets". */
  dagSummary?: string;
  /** How long a raw idea has been sitting, e.g. "2h ago". */
  age?: string;
  /** Elapsed run time on a running card, mm:ss. */
  elapsed?: string;
  /** Sandbox the run is in, e.g. "sbx_8f2a41". */
  sandboxId?: string;
  /** CI check counts behind the review chips. */
  checks?: { passed: number; failed: number };
  /** What the reviewer is doing, e.g. "Rebase queued · 1st". */
  reviewState?: string;
  /** Two-line failure excerpt, rendered on anthracite. */
  logExcerpt?: [string, string];
  /** Diffstat footer on a review card, e.g. "+284 / −12 · 9 files". */
  diffstat?: string;
  /** Merge commit on a done ticket. */
  mergeCommit?: string;
  /**
   * The card's chat is being answered right now. A run puts `workingSince` on
   * a card; a chat answer moves nothing, so this is how the board knows to put
   * a crew on it and take the crew home when the reply lands.
   */
  answering?: boolean;
  /** Open siblings in the same Epic that share files with this ticket with no order between them. */
  scopeClashes?: ScopeClash[];
}

export type ExtrasMap = Record<string, CardExtras | undefined>;


/** "claude-sonnet-4-5-20250929" reads as "sonnet 4 5". */
function modelTag(model: string | null): string | null {
  if (!model) return null;
  return model.replace(/^claude-/, "").replace(/-\d{8}$/, "").replace(/-/g, " ");
}

/** The white card surface the epic groups are built on. */
const SHELL = "bg-card border-line rounded-lg border";

/** How long a card takes to slide out after its arrow, in ms. */
export const LEAVE_MS = 200;

/** What a card needs from the board around it. */
export interface CardEnv {
  epics: ReadonlyMap<string, BoardCard>;
  /** Where a card's arrow sends it, or null when it has no arrow. */
  nextFor: (card: BoardCard, column: ColumnId) => ColumnId | null;
  /** Where a card's left arrow sends it back to, or null when it has none. */
  returnFor?: (card: BoardCard, column: ColumnId) => ColumnId | null;
  /** A phone: the arrows sit in a footer at the card's bottom corners. */
  mobile?: boolean;
  onAdvance: (card: BoardCard, to: ColumnId) => void;
  /** The card sliding out of its column after its arrow, and which way. */
  leaving?: { id: string; direction: "forward" | "back" } | null;
  /** Cards dropped into a column whose move the server has not answered yet. */
  pending?: ReadonlySet<string>;
  /** The running ticket a queued one is waiting on, or null when none is. */
  queuedBehind?: (card: BoardCard) => BoardCard | null;
  /** The repository runs no CI, so a review card has no checks to wait for. */
  noCi?: boolean;
  /** Whether Formic merges an approved ticket itself. */
  autoMerge?: boolean;
}

const NO_EPICS: ReadonlyMap<string, BoardCard> = new Map();

export const CardEnvContext = createContext<CardEnv | null>(null);

function TerminalIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <rect
        x="1.5"
        y="2.5"
        width="9"
        height="7"
        rx="1.5"
        stroke="var(--text-muted)"
        strokeWidth="1.2"
      />
      <path
        d="M3.5 5.5 5 6.75 3.5 8"
        stroke="var(--text-muted)"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * The story-point coin: a polygon with more sides the bigger the ticket.
 * Its ant crew picks the polygon up while an agent works the ticket.
 */
export function SpBadge({ points, done = false }: { points: number | null | undefined; done?: boolean }) {
  const has = points != null;
  const verts = has
    ? spVerts(points, 6, 6, Math.min(5.6, spRadius(points) * 1.15))
        .map((p) => p.map((v) => v.toFixed(2)).join(","))
        .join(" ")
    : "";
  return (
    <span data-sp className="inline-flex shrink-0">
    <CoinBadge
      title={has ? `${points} story points` : "Not estimated yet"}
      className="gap-1 pl-1.5 tracking-[0.04em] tabular-nums"
    >
      {has && (
        <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden="true">
          <polygon
            points={verts}
            fill={done ? "none" : "var(--clay)"}
            stroke="var(--terracotta-deep)"
            strokeWidth="0.8"
            strokeLinejoin="round"
          />
        </svg>
      )}
      {has ? `${points} SP` : "? SP"}
    </CoinBadge>
    </span>
  );
}

/** The arrow that sends a card on to the next column, where it may go. */
/** The type tag, on any card that has a type. A ticket of a bug Epic is a bug. */
function CardTypeTag({ card }: { card: BoardCard }) {
  const env = useContext(CardEnvContext);
  const epics = env?.epics ?? NO_EPICS;
  const bug = isBug(card, epics);
  const type = bug ? "bug" : card.workType;
  if (!type) return null;
  // The tag says Squashed only once the bug is merged; until then it keeps its severity.
  return <TypeTag type={type} severity={bugSeverityOf(card, epics)} squashed={bug && card.status === "merged"} />;
}

/** A small chess queen on a card a Queen was placed on. */
function CardQueenMark({ card }: { card: BoardCard }) {
  const colony = useColony();
  const colonyRef = useRef(colony);
  useEffect(() => {
    colonyRef.current = colony;
  }, [colony]);
  const ref = useRef<HTMLSpanElement>(null);
  const had = useRef(card.queen);
  const placed = !!card.queen;
  // Only a Queen placed while the card is mounted grows in; one the card loaded with is just there.
  useEffect(() => {
    if (!placed || had.current) {
      had.current = placed;
      return;
    }
    had.current = true;
    colonyRef.current?.sfx("hiss");
    const pop = () => colonyRef.current?.sfx("pop");
    const grow = colonyRef.current?.fx.reducedMotion
      ? undefined
      : ref.current?.animate?.([{ transform: "scale(0)" }, { transform: "scale(1)" }], { duration: 600, easing: "ease-out" });
    if (!grow) return pop();
    grow.onfinish = pop;
    return () => {
      grow.onfinish = null;
      grow.cancel();
    };
  }, [placed]);
  if (!card.queen) return null;
  return (
    <span ref={ref} data-queenmark role="img" aria-label="Queen placed" title="Queen placed" className="text-clay inline-flex shrink-0">
      <QueenIcon size={12} />
    </span>
  );
}

function AdvanceButton({
  card,
  column,
  place = "inline",
}: {
  card: BoardCard;
  column: ColumnId;
  /** "head" gives way to the footer on a phone; "footer" shows only there. */
  place?: "inline" | "head" | "footer";
}) {
  const env = useContext(CardEnvContext);
  const to = env?.nextFor(card, column) ?? null;
  if (!env || !to) return null;
  if (place === "head" && env.mobile) return null;
  const footer = place === "footer";
  return (
    <button
      type="button"
      aria-label={`Move ${card.key} to ${COLUMN_LABELS[to]}`}
      onClick={(e) => {
        e.stopPropagation();
        if (env.leaving?.id === card.id) return;
        env.onAdvance(card, to);
      }}
      className={cn(
        "hover:bg-column inline-flex shrink-0 items-center justify-center rounded-md",
        footer ? "-mb-1 -mr-1 size-7" : "-my-0.5 -mr-1 size-6",
      )}
    >
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path
          d="M2.5 6h7M7 3.5 9.5 6 7 8.5"
          stroke="var(--text-muted)"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}

/** The arrow that sends a card back a column, at the bottom left of its footer. */
function ReturnButton({ card, column }: { card: BoardCard; column: ColumnId }) {
  const env = useContext(CardEnvContext);
  const to = env?.returnFor?.(card, column) ?? null;
  if (!env || !to) return null;
  return (
    <button
      type="button"
      aria-label={`Return ${card.key} to ${COLUMN_LABELS[to]}`}
      onClick={(e) => {
        e.stopPropagation();
        if (env.leaving?.id === card.id) return;
        env.onAdvance(card, to);
      }}
      className="hover:bg-column -mb-1 -ml-1 inline-flex size-7 shrink-0 items-center justify-center rounded-md"
    >
      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path
          d="M9.5 6h-7M5 3.5 2.5 6 5 8.5"
          stroke="var(--text-muted)"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  );
}

/** What each planning agent is doing to an Epic, for its card and drawer. */
export const EPIC_WORK: Partial<Record<AgentRole, string>> = {
  product: "Product Agent is writing the PRD…",
  architect: "Architect Agent is breaking it into tickets…",
  pm: "PM Agent is writing the showcase…",
};

/**
 * How long the agent on a card has been at it, ticking. Shown only while one
 * is working, so a card sitting idle does not look busy.
 */
export function WorkTimer({ since, className }: { since?: string | null; className?: string }) {
  const ms = useElapsed(since);
  if (ms === null) return null;
  return (
    <span
      title="Time the agent has been working on this"
      className={cn("text-muted font-mono text-[10px] tabular-nums", className)}
    >
      {formatCountdown(ms)}
    </span>
  );
}

/** A live line on an Epic while one of its planning agents works. */
function EpicWorking({ card }: { card: BoardCard }) {
  const label = card.agentRole ? EPIC_WORK[card.agentRole] : undefined;
  if (!label) return null;
  return (
    <span className="text-ochre-text flex items-center gap-1.5 text-[11px]">
      <span aria-hidden className="bg-ochre pulse-dot size-[5px] shrink-0 rounded-full" />
      {label}
      <WorkTimer since={card.workingSince} className="ml-auto" />
    </span>
  );
}

/**
 * A red "!" on a card that needs a person: it was put somewhere it cannot
 * work, or its agent stopped. Opening the card says what and how to fix it.
 */
export function ProblemBadge({ card }: { card: BoardCard }) {
  const problem = cardProblem(card);
  if (!problem) return null;
  if (classifyNotice(card)?.severity === "paused") {
    const why = problem.split("\n").filter(Boolean).join(" ");
    return (
      <span title={why} className="text-muted inline-flex shrink-0">
        <NoticeIcon severity="paused" label={`Paused for usage limit: ${why}`} />
      </span>
    );
  }
  const notice = card.misplacedReason ? null : classifyNotice(card);
  if (notice?.severity === "question") {
    return (
      <span title={problem} className="inline-flex shrink-0">
        <NoticeIcon severity="question" label={`Question: ${notice.title}`} />
      </span>
    );
  }
  return (
    <span
      role="img"
      aria-label={`Needs you: ${problem}`}
      title={problem}
      className="bg-crimson text-on-crimson inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[10px] leading-none font-bold"
    >
      !
    </span>
  );
}

/**
 * The mark for a notice: a red warning dot, a yellow alert square, or, for a
 * question an agent is waiting on, a plum speech bubble, or, for a card
 * waiting on an agent's usage, a gray clock.
 */
export function NoticeIcon({ severity, label }: { severity: Notice["severity"]; label?: string }) {
  if (severity === "paused") {
    return (
      <span role="img" aria-label={label ?? "Paused for usage limit"} className="text-muted inline-flex size-4 shrink-0">
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="8" cy="8" r="6.25" />
          <path d="M8 4.5V8l2.5 1.5" />
        </svg>
      </span>
    );
  }
  if (severity === "question") {
    return (
      <span role="img" aria-label={label ?? "Question"} className="text-plum inline-flex size-4 shrink-0">
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
          <path d="M3 2h10a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H7l-3.5 2.6V12H3a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z" fill="currentColor" />
          <text x="8" y="9.6" textAnchor="middle" fontSize="8" fontWeight="700" fill="var(--card)">?</text>
        </svg>
      </span>
    );
  }
  return (
    <span
      role="img"
      aria-label={severity === "warning" ? "Warning" : "Alert"}
      className={cn(
        "inline-flex size-4 shrink-0 items-center justify-center text-[10px] leading-none font-bold",
        severity === "warning"
          ? "bg-crimson text-on-crimson rounded-full"
          : "bg-clay text-on-accent rounded-sm",
      )}
    >
      {severity === "warning" ? "!" : "?"}
    </span>
  );
}

/** What a clash is titled, on the card and in the drawer. */
export function clashTitle(clashes: readonly ScopeClash[]): string {
  return `Shares files with ${clashes.map((c) => c.key).join(", ")}`;
}

/** The card's notice line for a ticket that shares files with an open sibling. */
function ClashLine({ clashes }: { clashes?: ScopeClash[] }) {
  if (!clashes?.length) return null;
  return (
    <span
      data-testid="card-clash"
      className={cn("inline-flex min-w-0 items-center gap-1.5 text-[11px] font-semibold", NOTICE_INK.alert)}
    >
      <NoticeIcon severity="alert" />
      <span className="truncate">{clashTitle(clashes)}</span>
    </span>
  );
}

/** The text colour each kind of notice is written in. */
export const NOTICE_INK: Record<Notice["severity"], string> = {
  warning: "text-crimson",
  alert: "text-clay",
  question: "text-plum",
  paused: "text-muted",
};

/**
 * The same problem, spelled out at the top of an opened card: what is wrong
 * and what to do about it. Some of these reasons name a pull request to merge,
 * so the address in them is a link a person can follow.
 */
export function ProblemNotice({
  card,
  className,
  onOpenChat,
}: {
  card: BoardCard;
  className?: string;
  /** Switches to the card's chat where it is not on screen; shown for a question. */
  onOpenChat?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const bodyId = useId();
  const problem = cardProblem(card);
  if (!problem) return null;
  const long = problem.length > CLAMP_AFTER || problem.includes("\n");
  const asking = !!onOpenChat && isQuestion(card.blockedReason);
  const lead = card.misplacedReason ? "It can't work here" : isQuestion(card.blockedReason) ? "Question" : "This needs you";
  return (
    <div role="alert" className={cn("bg-crimson/10 text-ink rounded-md px-2.5 py-2 text-[12px] leading-5", className)}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-9 w-full cursor-pointer items-center gap-2 text-left"
      >
        <span
          aria-hidden
          className="bg-crimson text-on-crimson inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[10px] leading-none font-bold"
        >
          !
        </span>
        <span className="min-w-0 flex-1 font-semibold">{lead}</span>
        <NoticeChevron open={open} />
      </button>
      {open && (
        <div id={bodyId} className="min-w-0 pl-6">
          {/* Opened, a long notice scrolls inside itself: it sits in the drawer's
              fixed header, and growing past the screen would leave nothing below
              it reachable. */}
          <p
            className={cn(
              "whitespace-pre-line",
              long && !expanded && "line-clamp-3",
              long && expanded && "max-h-[30dvh] overflow-y-auto overscroll-contain",
            )}
          >
            <LinkifiedText text={problem} />
          </p>
          <div className="mt-1 flex gap-3">
            {long && (
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
                className="text-fg-muted hover:text-fg text-[12px] underline"
              >
                {expanded ? "Show less" : "Show more"}
              </button>
            )}
            {asking && (
              <button type="button" onClick={onOpenChat} className="text-fg text-[12px] font-medium underline">
                Answer in the chat
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/** The chevron at the end of a notice's header: points down, turns over when it is open. */
export function NoticeChevron({ open }: { open: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
      data-open={open}
      className={cn("text-muted shrink-0 motion-safe:transition-transform motion-safe:duration-150 motion-safe:ease-out", open && "rotate-180")}
    >
      <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** A notice longer than this is clamped to about three lines. */
const CLAMP_AFTER = 160;

/** Which epic a ticket belongs to, or what an orphan is. */
function EpicLine({ card }: { card: BoardCard }) {
  const env = useContext(CardEnvContext);
  const epic = card.epicId ? env?.epics.get(card.epicId) : undefined;
  const text = epic ? `${epic.key} · ${epic.title}` : isBug(card, env?.epics ?? NO_EPICS) ? "Triage" : card.epicId ? null : "Raw idea";
  if (!text) return null;
  return <span className="text-muted truncate font-mono text-[10px]">{text}</span>;
}

/**
 * The surface every card is drawn on. It carries the card's id for the
 * colony's effects, a canvas for the trails its ants dig, and a slight tilt
 * toward the pointer.
 */
function CardShell({
  card,
  className,
  children,
}: {
  card: BoardCard;
  className?: string;
  children: React.ReactNode;
}) {
  const colony = useColony();
  const lastHover = useRef(0);
  return (
    <div
      data-tid={card.id}
      onPointerEnter={() => {
        if (!colony) return;
        const now = performance.now();
        if (now - lastHover.current > 70) {
          lastHover.current = now;
          colony.sfx("hover");
        }
      }}
      onPointerMove={(e) => {
        if (!colony || colony.fx.reducedMotion || e.pointerType === "touch" || e.buttons) return;
        const el = e.currentTarget;
        const r = el.getBoundingClientRect();
        const px = (e.clientX - r.left) / r.width - 0.5;
        const py = (e.clientY - r.top) / r.height - 0.5;
        el.style.transform = `perspective(700px) rotateX(${(-py * 5).toFixed(2)}deg) rotateY(${(px * 7).toFixed(2)}deg) translateY(-2px)`;
      }}
      onPointerLeave={(e) => {
        e.currentTarget.style.transform = "";
      }}
      className={cn(
        "relative isolate rounded-lg border transition-[transform,box-shadow,background-color,border-color] duration-150 ease-[cubic-bezier(.2,.8,.2,1)] hover:shadow-[0_12px_24px_-14px_color-mix(in_srgb,var(--anthracite)_35%,transparent)]",
        className,
      )}
    >
      <canvas
        data-trail
        aria-hidden
        className="pointer-events-none absolute inset-0 -z-10 size-full rounded-lg"
      />
      {children}
    </div>
  );
}

/**
 * The timer on a queued ticket, top left. Hovered, it names the ticket it is
 * waiting on; its ant crew gathers around it until that one is done.
 */
function QueueTimer({ card }: { card: BoardCard }) {
  const env = useContext(CardEnvContext);
  const blocker = env?.queuedBehind?.(card) ?? null;
  const { view: colony } = useColonySettings();
  // The server's own reason first: it sees every board on the repository.
  const label = card.blockedReason
    ? card.blockedReason
    : blocker
      ? `Waiting for ${blocker.key} to finish. It starts on its own then.`
      : colony?.colonySize
        ? "Up next. It starts when a slot in the colony frees."
        : "Up next. Starting now.";
  return (
    <span
      data-queue
      role="img"
      aria-label={label}
      title={label}
      className="inline-flex size-4 shrink-0 items-center justify-center"
    >
      <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
        <circle cx="7" cy="8" r="5" stroke="var(--clay)" strokeWidth="1.3" />
        <path d="M5.5 1.5h3M7 1.5v1.5" stroke="var(--clay)" strokeWidth="1.3" strokeLinecap="round" />
        <path d="M7 8V5.5M7 8l1.8 1.2" stroke="var(--terracotta-deep)" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
    </span>
  );
}

/** When the card entered its column, short, and outside Done how long it has been there; the full timestamp is the title. */
function EnteredAt({ card, column }: { card: BoardCard; column: ColumnId }) {
  const inColumn = useElapsed(card.enteredAt);
  if (!card.enteredAt) return <WorkTimer since={card.workingSince} />;
  const at = new Date(card.enteredAt);
  if (Number.isNaN(at.getTime())) return <WorkTimer since={card.workingSince} />;
  const short = at.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return (
    <time
      dateTime={card.enteredAt}
      title={at.toLocaleString("en-US", { dateStyle: "full", timeStyle: "long" })}
      className="text-muted font-mono text-[10px]"
    >
      {/* Wraps between the parts, never inside one. */}
      {column === "done" && <span className="whitespace-nowrap">Done </span>}
      {short.split(/(?<=,) /).map((part, i) => (
        <span key={i} className="whitespace-nowrap">
          {i > 0 && " "}
          {part}
        </span>
      ))}
      {column !== "done" &&
        (card.workingSince ? (
          <> <span className="whitespace-nowrap"><WorkTimer since={card.workingSince} /></span></>
        ) : (
          inColumn != null && <> <span className="whitespace-nowrap">{formatDuration(Math.max(0, inColumn))}</span></>
        ))}
    </time>
  );
}

/** Tokens this card has used in its current column; nothing until some are. */
function ColumnTokens({ card, className }: { card: BoardCard; className?: string }) {
  const t = card.columnTokens;
  const total = t ? t.tokensIn + t.tokensOut : 0;
  if (!t || total <= 0) return null;
  return (
    <span
      title={t.unreported ? "Some work here reported no tokens" : undefined}
      className={cn("text-muted ml-2 font-mono text-[10px] whitespace-nowrap tabular-nums", className)}
    >
      {compact(total)} tokens
    </span>
  );
}

/** The entry time, and on a phone the return arrow at the bottom left and the advance arrow at the bottom right. */
function CardFooter({ card, column }: { card: BoardCard; column: ColumnId }) {
  const env = useContext(CardEnvContext);
  const mobile = !!env?.mobile;
  const hasReturn = mobile && !!env?.returnFor?.(card, column);
  const hasAdvance = mobile && !!env?.nextFor(card, column);
  const hasTokens = !!card.columnTokens && card.columnTokens.tokensIn + card.columnTokens.tokensOut > 0;
  if (!card.enteredAt && !card.workingSince && !hasReturn && !hasAdvance && !hasTokens) return null;
  return (
    <div className={cn("flex items-center justify-between", (hasReturn || hasAdvance) && "-mt-1")}>
      {hasReturn && <ReturnButton card={card} column={column} />}
      <EnteredAt card={card} column={column} />
      <ColumnTokens card={card} />
      <div className="flex-grow" />
      {hasAdvance && <AdvanceButton card={card} column={column} place="footer" />}
    </div>
  );
}

function TicketHead({ card, column }: { card: BoardCard; column: ColumnId }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex min-h-[18px] items-center gap-1.5">
        {card.status === "queued" && <QueueTimer card={card} />}
        <CardQueenMark card={card} />
        <span className="text-muted shrink-0 font-mono text-[10px] whitespace-nowrap">{card.key}</span>
        <div className="flex-grow" />
        <ProblemBadge card={card} />
        <AdvanceButton card={card} column={column} place="head" />
      </div>
      <div data-testid="card-tags" className="flex min-w-0 flex-wrap items-center gap-1.5">
        <CardTypeTag card={card} />
        {(card.scouts ?? 0) > 0 && !card.scoutPick && card.status === "running" && (
          <span data-scouts aria-label={`${card.scouts} ${card.scouts === 1 ? "scout" : "scouts"} out`} className="inline-flex">
            <CoinBadge title="Scouts trying it at once">
              {card.scouts}
              <WalkingAnt />
            </CoinBadge>
          </span>
        )}
        <SpBadge points={card.storyPoints} done={card.status === "merged"} />
      </div>
    </div>
  );
}

function Title({ children, muted = false }: { children: React.ReactNode; muted?: boolean }) {
  return (
    <h3 className={cn("text-[13px] leading-card font-medium text-pretty", muted ? "text-muted" : "text-ink")}>
      {children}
    </h3>
  );
}

/* -------------------------------------------------------------------------
 * Backlog
 * ---------------------------------------------------------------------- */

/** "Waits for EPIC-95": under an Epic's title while an Epic it waits for is not done. */
function WaitsForLine({ epic }: { epic: BoardCard }) {
  const env = useContext(CardEnvContext);
  const open = openWaits(epic, env?.epics.values() ?? []);
  if (open.length === 0) return null;
  return (
    <span className="text-muted font-mono text-[10px]">
      Waits for {open.map((e) => e.key).join(", ")}
    </span>
  );
}

function BacklogEpic({
  card,
  column,
  extras,
}: {
  card: BoardCard;
  column: ColumnId;
  extras: CardExtras;
}) {
  return (
    <CardShell card={card} className="bg-card border-line flex flex-col gap-2 p-3">
      <div className="flex min-h-[18px] items-center gap-1.5">
        <CoinBadge tone="epic" className="tracking-[0.08em]">
          EPIC
        </CoinBadge>
        <CardTypeTag card={card} />
        <CardQueenMark card={card} />
        <span className="text-muted font-mono text-[10px]">{card.key}</span>
        <div className="flex-grow" />
        <ProblemBadge card={card} />
        <AdvanceButton card={card} column={column} />
      </div>
      <h3 className="text-ink font-serif text-[15px] leading-dense font-semibold">
        {card.title}
      </h3>
      {extras.summary && (
        <p className="text-muted text-[11px] leading-[1.5]">{extras.summary}</p>
      )}
      <EpicWorking card={card} />
      <WaitsForLine epic={card} />
      {extras.stageLabel && (
        <span className="text-muted font-mono text-[10px]">{extras.stageLabel}</span>
      )}
      <ColumnTokens card={card} className="ml-0" />
    </CardShell>
  );
}

function RawIdea({
  card,
  column,
  extras,
}: {
  card: BoardCard;
  column: ColumnId;
  extras: CardExtras;
}) {
  return (
    <CardShell card={card} className="bg-card border-line flex flex-col gap-2 p-3">
      <TicketHead card={card} column={column} />
      <Title>{card.title}</Title>
      <span className="text-muted truncate font-mono text-[10px]">
        {isBug(card, NO_EPICS) ? "Triage" : "Raw idea"}
        {extras.age ? ` · ${extras.age}` : ""}
      </span>
      <CardFooter card={card} column={column} />
    </CardShell>
  );
}

/* -------------------------------------------------------------------------
 * In Progress
 * ---------------------------------------------------------------------- */

function RunningCard({
  card,
  column,
  extras,
  agentLabel,
}: {
  card: BoardCard;
  column: ColumnId;
  extras: CardExtras;
  agentLabel: string | null;
}) {
  const model = modelTag(card.model);
  return (
    <CardShell card={card} className="bg-card border-clay pulse-card flex flex-col gap-2 p-3">
      <TicketHead card={card} column={column} />
      <Title>{card.title}</Title>
      <EpicLine card={card} />

      <div className="flex items-center gap-1.5">
        {agentLabel && (
          <span title={model ?? undefined}>
            <StatusChip tone="clay" pulsing>
              {agentLabel}
            </StatusChip>
          </span>
        )}
      </div>

      {extras.progress && (
        <ProgressBar
          value={extras.progress.fraction}
          label={`${card.key} progress`}
          caption={extras.progress.label}
        />
      )}

      {extras.sandboxId && (
        <div className="border-hairline flex items-center gap-1.5 border-t pt-2">
          <TerminalIcon />
          <span className="text-muted font-mono text-[10px]">
            {extras.sandboxId}
          </span>
        </div>
      )}
      <CardFooter card={card} column={column} />
    </CardShell>
  );
}

/** In Progress, waiting its turn behind a ticket writing the same files. */
function QueuedCard({ card, column }: { card: BoardCard; column: ColumnId }) {
  return (
    <CardShell card={card} className="bg-nested-muted border-line flex flex-col gap-2 p-3">
      <TicketHead card={card} column={column} />
      <Title muted>{card.title}</Title>
      <EpicLine card={card} />
      <CardFooter card={card} column={column} />
    </CardShell>
  );
}

/* -------------------------------------------------------------------------
 * In Review
 * ---------------------------------------------------------------------- */

/** Rebase & Merge: the stage a ticket waits in for its merge. */
const MERGE_STAGE = 7;

function ReviewCard({
  card,
  column,
  extras,
  agentLabel,
}: {
  card: BoardCard;
  column: ColumnId;
  extras: CardExtras;
  agentLabel: string | null;
}) {
  const env = useContext(CardEnvContext);
  const failed = extras.checks?.failed ?? 0;
  const passed = extras.checks?.passed ?? 0;
  // A check reported on this head outranks what the board knew at load.
  const noCi = extras.ci === "none" || (!extras.ci && failed === 0 && passed === 0 && env?.noCi === true);
  // No CI detail is unknown, not running: only a pending report says running.
  // A card at the merge stage is past CI by construction, whatever the board
  // has heard, unless a check on this head said otherwise.
  const atMerge = card.status === "review" && card.stage === MERGE_STAGE;
  const green =
    extras.ci === "passing" || (failed === 0 && passed > 0) || (atMerge && !extras.ci && failed === 0);
  // Approved, green and at the merge stage: nothing but the merge is left, and
  // it is not this card's move — with auto-merge off it waits for a person to
  // merge on GitHub, with it on Formic does it. Either way it is *ready* to
  // merge, not mid-merge, so the chip says so rather than implying a merge that
  // is already in flight and never lands.
  const readyToMerge = atMerge;
  const reviewerAtWork = !!extras.reviewState || !!(card.workingSince && agentLabel);
  // A merge that failed rolls the card back with why; say it on the card.
  const problem = cardProblem(card);

  return (
    <CardShell
      card={card}
      className={cn("bg-card flex flex-col gap-2 p-3", green ? "border-jade-line" : "border-line")}
    >
      <TicketHead card={card} column={column} />
      <Title>{card.title}</Title>
      <EpicLine card={card} />

      <div className="flex flex-wrap gap-1.5">
        {failed > 0 || extras.ci === "failing" ? (
          <StatusChip tone="crimson">
            {failed > 0 ? `${failed} check${failed === 1 ? "" : "s"} failed` : "Checks failed"}
          </StatusChip>
        ) : noCi ? (
          <StatusChip tone="jade">
            {env?.autoMerge ? "No CI · auto-merging…" : "No CI · please merge manually"}
          </StatusChip>
        ) : green ? (
          <StatusChip tone="jade">
            {passed > 0 ? `${passed} check${passed === 1 ? "" : "s"} passed` : "Checks passed"}
          </StatusChip>
        ) : extras.ci === "pending" ? (
          <StatusChip tone="clay" pulsing>
            CI running
          </StatusChip>
        ) : (
          <StatusChip tone="neutral">CI status unknown</StatusChip>
        )}
        {readyToMerge && <StatusChip tone="jade">Ready to merge</StatusChip>}
        {readyToMerge && env?.autoMerge === false && !noCi && (
          <StatusChip tone="neutral">Waiting for you to merge on GitHub</StatusChip>
        )}
        {green && !readyToMerge && !reviewerAtWork && (
          <StatusChip tone="neutral">Waiting for review</StatusChip>
        )}
        {extras.reviewState && (
          <StatusChip tone="rust">{extras.reviewState}</StatusChip>
        )}
        {card.workingSince && agentLabel && (
          <span className="inline-flex items-center gap-1.5">
            <StatusChip tone="clay" pulsing>
              {agentLabel}
            </StatusChip>
          </span>
        )}
      </div>

      {problem && (
        <p data-testid="card-problem" className="text-ink text-[11px] leading-[1.5]">
          <LinkifiedText text={problem} />
        </p>
      )}

      {extras.progress && (
        <ProgressBar
          value={extras.progress.fraction}
          label={`${card.key} progress`}
          caption={extras.progress.label}
        />
      )}

      {/* A failure gets two lines of log on anthracite. Enough to recognise
          the error without opening the sandbox inspector. */}
      {extras.logExcerpt && (
        <div className="bg-anthracite rounded-md p-2">
          <span className="text-log-text block font-mono text-[10px] leading-[1.6]">
            {extras.logExcerpt[0]}
          </span>
          <span className="text-log-error block font-mono text-[10px] leading-[1.6]">
            {extras.logExcerpt[1]}
          </span>
        </div>
      )}

      {extras.diffstat && (
        <div className="border-hairline flex items-center gap-1.5 border-t pt-2 leading-[normal]">
          <span className="text-muted font-mono text-[10px]">
            {extras.diffstat}
          </span>
          <div className="flex-grow" />
          {agentLabel && (
            <span className="text-muted text-[10px] font-semibold">
              {agentLabel}
            </span>
          )}
        </div>
      )}
      <CardFooter card={card} column={column} />
    </CardShell>
  );
}

/* -------------------------------------------------------------------------
 * Done, on its own: a merged ticket with no epic group to sit in.
 * ---------------------------------------------------------------------- */

function DoneCard({ card, column, extras }: { card: BoardCard; column: ColumnId; extras: CardExtras }) {
  const trail = [
    extras.mergeCommit ? `merged ${extras.mergeCommit}` : "merged",
    card.prNumber ? `PR #${card.prNumber}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <CardShell card={card} className="flex flex-col gap-2 border-done-card-line bg-done-card p-3">
      <TicketHead card={card} column={column} />
      <Title>{card.title}</Title>
      <EpicLine card={card} />
      <span className="text-muted inline-flex items-center gap-1.5 font-mono text-[10px]">
        <span aria-hidden className="bg-jade size-[5px] rounded-full" />
        {trail}
      </span>
      <CardFooter card={card} column={column} />
    </CardShell>
  );
}

/* -------------------------------------------------------------------------
 * Generic ticket, for a card that is none of the above (a blocked or failed
 * ticket sitting in Backlog, say).
 * ---------------------------------------------------------------------- */

function PlainTicket({
  card,
  column,
  extras,
}: {
  card: BoardCard;
  column: ColumnId;
  extras: CardExtras;
}) {
  const notice = classifyNotice(card);
  const held = card.status === "waiting" || card.status === "blocked" || notice?.severity === "paused";
  return (
    <CardShell
      card={card}
      className={cn("border-line flex flex-col gap-2 p-3", held ? "bg-nested-muted" : "bg-card")}
    >
      <TicketHead card={card} column={column} />
      <Title muted={held}>{card.title}</Title>
      <EpicLine card={card} />
      {isDrafting(card) ? (
        <span data-testid="card-drafting">
          <StatusChip tone="clay" pulsing>
            Drafting…
          </StatusChip>
        </span>
      ) : notice ? (
        <span
          data-testid="card-notice"
          data-severity={notice.severity}
          title={notice.shortDescription || undefined}
          className={cn(
            "inline-flex min-w-0 items-center gap-1.5 text-[11px] font-semibold",
            NOTICE_INK[notice.severity],
          )}
        >
          <NoticeIcon severity={notice.severity} />
          <span className="truncate">{notice.title}</span>
        </span>
      ) : (
        card.blockedReason && (
          <span className="text-muted inline-flex min-w-0 items-center gap-1.5 font-mono text-[10px]">
            <span aria-hidden className="bg-idle size-[5px] shrink-0 rounded-full" />
            <span className="truncate" title={card.blockedReason}>
              {card.blockedReason}
            </span>
          </span>
        )
      )}
      <ClashLine clashes={extras.scopeClashes} />
      {extras.progress && (
        <ProgressBar
          value={extras.progress.fraction}
          label={`${card.key} progress`}
          caption={extras.progress.label}
        />
      )}
      <CardFooter card={card} column={column} />
    </CardShell>
  );
}

/* -------------------------------------------------------------------------
 * The dispatcher
 * ---------------------------------------------------------------------- */

const AGENT_LABEL: Record<AgentRole, string> = {
  product: "Product Agent",
  architect: "Architect Agent",
  coder: "Coder Agent",
  reviewer: "Reviewer Agent",
  pm: "PM Agent",
};

export function CardBody({
  card,
  column,
  extras,
}: {
  card: BoardCard;
  column: ColumnId;
  extras: CardExtras;
}) {
  const agentLabel = card.agentRole ? AGENT_LABEL[card.agentRole] : null;

  if (card.kind === "epic") return <BacklogEpic card={card} column={column} extras={extras} />;
  // Somewhere it cannot work: none of that column's anatomy applies to it.
  if (card.misplacedIn) return <PlainTicket card={card} column={column} extras={extras} />;

  if (column === "in_progress" && card.status === "running") {
    return <RunningCard card={card} column={column} extras={extras} agentLabel={agentLabel} />;
  }
  if (column === "in_progress" && card.status === "queued") {
    return <QueuedCard card={card} column={column} />;
  }
  if (column === "in_review") {
    return <ReviewCard card={card} column={column} extras={extras} agentLabel={agentLabel} />;
  }
  if (column === "done" && card.status === "merged") {
    return <DoneCard card={card} column={column} extras={extras} />;
  }
  if (column === "backlog" && !card.blockedReason) {
    return <RawIdea card={card} column={column} extras={extras} />;
  }

  return <PlainTicket card={card} column={column} extras={extras} />;
}

/**
 * A top-level board card. Everything that is not an epic accordion — see
 * EpicGroup below — renders through here.
 */
export const KanbanCard = memo(function KanbanCard({
  card,
  column,
  index,
  extras,
  onOpen,
  pending: pendingProp,
  exit: exitProp,
}: {
  card: BoardCard;
  column: ColumnId;
  index: number;
  extras: ExtrasMap;
  onOpen: (card: BoardCard) => void;
  /** Passed by the column so a change to another card's state skips this one; else read from the env. */
  pending?: boolean;
  exit?: "forward" | "back" | null;
}) {
  const env = useContext(CardEnvContext);
  const leaving = env?.leaving;
  const exit = exitProp !== undefined ? exitProp : leaving?.id === card.id ? leaving.direction : null;
  const pending = pendingProp ?? !!env?.pending?.has(card.id);
  return (
    <Draggable draggableId={card.id} index={index} isDragDisabled={pending}>
      {(provided, snapshot) => (
        // The drag handle: focusable, opens on Enter; Space lifts it for the keyboard drag.
        // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
        <li
          ref={provided.innerRef}
          {...provided.draggableProps}
          {...provided.dragHandleProps}
          // The handle's role="button" would make the item a button holding
          // buttons, and a non-item in the column's list.
          role="listitem"
          onClick={() => onOpen(card)}
          onKeyDown={(e) => {
            if (e.target === e.currentTarget && e.key === "Enter") onOpen(card);
          }}
          data-tour={card.title === ONBOARDING_TICKET_TITLE ? "first-ticket" : undefined}
          className={cn(
            "rounded-lg outline-none",
            !pending && "cursor-grab active:cursor-grabbing",
          )}
        >
          {/* Picked up, the card leans into the drag. */}
          <div
            data-pending={pending ? "" : undefined}
            className={cn(
              // Slower to settle than to pick up.
              "rounded-lg transition-transform",
              pending || snapshot.isDragging ? "duration-150" : "duration-[250ms]",
              // Dropped, awaiting the server: a toned-down drag. Reduced
              // motion keeps the shadow and drops the transform.
              pending &&
                !snapshot.isDragging &&
                "scale-[1.02] rotate-[-1deg] shadow-[0_14px_28px_-14px_color-mix(in_srgb,var(--anthracite)_35%,transparent)] motion-reduce:scale-100 motion-reduce:rotate-0",
              exit && "pointer-events-none opacity-0 transition-all duration-200 ease-in",
              exit === "forward" && "translate-x-full",
              exit === "back" && "-translate-x-full",
              snapshot.isDragging &&
                "scale-[1.04] rotate-[-2deg] shadow-[0_28px_48px_-18px_color-mix(in_srgb,var(--anthracite)_45%,transparent),0_2px_6px_color-mix(in_srgb,var(--anthracite)_8%,transparent)]",
            )}
          >
            <CardBody card={card} column={column} extras={extras[card.id] ?? {}} />
          </div>
        </li>
      )}
    </Draggable>
  );
}, (a, b) =>
  a.card === b.card &&
  a.column === b.column &&
  a.index === b.index &&
  a.onOpen === b.onOpen &&
  a.pending === b.pending &&
  a.exit === b.exit &&
  // Only this card's own extras: the map is a new object whenever any card's changes.
  a.extras[a.card.id] === b.extras[b.card.id]);

/* -------------------------------------------------------------------------
 * Epic groups: the To Do DAG accordion and the Done merged group
 * ---------------------------------------------------------------------- */

/**
 * A child row in a To Do accordion, stacked so the key and title stay
 * readable: tag and points, key, title, arrows. Fixed 120px so the trail
 * curves land.
 */
function ChildRow({ card, column }: { card: BoardCard; column: ColumnId }) {
  const blocked = card.status === "waiting" || card.status === "blocked";
  const failed = card.status === "failed";
  const reason = blocked
    ? card.blockedReason ?? `blocked by ${card.dependsOn.length} ticket(s)`
    : undefined;

  return (
    <div
      data-tid={card.id}
      className={cn(
        "border-line relative isolate flex h-[120px] min-w-0 flex-col gap-1 rounded-md border px-2.5 py-2 leading-[normal]",
        blocked || failed ? "bg-nested-muted" : "bg-card",
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span
          aria-hidden
          className={cn(
            "size-[5px] shrink-0 rounded-full",
            failed ? "bg-crimson" : blocked ? "bg-idle" : "bg-clay",
            card.status === "ready" && "pulse-dot",
          )}
        />
        <CardTypeTag card={card} />
        <CardQueenMark card={card} />
        <ProblemBadge card={card} />
        {card.storyPoints != null && (
          <span className="text-muted ml-auto shrink-0 font-mono text-[10px]">{card.storyPoints} SP</span>
        )}
      </div>
      <span className="text-muted font-mono text-[10px] whitespace-nowrap">{card.key}</span>
      <h4
        title={reason}
        className={cn(
          "line-clamp-2 min-h-[34px] text-[12px] leading-[17px] font-medium",
          blocked ? "text-muted" : "text-ink",
        )}
      >
        {card.title}
      </h4>
      <div className="mt-auto flex items-center justify-between">
        <ReturnButton card={card} column={column} />
        <span className="ml-auto">
          <AdvanceButton card={card} column={column} place="footer" />
        </span>
      </div>
    </div>
  );
}

/** A merged row in the Done group. */
function MergedRow({ card, extras }: { card: BoardCard; extras: CardExtras }) {
  const trail = [
    extras.mergeCommit ? `merged ${extras.mergeCommit}` : "merged",
    card.prNumber ? `PR #${card.prNumber}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      data-tid={card.id}
      className="bg-nested border-line flex min-w-0 flex-col gap-1 rounded-md border px-2.5 py-2 leading-[normal]"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span aria-hidden className="bg-jade size-[5px] shrink-0 rounded-full" />
        <CardTypeTag card={card} />
        <CardQueenMark card={card} />
        <span className="text-muted font-mono text-[10px]">{card.key}</span>
        <h4 className="text-ink truncate text-[12px] font-medium">
          {card.title}
        </h4>
      </div>
      <span className="text-muted font-mono text-[10px]">
        {trail.split(" · ").map((part, i) => (
          <span key={part} className="whitespace-nowrap">
            {i > 0 && " · "}
            {part}
          </span>
        ))}
      </span>
    </div>
  );
}

function ChevronUp({ collapsed }: { collapsed: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
      className={cn("transition-transform", collapsed && "rotate-180")}
    >
      <path
        d="M3 7.5 6 4.5 9 7.5"
        stroke="var(--text-muted)"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * An epic and the tickets it owns in this column, rendered as one surface.
 *
 * In To Do that is the DAG: children sit on a tinted ground with the
 * pheromone trails drawn in the gutter beside them. In Done it is the merged
 * group, with the showcase call to action in its header.
 *
 * Each child stays its own Draggable — indices are allotted by the column so
 * they run contiguously through the group — so a ticket can still be pulled
 * out of its epic and dropped in the next column.
 */
export const EpicGroup = memo(function EpicGroup({
  epic,
  tickets,
  column,
  index,
  extras,
  collapsed,
  onToggle,
  onOpen,
  onShowcase,
  pending: pendingProp,
}: {
  epic: BoardCard;
  /** The epic's own tickets in this column, in render order. */
  tickets: BoardCard[];
  column: ColumnId;
  /** The epic's own index; children follow at index + 1, + 2, … */
  index: number;
  extras: ExtrasMap;
  collapsed: boolean;
  onToggle: () => void;
  onOpen: (card: BoardCard) => void;
  onShowcase?: (epic: BoardCard) => void;
  /** Passed by the column; the group redraws only when one of its own cards enters or leaves it. Else read from the env. */
  pending?: ReadonlySet<string>;
}) {
  const own = extras[epic.id] ?? {};
  const done = column === "done";
  const colony = useColony();
  const envPending = useContext(CardEnvContext)?.pending;
  const pending = pendingProp ?? envPending;

  return (
    // Never shrunk to fit: a full column scrolls instead. Without this an
    // overflowing column squeezed each group down to its border.
    <li className={cn(SHELL, "flex shrink-0 flex-col overflow-hidden")}>
      <Draggable
        draggableId={epic.id}
        index={index}
        // Done's order is the epic's completion time, not the person's call;
        // a pending epic waits for the server.
        isDragDisabled={done || !!pending?.has(epic.id)}
      >
        {(provided, snapshot) => (
          <div
            ref={provided.innerRef}
            {...provided.draggableProps}
            {...provided.dragHandleProps}
            // Not a button: it holds the collapse, title and showcase buttons.
            role="group"
            data-tid={epic.id}
            className={cn(
              "border-hairline flex flex-col gap-2 border-b p-3",
              done ? "bg-jade-wash" : "bg-card",
              snapshot.isDragging && "shadow-lift",
            )}
          >
            <div className="flex items-center gap-1.5">
              <CoinBadge
                tone={done ? "merged" : "epic"}
                className="tracking-[0.08em]"
              >
                EPIC
              </CoinBadge>
              <CardQueenMark card={epic} />
              <span className="text-muted font-mono text-[10px]">
                {done
                  ? `${epic.key} · ${epic.doneCount}/${epic.childCount} merged`
                  : epic.key}
              </span>
              <div className="flex-grow" />
              <ProblemBadge card={epic} />
              <button
                type="button"
                onClick={onToggle}
                aria-expanded={!collapsed}
                aria-label={
                  collapsed ? "Expand child tickets" : "Collapse child tickets"
                }
                className="inline-flex size-6 items-center justify-center"
              >
                <ChevronUp collapsed={collapsed} />
              </button>
            </div>

            <h3 className="text-ink font-serif text-[15px] leading-dense font-semibold">
              <button
                type="button"
                onClick={() => onOpen(epic)}
                className="text-left"
              >
                {epic.title}
              </button>
            </h3>

            {!done && <EpicWorking card={epic} />}

            {!done && own.dagSummary && (
              <span className="text-muted font-mono text-[10px]">
                {own.dagSummary}
              </span>
            )}

            {!done && <WaitsForLine epic={epic} />}

            <ColumnTokens card={epic} className="ml-0 self-start" />

            {done && onShowcase && (
              <button
                type="button"
                onPointerEnter={() => colony?.sfx("hover")}
                onClick={() => {
                  colony?.sfx("click");
                  onShowcase(epic);
                }}
                className="bg-cta inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-3 text-[12px] font-semibold text-white transition-opacity hover:opacity-90"
              >
                View showcase
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path
                    d="M2.5 6h7M7 3.5 9.5 6 7 8.5"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            )}
          </div>
        )}
      </Draggable>

      {!collapsed && tickets.length > 0 && (
        <div
          className={cn(
            // A long list scrolls inside the group, so one big Epic does not
            // push everything else in the column out of reach.
            "group scroll-area relative max-h-[min(420px,55dvh)] overflow-x-hidden",
            done ? "bg-card p-3" : "bg-nested py-3 pr-3 pl-8",
          )}
        >
          {!done && (
            <ColumnTrail
              unlocked={tickets.map(
                (c) => c.status !== "waiting" && c.status !== "blocked",
              )}
            />
          )}
          <div className="flex min-w-0 flex-col [&>div:not(:last-child)]:mb-2">
            {tickets.map((child, i) => (
              <Draggable
                key={child.id}
                draggableId={child.id}
                index={index + 1 + i}
                isDragDisabled={!!pending?.has(child.id)}
              >
                {(provided, snapshot) => (
                  // The drag handle: focusable, opens on Enter; Space lifts it for the keyboard drag.
                  // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
                  <div
                    ref={provided.innerRef}
                    {...provided.draggableProps}
                    {...provided.dragHandleProps}
                    role="group"
                    onClick={() => onOpen(child)}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && e.key === "Enter") onOpen(child);
                    }}
                    className={cn(
                      "rounded-md outline-none",
                      !pending?.has(child.id) && "cursor-grab active:cursor-grabbing",
                      snapshot.isDragging && "shadow-lift",
                    )}
                  >
                    {done ? (
                      <MergedRow card={child} extras={extras[child.id] ?? {}} />
                    ) : (
                      <ChildRow card={child} column={column} />
                    )}
                  </div>
                )}
              </Draggable>
            ))}
          </div>
        </div>
      )}
    </li>
  );
}, (a, b) => {
  if (
    a.epic !== b.epic ||
    a.column !== b.column ||
    a.index !== b.index ||
    a.collapsed !== b.collapsed ||
    a.onOpen !== b.onOpen ||
    a.onShowcase !== b.onShowcase ||
    a.tickets.length !== b.tickets.length
    // onToggle is left out: the column builds it fresh each render, and it only
    // ever toggles this epic's id.
  ) {
    return false;
  }
  const same = (x: BoardCard, y: BoardCard) =>
    x === y &&
    a.extras[x.id] === b.extras[y.id] &&
    !!a.pending?.has(x.id) === !!b.pending?.has(y.id);
  return same(a.epic, b.epic) && a.tickets.every((t, i) => same(t, b.tickets[i]!));
});
