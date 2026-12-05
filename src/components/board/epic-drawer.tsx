"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  keyboardStyles,
  useKeyboardInset,
} from "@/lib/hooks/use-keyboard-inset";
import { cn } from "@/components/ui/cn";
import { useRestoreFocus } from "@/lib/hooks/use-restore-focus";
import { useFocusTrap } from "@/lib/hooks/use-focus-trap";
import { StepIndicator } from "@/components/ui/step-indicator";
import { MarkdownLite } from "@/components/ui/markdown-lite";
import { StatusPill } from "@/components/ui/status-pill";
import { CardChat } from "./card-chat";
import { DagPane } from "./dag-pane";
import { PrdPane } from "./prd-pane";
import { AttachmentGallery } from "./attachment-gallery";
import { ProblemNotice, WorkTimer } from "./card";
import { NoticeBanner } from "./notice-banner";
import { classifyNotice } from "@/lib/domain/notice";
import { isQuestion } from "@/lib/domain/question";
import {
  AGENT_ROLE_LABELS,
  COLUMN_AGENT_ROLE,
  type BoardCard,
  type Prd,
} from "@/lib/domain/entities";
import { columnFor, COLUMN_LABELS, isStalled } from "@/lib/domain/status";
import { LIFECYCLE_STAGES } from "@/lib/domain/stages";
import { EpicTimeline } from "./epic-timeline";
import { CardTokens } from "./card-tokens";
import { QueenPanel } from "./queen-panel";
import { OpinionScoutButton } from "./scouts-panel";

interface EpicDetail {
  epic: BoardCard | null;
  title: string;
  rawRequest: string;
  prd: Prd | null;
  /** The PM Agent's write-up, written when someone asks for it on a done Epic. */
  showcase: string | null;
  children: BoardCard[];
  /** Its planning stopped, and a person can start it again. */
  canRetry: boolean;
  /** Done, with no showcase and no PM run active. */
  canGenerateShowcase: boolean;
}

const ACTION =
  "border-line rounded border px-1.5 py-0.5 text-[12px] disabled:opacity-50";

/**
 * Dual-pane Epic drawer: the PRD on the left in editorial serif, the child
 * ticket DAG with its file boundaries on the right.
 *
 * Full-screen bottom sheet on mobile, per the responsiveness rules.
 */
