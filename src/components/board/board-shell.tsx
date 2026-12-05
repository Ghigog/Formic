"use client";

import { AutoTour } from "@/components/onboarding/tour";
import { markSeen, useActiveTour } from "@/components/onboarding/store";
import type { ComponentProps } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Board } from "./board";
import { ArchiveView } from "./archive-view";
import { NewItemDialog, type CaptureColumn } from "./new-item-dialog";
import { EpicDrawer } from "./epic-drawer";
import { TicketDrawer, type SubscribeToEvents } from "./ticket-drawer";
import type { FormicEvent } from "@/lib/domain/events";
import {
  AmbientDrawer,
  type AmbientStats,
} from "@/components/ui/ambient-drawer";
import type { ExtrasMap } from "./card";
import type { BoardCard } from "@/lib/domain/entities";
import { useBoard } from "@/lib/hooks/use-board";
import { useAgents, type AgentUsage, type TokenWindowView } from "@/lib/hooks/use-agents";
import { useAssistant } from "@/lib/hooks/use-assistant";
import { firstQuestion, isQuestion } from "@/lib/domain/question";
import { AgentEditor } from "./agent-editor";
import { SetupCard, SetupDialog, type KeylessAgent } from "./setup-dialog";
import { useRunnerSetup } from "@/lib/hooks/use-runner-setup";
import { provider, secretNameFor } from "@/lib/llm/providers";
import type { AgentPreset, ColumnAgents, ColumnOverrides, ScoutAgents } from "@/lib/domain/entities";
import { ScoutAgentsProvider } from "./scout-agents";
import type { ColumnId } from "@/lib/domain/status";
import type { Account } from "./account-menu";
import type { AssistantControls } from "./assistant";
import { ColonyProvider, useColony } from "@/components/colony/colony";
import { KPI_OPEN_TICKET_EVENT, type KpiOpenTicketDetail } from "@/components/colony/kpi-charts";
import {
  LazyColonyTimeline,
  LazyColonyToast,
  LazyEpicWinDialog,
  LazySpikeFindingsDialog,
  LazyRerouteToast,
} from "@/components/colony/lazy";
import { LazySentinelsPage, UnlockAllDialog } from "@/components/sentinels/lazy";
import { PlaytestProvider } from "@/components/playtest/playtest-context";
import { featureUnlocked, scoreOf } from "@/lib/colony/game";
import { SentinelsProvider } from "@/components/sentinels/store";
import type { SentinelStates } from "@/lib/sentinels/view";
import { ColonyPopover, NestButton } from "@/components/colony/nest";
import type { RerouteNotice } from "@/components/colony/overlays";

/**
 * Client shell: owns the live board state, the capture dialog and the ambient
 * bar. Everything it renders is driven by the server plus the event stream.
 *
 * The shell is a fixed-height flex column — header, board, ambient drawer —
 * so the columns scroll inside their wells rather than the page scrolling
 * under a floating bar.
 */
