import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AgentSelect } from "./agent-select";
import type { AgentPreset } from "@/lib/domain/entities";

function preset(over: Partial<AgentPreset> = {}): AgentPreset {
  return {
    id: "preset-1",
    ownerId: null,
    column: null,
    name: "Agent",
    provider: "anthropic",
    model: "claude-opus-5",
    prompt: "",
    hasKey: true,
    keyHint: null,
    limitedUntil: null,
    limitNote: null,
    ...over,
  };
}

describe("AgentSelect", () => {
  it("only offers a preset scoped to another column in that column's own picker", async () => {
    const scoped = preset({ id: "reviewer-1", name: "QA Reviewer", column: "in_review" });
    const user = userEvent.setup();

    const { unmount } = render(
      <AgentSelect
        slot="todo"
        presets={[scoped]}
        selected={undefined}
        onAssign={vi.fn()}
        onEdit={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Agent for To Do/ }));
    expect(screen.queryByText("QA Reviewer")).not.toBeInTheDocument();
    unmount();

    render(
      <AgentSelect
        slot="in_review"
        presets={[scoped]}
        selected={undefined}
        onAssign={vi.fn()}
        onEdit={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Agent for In Review/ }));
    expect(screen.getByText("QA Reviewer")).toBeInTheDocument();
  });

  it("keeps a PM agent (no column) out of the column pickers, unless it is the one picked", async () => {
    const pm = preset({ id: "bob-1", name: "Bob", column: null });
    const user = userEvent.setup();
    const { rerender } = render(
      <AgentSelect slot="todo" presets={[pm]} selected={undefined} onAssign={vi.fn()} onEdit={vi.fn()} />,
    );
    await user.click(screen.getByRole("button", { name: /Agent for/ }));
    expect(screen.queryByText("Bob")).not.toBeInTheDocument();

    rerender(<AgentSelect slot="todo" presets={[pm]} selected={pm} onAssign={vi.fn()} onEdit={vi.fn()} />);
    expect(screen.getByRole("menuitemradio", { name: /Bob/ })).toBeInTheDocument();
  });

  it("links to Settings to add a key when no agent has one", async () => {
    const user = userEvent.setup();
    render(
      <AgentSelect slot="todo" presets={[preset({ hasKey: false })]} selected={undefined} onAssign={vi.fn()} onEdit={vi.fn()} />,
    );
    await user.click(screen.getByRole("button", { name: /Agent for To Do/ }));
    expect(screen.getByRole("link", { name: /Add a key in Settings/ })).toHaveAttribute("href", "/settings");
  });

  it("shows the picked agent and no Settings link when a key exists", async () => {
    const user = userEvent.setup();
    const bob = preset({ id: "bob-1", name: "Bob", column: "todo" });
    const onAssign = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <AgentSelect slot="todo" presets={[bob]} selected={undefined} onAssign={onAssign} onEdit={vi.fn()} />,
    );
    await user.click(screen.getByRole("button", { name: /Agent for To Do/ }));
    expect(screen.queryByRole("link", { name: /Settings/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("menuitemradio", { name: /Bob/ }));
    expect(onAssign).toHaveBeenCalledWith("bob-1");
    rerender(<AgentSelect slot="todo" presets={[bob]} selected={bob} onAssign={onAssign} onEdit={vi.fn()} />);
    expect(screen.getByRole("button", { name: /^Bob .*\. Agent for To Do\. Change$/ })).toHaveTextContent("Bob");
  });

  it("the PM's slot lists only PM agents plus the selected one, labelled for the PM", async () => {
    const pm = preset({ id: "pm-1", name: "Planner", column: null });
    const col = preset({ id: "c-1", name: "Builder", column: "in_progress" });
    const user = userEvent.setup();
    render(
      <AgentSelect slot="assistant" presets={[pm, col]} selected={pm} onAssign={vi.fn()} onEdit={vi.fn()} />,
    );
    const trigger = screen.getByRole("button", { name: /^Planner .*\. The PM's agent\. Change$/ });
    expect(trigger.closest("[data-tour]")).toBeNull();
    await user.click(trigger);
    expect(screen.getByRole("menu", { name: "Agents for the PM" })).toBeInTheDocument();
    expect(screen.getByRole("menuitemradio", { name: /Planner/ })).toBeInTheDocument();
    expect(screen.queryByText("Builder")).not.toBeInTheDocument();
  });

  it("the PM's slot reads PM Agent when none is chosen", () => {
    render(<AgentSelect slot="assistant" presets={[]} selected={undefined} onAssign={vi.fn()} onEdit={vi.fn()} />);
    expect(screen.getByText("PM Agent")).toBeInTheDocument();
  });

  describe("out of usage", () => {
    const limited = () =>
      preset({
        name: "Claude (work)",
        limitedUntil: new Date(Date.now() + 2 * 3_600_000 + 5 * 60_000).toISOString(),
        limitNote: "Hit its usage limit.",
      });

    it("shows the warning and countdown, and still opens the menu to switch agents", async () => {
      const mine = { ...limited(), column: "todo" as const };
      const other = preset({ id: "p2", name: "Other", column: "todo" });
      const onAssign = vi.fn().mockResolvedValue(undefined);
      const user = userEvent.setup();
      render(
        <AgentSelect slot="todo" presets={[mine, other]} selected={mine} onAssign={onAssign} onEdit={vi.fn()} />,
      );
      const trigger = screen.getByRole("button", { name: /^Claude \(work\) is out of usage · back at .*\. Agent for To Do\. Change$/ });
      expect(trigger).toHaveAttribute("title", "Hit its usage limit.");
      expect(screen.getByRole("status")).toHaveTextContent("Claude (work) is out of usage · back at");
      expect(screen.getByLabelText(/^Available in 2:0[45]:\d\d$/)).toBeInTheDocument();
      await user.click(trigger);
      await user.click(screen.getByRole("menuitemradio", { name: /Other/ }));
      expect(onAssign).toHaveBeenCalledWith("p2");
    });
  });
});

describe("AgentSelect allowance line", () => {
  const show = (over: Partial<AgentPreset>) =>
    render(
      <AgentSelect slot="todo" presets={[]} selected={preset({ name: "Coder", ...over })} onAssign={vi.fn()} onEdit={vi.fn()} />,
    );

  it("draws nothing without an allowance or without usage", () => {
    show({ tokenAllowance: null, allowanceUsed: 5 });
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("draws a clay line at the share used, naming the agent and its allowance", () => {
    show({ tokenAllowance: 1_000_000, allowanceUsed: 400_000 });
    const bar = screen.getByRole("progressbar", { name: "Coder has used 40% of its 1.00M-token allowance" });
    expect(bar).toHaveAttribute("aria-valuenow", "40");
    expect(bar).toHaveStyle({ width: "40%" });
    expect(bar).toHaveClass("bg-clay");
    expect(screen.getByRole("button", { name: /Change/ })).toHaveAttribute("title", bar.getAttribute("aria-label"));
  });

  it("turns rust from 80% and full crimson at or past the allowance", () => {
    const { unmount } = show({ tokenAllowance: 1000, allowanceUsed: 850 });
    expect(screen.getByRole("progressbar")).toHaveClass("bg-rust");
    unmount();
    show({ tokenAllowance: 1000, allowanceUsed: 5000 });
    const bar = screen.getByRole("progressbar");
    expect(bar).toHaveClass("bg-crimson");
    expect(bar).toHaveAttribute("aria-valuenow", "100");
    expect(bar).toHaveStyle({ width: "100%" });
  });
});

describe("AgentSelect trigger in the tablet band", () => {
  it("hides the name first when narrow, then truncates the model tag", () => {
    render(
      <AgentSelect slot="todo" presets={[]} selected={preset({ name: "Coder" })} onAssign={vi.fn()} onEdit={vi.fn()} />,
    );
    const trigger = screen.getByRole("button", { name: /Change/ });
    expect(trigger).toHaveClass("@container/agent", "h-11", "xl:h-8");
    expect(screen.getByText("Coder")).toHaveClass("md:max-xl:@max-[200px]/agent:hidden");
    const model = trigger.querySelector("span.font-mono") as HTMLElement;
    expect(model).toHaveClass("min-w-0", "truncate");
    expect(model).not.toHaveClass("shrink-0");
  });
});

describe("AgentSelect's scout ant", () => {
  const opus = preset({ id: "opus", name: "Opus reviewer", column: "in_review" });
  const gpt = preset({ id: "gpt", name: "GPT reviewer", column: "in_review", provider: "openai", model: "gpt-5" });

  function serve(autoScout: boolean) {
    const sent: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (url === "/api/colony") return Response.json({ autoScout });
      const body = JSON.parse(String(init?.body));
      sent.push({ url, body });
      return Response.json({ scouts: body.presetId ? { in_review: body.presetId } : {} });
    });
    return sent;
  }

  async function open(initial: Record<string, string> | null) {
    const { ScoutAgentsProvider } = await import("./scout-agents");
    render(
      <ScoutAgentsProvider initial={initial}>
        <AgentSelect slot="in_review" presets={[opus, gpt]} selected={opus} onAssign={vi.fn()} onEdit={vi.fn()} />
      </ScoutAgentsProvider>,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: /Agent for In Review/ }));
  }

  // The colony's settings are shared across a page: each test fetches its own.
  beforeEach(async () => {
    (await import("@/components/colony/colony-settings")).resetColonySettings();
  });

  it("turns gold while auto-scouting is on", async () => {
    serve(true);
    await open({ in_review: "gpt" });
    await vi.waitFor(
      () => expect(screen.getByRole("button", { name: "Scouts run on GPT reviewer" }).querySelector("svg[data-gold]")).not.toBeNull(),
      { timeout: 5000 },
    );
  });

  it("sits on the column's own agent until another is marked, and moves when one is", async () => {
    const sent = serve(false);
    await open({});
    expect(screen.getByRole("button", { name: "Scouts run on Opus reviewer" })).toHaveAttribute("aria-pressed", "true");

    await userEvent.setup().click(screen.getByRole("button", { name: "Send scouts with GPT reviewer" }));
    expect(sent).toEqual([{ url: "/api/agents/scouts/in_review", body: { presetId: "gpt" } }]);
    expect(await screen.findByRole("button", { name: "Scouts run on GPT reviewer" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "Send scouts with Opus reviewer" })).toHaveAttribute("aria-pressed", "false");
  });

  it("shows no ant to someone who cannot set scouts", async () => {
    serve(false);
    await open(null);
    expect(screen.queryByRole("button", { name: /Scouts run on|Send scouts with/ })).toBeNull();
  });
});
