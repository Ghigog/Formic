import type { ScoutCandidate, ScoutVerdict } from "./judge";
import type {
  AgentAttachment,
  AgentContext,
  AgentOutcome,
  ArchitectAgent,
  CodeChange,
  CoderAgent,
  CoderTask,
  DraftTicket,
  ProductAgent,
  ReviewTask,
  ReviewVerdict,
  ReviewerAgent,
  ShowcaseAgent,
  Usage,
} from "./ports";
import type { PlanStep } from "@/lib/domain/entities";
import type { Prd } from "@/lib/domain/entities";
import type { AgentQuestion } from "@/lib/domain/question";
import type { Mockup } from "@/lib/domain/mockup";
import type { Workspace } from "@/lib/sandbox/workspace";

/**
 * Canned agents. They stream, they take a plausible amount of time, and they
 * return data that passes the same validation the real ones do, so the board
 * can be driven end to end with no API key and no network.
 *
 * Set AGENT_PROVIDER=mock. Mocks are never chosen implicitly: a column with
 * no agent on a board a person is using stops and asks for one instead.
 */

const MOCK_USAGE: Usage = {
  model: "mock",
  tokensIn: 0,
  tokensOut: 0,
  costCents: 0,
};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
}

function titleFrom(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, " ");
  const firstClause = cleaned.split(/[.;\n]/)[0] ?? cleaned;
  const words = firstClause.split(" ").slice(0, 8).join(" ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A mock asked for a mockup returns this one; any other instruction gets none. */
const MOCK_MOCKUP: Mockup = {
  fidelity: "lo-fi",
  html: "<!doctype html><html><body><h1>Mockup</h1><section>Desktop view</section><section>Phone view</section></body></html>",
};
const asksForMockup = (text: string | undefined) => /\bmockup\b/i.test(text ?? "");

export class MockProductAgent implements ProductAgent {
  async draftPrd(
    ctx: AgentContext,
    input: { epicId: string; rawRequest: string; attachments: AgentAttachment[] },
  ): Promise<
    AgentOutcome<
      | { kind: "prd"; title: string; prd: Prd; questions?: AgentQuestion[]; mockup?: Mockup }
      | { kind: "reroute"; reason: string; ticket: DraftTicket }
    >
  > {
    const title = titleFrom(input.rawRequest);

    // Deterministic trigger for demos and tests of the reroute path (see
    // applyReroute in pipeline.ts): a real Product Agent occasionally decides
    // a Backlog request needs no PRD at all. Nothing here can make that call,
    // so a raw request that says "reroute" stands in for one that would.
    if (/\breroute\b/i.test(input.rawRequest)) {
      return {
        ok: true,
        value: {
          kind: "reroute",
          reason: "Small enough for one ticket; skipping the PRD.",
          ticket: {
            key: "T-1",
            title,
            description: `Implement "${title}" as described in the raw request.`,
            acceptanceCriteria: ["The behaviour described in the request works end to end"],
            fileScope: ["src"],
            storyPoints: 3,
            dependsOn: [],
            workType: "task",
          },
        },
        usage: MOCK_USAGE,
      };
    }

    const prd: Prd = {
      summary: `Deliver "${title}" end to end, from data model through UI, behind the existing project conventions.`,
      problem: input.rawRequest.trim(),
      scope: [
        "Data model and persistence for the feature",
        "Server endpoints with request validation",
        "UI surface wired to the endpoints",
        "Unit coverage for the non-trivial logic",
      ],
      decidedAgainst: [],
      outOfScope: [
        "Analytics instrumentation",
        "Migration of existing records",
      ],
      technicalContext: [
        "Next.js App Router with server components by default",
        "Prisma against Postgres",
        "Tailwind with the project design tokens",
      ],
      userStories: [
        `As a user, I can use ${title.toLowerCase()} without leaving the board.`,
        "As a user, I see a clear error when the operation fails.",
      ],
      successCriteria: [
        "The feature works end to end against a real database",
        "Failure states are visible rather than silent",
        "No new type or lint errors",
      ],
    };

    // Stream it the way the real agent does, so the drawer's streaming path is
    // exercised by the mock too.
    const text = JSON.stringify(prd, null, 2);
    for (let i = 0; i < text.length; i += 120) {
      await sleep(40, ctx.signal);
      ctx.emit({
        type: "epic.prd",
        epicId: input.epicId,
        delta: text.slice(i, i + 120),
        done: false,
      });
    }
    ctx.emit({ type: "epic.prd", epicId: input.epicId, delta: "", done: true });

    // Like "reroute", a raw request that says "ask me" stands in for a real
    // Product Agent that cannot tell what the person wants and asks.
    const questions = /\bask me\b/i.test(input.rawRequest)
      ? [
          {
            question: "Who should be able to see this?",
            why: "It decides whether the data needs per-person access.",
            proposal: "Everyone on the board.",
            because: "Boards are already shared that way.",
          },
          {
            question: "Does it replace the current screen?",
            why: "Replacing it means a migration.",
            proposal: "Keep the current screen beside it for now.",
            because: "No migration until the new one has proven itself.",
          },
        ]
      : undefined;

    return { ok: true, value: { kind: "prd", title, prd, ...(questions && { questions }), ...(asksForMockup(input.rawRequest) && { mockup: MOCK_MOCKUP }) }, usage: MOCK_USAGE };
  }
}

export class MockArchitectAgent implements ArchitectAgent {
  async decompose(
    ctx: AgentContext,
    input: { epicId: string; title: string; prd: Prd; repoTree: string[]; request?: string; instructions?: string[] },
  ): Promise<AgentOutcome<DraftTicket[]> & { mockup?: Mockup }> {
    const steps = ["Reading PRD", "Mapping file boundaries", "Building DAG"];
    for (const [i, label] of steps.entries()) {
      ctx.emit({
        type: "run.progress",
        runId: ctx.runId,
        ticketId: null,
        role: "architect",
        label,
        fraction: (i + 1) / steps.length,
      });
      await sleep(300, ctx.signal);
    }

    // Disjoint scopes by construction, with a dependency chain that leaves two
    // tickets genuinely concurrent.
    const tickets: DraftTicket[] = [
      {
        key: "T-1",
        title: "Schema and migration",
        description: `Add the tables "${input.title}" needs and generate the migration.`,
        acceptanceCriteria: [
          "Migration applies cleanly against an empty database",
          "Generated client compiles",
        ],
        fileScope: ["prisma"],
        storyPoints: 2,
        dependsOn: [],
        workType: "task",
      },
      {
        key: "T-2",
        title: "Server endpoints",
        description: "Request validation, handlers, and error mapping.",
        acceptanceCriteria: [
          "Every handler validates its body",
          "Failures return a typed error rather than a 500",
        ],
        fileScope: ["src/app/api"],
        storyPoints: 5,
        dependsOn: ["T-1"],
        workType: "task",
      },
      {
        key: "T-3",
        title: "UI surface",
        description: "Components and the page that hosts them.",
        acceptanceCriteria: [
          "Renders at 375px with no horizontal scroll",
          "Uses design tokens, no raw hex",
        ],
        fileScope: ["src/components/feature"],
        storyPoints: 5,
        dependsOn: ["T-1"],
      },
      {
        key: "T-4",
        title: "Unit coverage",
        description: "Tests for the non-trivial logic introduced above.",
        acceptanceCriteria: ["Tests pass", "Edge cases covered"],
        fileScope: ["src/lib/feature"],
        storyPoints: 3,
        dependsOn: ["T-2", "T-3"],
        workType: "task",
      },
    ];

    const asked = [input.request, ...(input.instructions ?? [])].some(asksForMockup);
    return { ok: true, value: tickets, ...(asked && { mockup: MOCK_MOCKUP }), usage: MOCK_USAGE };
  }

  async draftTicket(
    ctx: AgentContext,
    input: { rawRequest: string; repoTree: string[]; attachments: AgentAttachment[] },
  ): Promise<
    AgentOutcome<{ kind: "ticket"; ticket: DraftTicket } | { kind: "reroute"; reason: string }>
  > {
    const title = titleFrom(input.rawRequest);
    ctx.emit({
      type: "run.progress",
      runId: ctx.runId,
      ticketId: null,
      role: "architect",
      label: "Drafting ticket",
      fraction: 1,
    });
    await sleep(300, ctx.signal);

    const ticket: DraftTicket = {
      key: "T-1",
      title,
      description: `Implement "${title}" as described in the raw request.`,
      acceptanceCriteria: [
        "The behaviour described in the request works end to end",
        "Existing tests still pass",
      ],
      fileScope: ["src"],
      storyPoints: 3,
      dependsOn: [],
      workType: "task",
    };

    return { ok: true, value: { kind: "ticket", ticket }, usage: MOCK_USAGE };
  }
}

export class MockShowcaseAgent implements ShowcaseAgent {
  async summarize(
    ctx: AgentContext,
    input: {
      epicId: string;
      title: string;
      prd: Prd | null;
      ticketSummaries: Array<{ key: string; title: string; summary: string }>;
    },
  ): Promise<AgentOutcome<string>> {
    await sleep(400, ctx.signal);
    const body = [
      `${input.title} is live: ${input.prd?.summary ?? "the board does what you asked for"}`,
      "",
      "## See it",
      "",
      "1. Open the board.",
      ...input.ticketSummaries.slice(0, 2).map((t, i) => `${i + 2}. Look for ${t.title.toLowerCase()}.`),
    ].join("\n");

    ctx.emit({ type: "epic.showcase", epicId: input.epicId, markdown: body });
    return { ok: true, value: body, usage: MOCK_USAGE };
  }
}

/** The file a mock run leaves behind, inside the ticket's first scope entry. */
function noteFor(task: CoderTask): { path: string; contents: string } {
  const root = task.fileScope[0] ?? "src";
  return {
    path: `${root}/${task.key.toLowerCase()}.md`,
    contents: [
      `# ${task.key} — ${task.title}`,
      "",
      task.description,
      "",
      "## Acceptance criteria",
      "",
      ...task.acceptanceCriteria.map((c) => `- [x] ${c}`),
      "",
      "_Written by the mock Coder Agent. No model was called._",
      "",
    ].join("\n"),
  };
}

export class MockCoderAgent implements CoderAgent {
  async implement(
    ctx: AgentContext,
    input: { task: CoderTask; workspace: Workspace },
  ): Promise<AgentOutcome<CodeChange>> {
    const { task, workspace } = input;
    const steps = [
      "Reading the ticket",
      "Locating the file scope",
      "Writing the change",
      "Running the checks",
    ];
    const plan = (done: number): PlanStep[] =>
      steps.map((step, i) => ({
        step,
        status: i < done ? "done" : i === done ? "in_progress" : "pending",
        role: "coder",
      }));

    for (const [i, label] of steps.entries()) {
      ctx.emit({ type: "ticket.plan", ticketId: task.ticketId, steps: plan(i) });
      ctx.emit({
        type: "run.thought",
        runId: ctx.runId,
        ticketId: task.ticketId,
        kind: "text",
        text: `${label}. (The mock agent only pretends; add a real agent to this column for real work.)`,
      });
      ctx.emit({
        type: "run.progress",
        runId: ctx.runId,
        ticketId: task.ticketId,
        role: "coder",
        label,
        fraction: (i + 1) / steps.length,
      });
      ctx.emit({
        type: "run.log",
        runId: ctx.runId,
        stream: "stdout",
        line: `[mock coder] ${label.toLowerCase()}`,
      });
      await sleep(350, ctx.signal);
    }

    ctx.emit({ type: "ticket.plan", ticketId: task.ticketId, steps: plan(steps.length) });

    const note = noteFor(task);
    await workspace.writeFile(note.path, note.contents);
    ctx.emit({
      type: "run.diff",
      runId: ctx.runId,
      path: note.path,
      patch: await workspace.diff(note.path).catch(() => ""),
    });

    return {
      ok: true,
      value: {
        summary: `${task.title} (mock run)`,
        detail:
          "Placeholder change written by the mock Coder Agent so the board can be driven end to end with no API key.",
        verifiedWith: null,
      },
      usage: MOCK_USAGE,
    };
  }
}

export class MockReviewerAgent implements ReviewerAgent {
  async compare(
    ctx: AgentContext,
    input: { task: CoderTask; candidates: ScoutCandidate[] },
  ): Promise<AgentOutcome<ScoutVerdict>> {
    await sleep(200, ctx.signal);
    const pick = [...input.candidates].sort((a, b) => a.files.length - b.files.length)[0]!;
    return {
      ok: true,
      value: { pick: pick.label, why: `${pick.label} meets the ticket with the smallest change (mock run).`, lessons: [] },
      usage: MOCK_USAGE,
    };
  }

  async review(ctx: AgentContext, input: ReviewTask): Promise<AgentOutcome<ReviewVerdict>> {
    const red = input.checks[0]?.name;
    ctx.emit({
      type: "run.progress",
      runId: ctx.runId,
      ticketId: input.task.ticketId,
      role: "reviewer",
      label: red ? `Fixing ${red} (review ${input.attempt})` : "Reading the diff against the ticket",
      fraction: input.attempt / input.maxAttempts,
    });
    await sleep(400, ctx.signal);

    if (!red) {
      return {
        ok: true,
        value: {
          summary: "Approved (mock run)",
          detail: "Placeholder approval from the mock Reviewer Agent.",
          verifiedWith: null,
          sendBack: null,
        },
        usage: MOCK_USAGE,
      };
    }

    const note = noteFor(input.task);
    await input.workspace.writeFile(
      note.path,
      `${note.contents}\n_Fix from review ${input.attempt}._\n`,
    );

    return {
      ok: true,
      value: {
        summary: `Fix ${red} (mock run)`,
        detail: "Placeholder fix written by the mock Reviewer Agent.",
        verifiedWith: null,
        sendBack: null,
      },
      usage: MOCK_USAGE,
    };
  }
}