export function BoardShell({
  initialCards,
  initialExtras = {},
  projectId,
  projectName,
  repoFullName,
  initialStats,
  initialPresets = [],
  initialColumnAgents = {},
  initialScoutAgents = null,
  initialAgentUsage = {},
  initialTokenWindow,
  initialSentinels = {},
  unlockAllSentinels = false,
  tourSeen = false,
  initialPmUnread = 0,
  initialPmReadAt = null,
  initialOverrides = {},
  account,
  noCi,
  noSandboxKey,
  hasE2bKey,
  autoMerge,
}: {
  initialCards: BoardCard[];
  /** Demo detail for the mock board: elapsed times, CI counts, commits. */
  initialExtras?: ExtrasMap;
  /** The project's id, for asking whether it qualifies to unlock every Sentinel. */
  projectId?: string;
  projectName: string;
  repoFullName: string;
  /** No longer shown; callers may still pass it. */
  baseBranch?: string;
  initialStats: AmbientStats;
  initialPresets?: AgentPreset[];
  initialColumnAgents?: ColumnAgents;
  /** Which agent each column's scouts run on; null for a member, who cannot set them. */
  initialScoutAgents?: ScoutAgents | null;
  /** What each saved agent has used, in tokens, as of this render. */
  initialAgentUsage?: AgentUsage;
  initialTokenWindow?: TokenWindowView;
  /** Each sentinel's last report on this project. */
  initialSentinels?: SentinelStates;
  unlockAllSentinels?: boolean;
  /** This person took this board's tour on some device: do not offer it again. */
  tourSeen?: boolean;
  /** PM messages this person has not read, and when they last read the chat. */
  initialPmUnread?: number;
  initialPmReadAt?: string | null;
  /** Each column agent's own limits. */
  initialOverrides?: ColumnOverrides;
  account?: Account;
  /** The repository runs no CI, as of this render. */
  noCi?: boolean;
  /** Neither the board's owner nor the server has an E2B key, so no agent can run. */
  noSandboxKey?: boolean;
  /** The person has an E2B key of their own (or the board's shared one). */
  hasE2bKey?: boolean;
  /** Whether Formic merges an approved ticket itself. */
  autoMerge?: boolean;
}) {
  const agentState = useAgents(initialPresets, initialColumnAgents, initialAgentUsage, initialTokenWindow, initialOverrides);
  // Views that follow the event stream themselves, such as an open ticket.
  const listeners = useRef(new Set<(event: FormicEvent, seq: number) => void>());
  const subscribe = useCallback<SubscribeToEvents>((listener) => {
    listeners.current.add(listener);
    return () => listeners.current.delete(listener);
  }, []);
  const [rerouteToast, setRerouteToast] = useState<RerouteNotice | null>(null);
  const rerouteTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { cards: boardCards, extras, stats, prdStreams, connection, transition, createEpic, createTicket, refetch } =
    useBoard(initialCards, initialStats, (event, seq) => {
      if (event.type === "agent.limited") agentState.markLimited(event.presetId, event.until, event.note);
      if (event.type === "card.rerouted") {
        if (rerouteTimer.current) clearTimeout(rerouteTimer.current);
        setRerouteToast({ key: seq, to: event.to, reason: event.reason });
        rerouteTimer.current = setTimeout(() => setRerouteToast(null), 3200);
      }
      for (const listener of listeners.current) listener(event, seq);
    });
  // Tickets archived from this board. The server leaves them out of the next
  // fetch; this hides them in the meantime.
  const [archivedIds, setArchivedIds] = useState<Set<string>>(new Set());
  // Cards restored from the Archived view, until the server's board has them.
  const [restored, setRestored] = useState<BoardCard[]>([]);
  const cards = useMemo(() => {
    const live = boardCards.filter((c) => !c.archived && !archivedIds.has(c.id));
    const have = new Set(live.map((c) => c.id));
    return [...live, ...restored.filter((c) => !have.has(c.id))];
  }, [boardCards, archivedIds, restored]);
  // The archive, fetched once the first time a filter asks for it.
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveWanted, setArchiveWanted] = useState(false);
  const [archive, setArchive] = useState<BoardCard[]>([]);
  const fetchedArchive = useRef(false);
  useEffect(() => {
    if (!archiveWanted || fetchedArchive.current) return;
    fetchedArchive.current = true;
    fetch("/api/tickets/archived")
      .then((res) => (res.ok ? res.json() : { tickets: [] }))
      .then((body: { tickets: BoardCard[] }) => setArchive(body.tickets))
      .catch(() => {
        fetchedArchive.current = false;
      });
  }, [archiveWanted]);
  const restore = async (card: BoardCard) => {
    setArchivedIds((prev) => {
      const next = new Set(prev);
      next.delete(card.id);
      return next;
    });
    setArchive((prev) => prev.filter((c) => c.id !== card.id));
    setRestored((prev) => [...prev.filter((c) => c.id !== card.id), card]);
    // The restore is done on the server. Once the board has the card the stand-in goes, so a
    // later archive of it cannot bring it back; a failed look keeps it until the board's catch-up.
    try {
      await refetch();
      setRestored((prev) => prev.filter((c) => c.id !== card.id));
    } catch {}
  };
  // Cards archived this session stay in the list, marked archived.
  const boardShown = useMemo(() => {
    if (!archiveWanted) return cards;
    const sessionArchived = boardCards
      .filter((c) => archivedIds.has(c.id))
      .map((c) => ({ ...c, archived: true }));
    const have = new Set(sessionArchived.map((c) => c.id));
    return [...cards, ...sessionArchived, ...archive.filter((c) => !have.has(c.id))];
  }, [archiveWanted, cards, boardCards, archivedIds, archive]);
  const runner = useRunnerSetup(subscribe);
  const [dialog, setDialog] = useState<{ column: CaptureColumn } | null>(null);
  const [openEpicId, setOpenEpicId] = useState<string | null>(null);
  // The open Epic's state on the board: when it changes, the drawer looks again.
  const openEpic = cards.find((c) => c.id === openEpicId);
  const listedAs = openEpic ? `${openEpic.status}|${openEpic.blockedReason ?? ""}|${openEpic.workingSince ?? ""}` : undefined;
  const [openTicketId, setOpenTicketId] = useState<string | null>(null);
  // A ticket chosen from a KPI chart's list (the Timeline has already closed).
  useEffect(() => {
    const onOpen = (e: Event) => setOpenTicketId((e as CustomEvent<KpiOpenTicketDetail>).detail.ticketId);
    window.addEventListener(KPI_OPEN_TICKET_EVENT, onOpen);
    return () => window.removeEventListener(KPI_OPEN_TICKET_EVENT, onOpen);
  }, []);
  /** The agent editor: which column it was opened from, and what it edits. */
  const [editing, setEditing] = useState<{
    column: ColumnId | "assistant";
    preset: AgentPreset | null;
  } | null>(null);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantUsed, setAssistantUsed] = useState(false);
  const assistant = useAssistant(assistantUsed, subscribe);
  const [pmUnread, setPmUnread] = useState(initialPmUnread);
  // When the chat was last read, and what it was when it opened: the "New"
  // rule stays put while the chat is open, though opening reads it.
  const lastRead = useRef<string | null>(initialPmReadAt);
  const [pmReadAtOpen, setPmReadAtOpen] = useState<string | null>(initialPmReadAt);
  const assistantOpenRef = useRef(false);
  const markPmRead = useCallback(() => {
    setPmUnread(0);
    void fetch("/api/assistant/read", { method: "POST" })
      .then((res) => (res.ok ? (res.json() as Promise<{ readAt?: string }>) : null))
      .then((data) => {
        if (data?.readAt) lastRead.current = data.readAt;
      })
      .catch(() => undefined);
  }, []);
  const openAssistant = (open: boolean) => {
    if (open) {
      setAssistantUsed(true);
      if (!assistantOpenRef.current) {
        setPmReadAtOpen(lastRead.current);
        markPmRead();
      }
    }
    assistantOpenRef.current = open;
    setAssistantOpen(open);
  };
  // A PM message: unread while the chat is closed, read as it lands while open.
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type !== "assistant.message") return;
        if (assistantOpenRef.current) markPmRead();
        else setPmUnread((n) => n + 1);
      }),
    [subscribe, markPmRead],
  );

  const stopAll = async () => {
    await fetch("/api/runs/stop", { method: "POST" });
  };

  // Live detail from the event stream wins over the seeded demo detail.
  const merged: ExtrasMap = { ...initialExtras };
  for (const [id, live] of Object.entries(extras)) {
    merged[id] = { ...merged[id], ...live };
  }

  // Repo-less boards have no repository name, so the board's own id tells them apart.
  const boardId = projectId ?? repoFullName;
  const repoName = repoFullName.split("/")[1] ?? repoFullName;

  // The secrets the CLI agents on columns sign in with: the other half of setup. Agents
  // sharing a secret share a row.
  const keyless: KeylessAgent[] = [];
  // The PM runs in Actions too, on its own secret when it is a CLI agent.
  const running = [...Object.values(agentState.columns), assistant.presetId].filter(
    (id): id is string => !!id,
  );
  for (const presetId of running) {
    const preset = agentState.presets.find((p) => p.id === presetId);
    const info = preset && provider(preset.provider);
    if (!preset || info?.kind !== "cli") continue;
    const secretName = secretNameFor({ presetId: preset.id, info, secretName: preset.secretName });
    const same = keyless.find((k) => k.secretName === secretName);
    if (same) {
      if (!same.names.includes(preset.name)) same.names.push(preset.name);
      continue;
    }
    keyless.push({ names: [preset.name], keyName: info.keyName, secretName });
  }

  const assistantControls: AssistantControls = {
      boardId,
      ...assistant,
      hasE2bKey,
      questions: cards.filter((c) => isQuestion(c.blockedReason)).length,
      waiting: cards
        .filter((c) => isQuestion(c.blockedReason))
        .map((c) => ({ id: c.id, key: c.key, title: c.title, question: firstQuestion(c.blockedReason!) })),
      onOpenQuestion: (id) => {
        const card = cards.find((c) => c.id === id);
        if (card?.kind === "epic") setOpenEpicId(id);
        else setOpenTicketId(id);
      },
      unread: pmUnread,
      readAt: pmReadAtOpen,
      open: assistantOpen,
      setOpen: openAssistant,
      presets: agentState.presets,
      // The PM's first agent sets the repository up, as a column's does:
      // ask again so the setup pull request shows straight away.
      setAgent: async (presetId) => {
        await assistant.setAgent(presetId);
        if (presetId) void runner.check();
      },
      onEdit: (preset) => {
        setEditing({ column: "assistant", preset });
        void agentState.refreshUsage();
      },
  };

  return (
    <ColonyProvider storageKey={`formic:colony:${repoFullName}`} cards={cards} extras={merged} unlockAll={unlockAllSentinels}>
    <SentinelsProvider initial={initialSentinels} level={scoreOf(cards).level} unlockAll={unlockAllSentinels} cards={cards}>
    <PlaytestProvider repoName={repoName} projectId={projectId ?? ""}>
    <ScoutAgentsProvider initial={initialScoutAgents}>
    <div data-board-root className="flex h-dvh flex-col overflow-hidden">
      <Board
        cards={boardShown}
        setupCard={
          <SetupCard
            setup={runner.setup}
            repoName={repoName}
            repoFullName={repoFullName}
            onRetry={() => void runner.check()}
            onApprove={() => void runner.approve()}
          />
        }
        onArchivedWanted={setArchiveWanted}
        extras={merged}
        projectName={projectName}
        repoFullName={repoFullName}
        onOpenCard={(card) =>
          card.kind === "epic" ? setOpenEpicId(card.id) : setOpenTicketId(card.id)
        }
        onShowcase={(epic) => setOpenEpicId(epic.id)}
        onNewItem={(column) => setDialog({ column })}
        onTransition={transition}
        onArchived={(id) => {
          setArchivedIds((prev) => new Set(prev).add(id));
          setRestored((prev) => prev.filter((c) => c.id !== id));
        }}
        account={account}
        noCi={noCi}
        noSandboxKey={noSandboxKey}
        autoMerge={autoMerge}
        assistant={assistantControls}
        agents={{
          presets: agentState.presets,
          columns: agentState.columns,
          onAssign: async (column, presetId) => {
            await agentState.assign(column, presetId);
            // The board's first agent opens the setup pull request: show it now, not on the next load.
            if (presetId) void runner.check();
          },
          onEdit: (column, preset) => {
            setEditing({ column, preset });
            // Opening an agent asks what it has used since this page loaded.
            if (preset) void agentState.refreshUsage();
          },
        }}
      />

      {editing && (
        <AgentEditor
          repoFullName={repoFullName}
          column={editing.column}
          preset={editing.preset}
          usage={editing.preset ? agentState.usage[editing.preset.id] : undefined}
          window={agentState.window}
          onResetWindow={agentState.resetWindow}
          override={editing.column === "assistant" ? null : (agentState.overrides[editing.column] ?? null)}
          onSaveOverride={(override) => agentState.setOverride(editing.column as ColumnId, override)}
          onClose={() => setEditing(null)}
          onSave={async (input, saveOptions) => {
            const { column } = editing;
            const preset = await agentState.save(input, {
              id: editing.preset?.id,
              column: column === "assistant" ? undefined : column,
              claimColumn: saveOptions?.claimColumn,
            });
            if (column === "assistant" && !editing.preset) await assistant.setAgent(preset.id);
            if (!editing.preset) void runner.check();
          }}
          onDelete={agentState.remove}
        />
      )}

      <NewItemDialog
        open={dialog !== null}
        column={dialog?.column ?? "backlog"}
        boardId={boardId}
        onClose={() => setDialog(null)}
        onSubmit={(rawRequest, requestId) =>
          dialog?.column === "todo"
            ? createTicket(rawRequest, requestId)
            : createEpic(rawRequest, requestId)
        }
      />

      <EpicDrawer
        epicId={openEpicId}
        onClose={() => setOpenEpicId(null)}
        onOpenTicket={(ticketId) => {
          setOpenEpicId(null);
          setOpenTicketId(ticketId);
        }}
        streamingPrd={openEpicId ? prdStreams[openEpicId] : undefined}
        listedAs={listedAs}
        onChanged={() => void refetch().catch(() => {})}
      />

      <TicketDrawer
        ticketId={openTicketId}
        cards={cards}
        onClose={() => setOpenTicketId(null)}
        onOpenEpic={(epicId) => {
          setOpenTicketId(null);
          setOpenEpicId(epicId);
        }}
        onOpenTicket={setOpenTicketId}
        onOpenChat={() => {
          setOpenTicketId(null);
          openAssistant(true);
        }}
        kpisUnlocked={unlockAllSentinels || featureUnlocked("kpis", scoreOf(cards).level)}
        subscribe={subscribe}
        onChanged={() => void refetch().catch(() => {})}
      />

      <SetupDialog
        setup={runner.setup}
        repoName={repoName}
        repoFullName={repoFullName}
        keyless={keyless}
        onRetry={() => void runner.check()}
        onApprove={runner.approve}
      />

      <ColonyAmbient stats={stats} connection={connection} onStopAll={() => void stopAll()} />
      <BoardTour projectId={projectId} tourSeen={tourSeen} />
      <LazyColonyTimeline repoName={repoName} />
      <LazySentinelsPage repoName={repoName} onOpenEpic={setOpenEpicId} />
      {projectId && <UnlockAllDialog projectId={projectId} unlockAll={unlockAllSentinels} />}
      <ColonyPopover projectId={projectId} onOpenArchive={() => setArchiveOpen(true)} />
      {archiveOpen && <ArchiveView onClose={() => setArchiveOpen(false)} onRestored={restore} />}
      <LazyColonyToast />
      <LazyRerouteToast toast={rerouteToast} />
      <LazyEpicWinDialog onOpenEpic={(epic) => setOpenEpicId(epic.id)} />
      <LazySpikeFindingsDialog onOpenEpic={setOpenEpicId} />

      {connection === "reconnecting" && (
        <div
          role="status"
          className="bg-rust/12 text-ink fixed bottom-[calc(4rem+env(safe-area-inset-bottom))] left-4 z-50 rounded-md px-2 py-1 text-[11px]"
        >
          Reconnecting to the agent stream…
        </div>
      )}
    </div>
    </ScoutAgentsProvider>
    </PlaytestProvider>
    </SentinelsProvider>
    </ColonyProvider>
  );
}

/** The ambient bar, with the colony's bug count and its nest. */
function ColonyAmbient(props: {
  stats: AmbientStats;
  connection: ComponentProps<typeof AmbientDrawer>["connection"];
  onStopAll: () => void;
}) {
  const colony = useColony();
  return (
    <AmbientDrawer
      {...props}
      bugsSquashed={colony?.score.squashed}
      nest={<NestButton />}
    />
  );
}

/**
 * The board's automatic tour offer. The server remembers it per person and
 * board, so a new device with empty localStorage does not replay it; the
 * local record is the fast path and is brought into line. Replays from the
 * account menu start the tour directly and are not gated by this.
 */
function BoardTour({ projectId, tourSeen }: { projectId?: string; tourSeen: boolean }) {
  const active = useActiveTour();
  useEffect(() => {
    if (tourSeen) markSeen("board");
  }, [tourSeen]);
  useEffect(() => {
    if (tourSeen || !projectId || active !== "board") return;
    // Fire and forget: a failure or no network must not interrupt the tour.
    void fetch("/api/projects/tour-seen", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId }),
    }).catch(() => {});
  }, [active, projectId, tourSeen]);
  return tourSeen ? null : <AutoTour id="board" delay={900} />;
}