export function EpicDrawer({
  epicId,
  onClose,
  onOpenTicket,
  streamingPrd,
  listedAs,
  onChanged,
}: {
  epicId: string | null;
  onClose: () => void;
  /** Opens one of its tickets in its own view. */
  onOpenTicket?: (ticketId: string) => void;
  /** Live PRD text while the Product Agent writes. */
  streamingPrd?: string;
  /** The board's view of this Epic's state; a change means look again. */
  listedAs?: string;
  /** The Epic was archived: the board should look again. */
  onChanged?: () => void;
}) {
  const [detail, setDetail] = useState<EpicDetail | null>(null);
  const [failed, setFailed] = useState(false);
  const [tab, setTab] = useState<"prd" | "dag" | "chat">("prd");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useRestoreFocus(!!epicId);
  const trapKeys = useFocusTrap({ onEscape: onClose });
  // Move focus into the dialog so Tab and Escape act on it, not on the board behind.
  const dialogRef = useRef<HTMLDivElement>(null);
  const opened = !!epicId;
  useEffect(() => {
    const el = dialogRef.current;
    if (opened && el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
  }, [opened]);

  // Another Epic: nothing of the last one's stays on screen.
  const [shownFor, setShownFor] = useState(epicId);
  if (epicId !== shownFor) {
    setShownFor(epicId);
    setDetail(null);
    setFailed(false);
    setActionError(null);
  }
  const loading = !!epicId && !detail && !failed;

  const load = useCallback(async () => {
    if (!epicId) return;
    return fetch(`/api/epics/${epicId}`, { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<EpicDetail>) : null))
      .then(
        (found) => (found ? setDetail(found) : setFailed(true)),
        () => setFailed(true),
      );
  }, [epicId]);

  // Load on open, and again when the Product Agent finishes writing, so the
  // streamed draft is replaced by the stored document.
  const prdWritten = streamingPrd === "";
  useEffect(() => {
    void load();
  }, [load, prdWritten, listedAs]);

  // While an agent works on it, look again now and then: its answer may
  // come from GitHub Actions, which streams nothing here.
  const working = !!detail?.epic?.agentRole;
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") void load();
    }, 15_000);
    return () => clearInterval(timer);
  }, [working, load]);

  const save = useCallback(
    async (prd: Prd) => {
      if (!epicId) return;
      const res = await fetch(`/api/epics/${epicId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prd }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        throw new Error(body?.error ?? "Could not save the PRD.");
      }
      await load();
    },
    [epicId, load],
  );

  const generateShowcase = useCallback(async () => {
    if (!epicId) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/epics/${epicId}/showcase`, {
        method: "POST",
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        setActionError(
          body?.error ?? "That did not work. Try again in a moment.",
        );
        return;
      }
      await load();
    } catch {
      setActionError("That did not work. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  }, [epicId, load]);

  const act = useCallback(
    async () => {
      if (!epicId) return;
      setBusy(true);
      setActionError(null);
      try {
        const res = await fetch(`/api/epics/${epicId}`, { method: "POST" });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          setActionError(
            body?.error ?? "That did not work. Try again in a moment.",
          );
          return;
        }
        await load();
      } catch {
        setActionError("That did not work. Try again in a moment.");
      } finally {
        setBusy(false);
          }
    },
    [epicId, load],
  );

  const archive = useCallback(async () => {
    if (!epicId) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/epics/${epicId}/archive`, {
        method: "PATCH",
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as {
          error?: string;
        } | null;
        setActionError(body?.error ?? "Could not archive this Epic.");
        return;
      }
      onChanged?.();
      onClose();
    } catch {
      setActionError("Could not archive this Epic.");
    } finally {
      setBusy(false);
    }
  }, [epicId, onChanged, onClose]);

  const [stopping, setStopping] = useState(false);
  /** Stops whichever agent is on the Epic: writing its PRD, breaking it down, its showcase. */
  const stop = useCallback(async () => {
    if (!epicId) return;
    setBusy(true);
    setStopping(true);
    setActionError(null);
    try {
      const res = await fetch(`/api/epics/${epicId}/stop`, { method: "POST" });
      if (!res.ok && res.status !== 409) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setActionError(body?.error ?? "Could not stop the agent. Try again in a moment.");
      }
      await load();
      onChanged?.();
    } catch {
      setActionError("Could not stop the agent. Try again in a moment.");
    } finally {
      setBusy(false);
      setStopping(false);
    }
  }, [epicId, load, onChanged]);

  const kb = keyboardStyles(useKeyboardInset());

  if (!epicId) return null;

  const epic = detail?.epic;
  const stalledAt = epic && isStalled(epic.status) ? epic.stage : null;
  const asking = isQuestion(epic?.blockedReason);
  const failedAt = asking ? null : stalledAt;
  const askedAt = asking ? stalledAt : null;
  const notice = epic && !epic.misplacedReason ? classifyNotice(epic) : null;
  const children = detail?.children ?? [];

  const chat = epic && (
    <CardChat
      kind="epic"
      cardId={epicId}
      agentLabel={
        AGENT_ROLE_LABELS[
          COLUMN_AGENT_ROLE[columnFor(epic.status, epic.stalledIn)]
        ]
      }
    />
  );

  return (
    <div
      role="presentation"
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center sm:p-4"
      style={kb.backdrop}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <div
        role="dialog"
        aria-modal
        ref={dialogRef}
        tabIndex={-1}
        onKeyDown={trapKeys}
        aria-label="Epic detail"
        style={kb.panel}
        className="bg-bg border-line flex h-[92dvh] outline-none w-full max-w-5xl flex-col rounded-t-lg border sm:h-[85dvh] sm:rounded-lg"
      >
        <header className="border-line shrink-0 border-b p-4">
          {epic &&
            !kb.open &&
            (notice ? (
              <NoticeBanner notice={notice} className="mb-3" onOpenChat={() => setTab("chat")} />
            ) : (
              <ProblemNotice card={epic} className="mb-3" onOpenChat={() => setTab("chat")} />
            ))}
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
            <div className="min-w-0 sm:flex-1">
              <span className="text-fg-subtle font-mono text-[10px]">
                {epic?.key ?? "EPIC"}
              </span>
              <h2 className="mt-0.5 font-serif text-[18px] leading-tight font-semibold">
                {detail?.title ?? (loading ? "Loading…" : "Epic")}
              </h2>
              {epic && (
                <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                  <StatusPill status={epic.status} blockedReason={epic.blockedReason} />
                  {epic.workingSince && (
                    <span className="text-ochre-text inline-flex items-center gap-1 text-[11px]">
                      Working for{" "}
                      <WorkTimer
                        since={epic.workingSince}
                        className="text-ochre-text"
                      />
                    </span>
                  )}
                  {epic.childCount > 0 && (
                    <span className="text-fg-subtle text-[11px]">
                      {epic.doneCount} of {epic.childCount} merged
                    </span>
                  )}
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center justify-start gap-1.5 sm:justify-end">
              {working && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void stop()}
                  className="text-crimson-text dark:text-log-error hover:bg-crimson-text/10 dark:hover:bg-log-error/10 rounded border border-current px-1.5 py-0.5 text-[12px] font-medium disabled:opacity-60"
                >
                  {stopping ? "Stopping…" : "Stop agent"}
                </button>
              )}
              {detail?.canRetry && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void act()}
                  className={cn(ACTION, "text-fg hover:border-line-strong")}
                >
                  Retry
                </button>
              )}
              {detail?.canGenerateShowcase && (
                <button
                  type="button"
                  disabled={busy || epic?.agentRole === "pm"}
                  onClick={() => void generateShowcase()}
                  className={cn(ACTION, "text-fg hover:border-line-strong")}
                >
                  Generate showcase
                </button>
              )}
              {epic && (
                <QueenPanel
                  card={epic}
                  onChanged={() => {
                    void load();
                    onChanged?.();
                  }}
                />
              )}
              {epic && (
                <OpinionScoutButton
                  card={epic}
                  onChanged={() => {
                    void load();
                    onChanged?.();
                  }}
                />
              )}
              {epic && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void archive()}
                  className="border-line bg-card rounded border px-2.5 py-1 text-[12px] font-medium whitespace-nowrap disabled:opacity-50"
                >
                  Archive
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                aria-label="Close"
                className="text-fg-muted hover:text-fg border-line rounded border px-1.5 py-0.5 text-[12px]"
              >
                Close
              </button>
            </div>
          </div>

          {actionError && (
            <p
              role="alert"
              className="text-crimson-text mt-2 text-[12px] leading-[1.5]"
            >
              {actionError}
            </p>
          )}

          {!kb.open &&
            (children.length > 0 ? (
              <EpicTimeline
                className="mt-3"
                tickets={children}
                onOpenTicket={onOpenTicket}
              />
            ) : (
              <StepIndicator
                className="mt-3"
                stages={LIFECYCLE_STAGES.slice(0, 3)}
                current={Math.min(epic?.stage ?? 1, 3)}
                failedAt={failedAt == null ? null : Math.min(failedAt, 3)}
                askedAt={askedAt == null ? null : Math.min(askedAt, 3)}
                working={epic?.status === "running" || !!epic?.agentRole}
              />
            ))}

          {/* Survives the toast that announced it: where it came from, and why. */}
          {epic?.rerouteFrom && (
            <p className="bg-sunken text-fg-muted mt-3 rounded-md px-2 py-1.5 text-[12px] leading-5">
              Moved from {COLUMN_LABELS[epic.rerouteFrom]}: {epic.rerouteReason}
            </p>
          )}
        </header>

        {/* PRD, Tickets and Chat are tabs at every width. */}
        <div className="border-line flex shrink-0 gap-0.5 border-b px-2 py-1">
          {(["prd", "dag", "chat"] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              className={cn(
                "rounded px-2 py-1 text-[12px] font-medium",
                tab === t ? "bg-cta text-on-amber" : "text-fg-muted",
              )}
            >
              {t === "prd"
                ? "PRD"
                : t === "dag"
                  ? `Tickets (${detail?.children.length ?? 0})`
                  : "Chat"}
            </button>
          ))}
        </div>

        {tab === "prd" ? (
          <div className="min-h-0 overflow-y-auto">
            {detail?.showcase && (
              <section
                aria-label="Showcase"
                className="border-line bg-jade-wash border-b p-4"
              >
                <span className="text-jade-chip-text font-mono text-[10px] tracking-[0.12em]">
                  SHOWCASE · PM AGENT
                </span>
                <MarkdownLite
                  text={detail.showcase}
                  className="text-fg mt-2 text-[13px] leading-[1.6]"
                />
              </section>
            )}
            <PrdPane
              prd={detail?.prd ?? null}
              rawRequest={detail?.rawRequest ?? ""}
              streaming={streamingPrd}
              writing={epic?.agentRole === "product"}
              onSave={save}
            />
            {epic && (
              <div className="px-4 pb-4">
                <AttachmentGallery epicId={epic.id} />
              </div>
            )}
            {epic && (
              <div className="px-4 pb-4">
                <CardTokens key={`${epic.id}:${epic.status}`} cardId={epic.id} kind="epic" />
              </div>
            )}
          </div>
        ) : tab === "chat" ? (
          <div className="bg-sunken flex min-h-0 flex-1 flex-col">{chat}</div>
        ) : (
          <div className="bg-sunken flex min-h-0 flex-1 flex-col overflow-y-auto">
            <DagPane
              tickets={detail?.children ?? []}
              onOpen={onOpenTicket && ((t) => onOpenTicket(t.id))}
            />
          </div>
        )}
      </div>
    </div>
  );
}
