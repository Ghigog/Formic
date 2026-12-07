import { describe, expect, it } from "vitest";
import { checkDecomposition, gherkin, toDraftTicket, type TicketSpec } from "./decomposition";
import {
  ALREADY_DONE_RULE,
  DESIGN_RULE,
  PRODUCT_BRIEF,
  REVIEWER_BLOCKED_RULE,
  REVIEWER_BRIEF,
  SHARED_CODE_RULE,
  ENGINEERING_PRACTICES,
  FOLLOW_UP_RULE,
  RUBRIC_FIX_RULE,
  ARCHITECT_AUDIT_RULE,
  REVIEWER_AUDIT_RULE,
  REVIEWER_PROOF_RULE,
  REVIEWER_FOLLOW_UP_RULE,
  SPIKE_RULE,
  VERIFY_RULE,
  withCodingRules,
  withPlanningConventions,
  withProductConventions,
} from "./prompts";
import { taskBrief } from "./coder";
import { withEpicNotes } from "./epic-notes";

/** The ticket template and the practices every agent works to. */

const spec: TicketSpec = {
  key: "T-1",
  title: "Export the board",
  userStory: { as: "board owner", want: "export my board as CSV", soThat: "I can report on it." },
  requirements: ["An endpoint that streams CSV", "A test per column"],
  acceptanceCriteria: [
    { given: "Given a board with two cards", when: "I export it", then: "Then the CSV has two rows." },
  ],
  fileScope: ["src/app/api/export/"],
  storyPoints: 3,
  dependsOn: [],
  type: "task",
};

describe("the ticket template", () => {
  it("tells the Architect to put pure file moves in their own moveOnly ticket", () => {
    const prompt = withPlanningConventions("Custom architect.");
    expect(prompt).toContain("Put pure file moves and renames in one small ticket of their own, marked moveOnly");
    expect(prompt).toContain("those depend on it");
  });

  it("renders the user story and the requirements as the ticket's description", () => {
    const t = toDraftTicket(spec);
    expect(t.description).toBe(
      [
        "**User story:** As a board owner, I'd like to export my board as CSV, so that I can report on it.",
        "",
        "### Requirements",
        "- An endpoint that streams CSV",
        "- A test per column",
      ].join("\n"),
    );
    expect(t.fileScope).toEqual(["src/app/api/export"]);
  });

  it("renders the story alone when there are no requirements", () => {
    expect(toDraftTicket({ ...spec, requirements: [] }).description).toBe(
      "**User story:** As a board owner, I'd like to export my board as CSV, so that I can report on it.",
    );
  });

  it("stores acceptance criteria as one Gherkin line each, without doubled keywords", () => {
    expect(toDraftTicket(spec).acceptanceCriteria).toEqual([
      "Given a board with two cards, when I export it, then the CSV has two rows.",
    ]);
    expect(gherkin({ given: "x", when: "y", then: "z" })).toBe("Given x, when y, then z.");
  });

  it("carries the story points onto the ticket, and refuses points off the scale", () => {
    expect(toDraftTicket(spec).storyPoints).toBe(3);
    const checked = checkDecomposition({
      tickets: [{ ...spec, storyPoints: 4 }, { ...spec, key: "T-2", dependsOn: ["T-1"] }],
    });
    expect(checked.ok).toBe(false);
    expect(!checked.ok && checked.correction).toContain("storyPoints");
  });

  it("sends a ticket without the template back to the Architect", () => {
    const { userStory: _, ...noStory } = spec;
    const checked = checkDecomposition({ tickets: [noStory, { ...spec, key: "T-2", dependsOn: ["T-1"] }] });
    expect(checked.ok).toBe(false);
    expect(!checked.ok && checked.correction).toContain("userStory");
  });
});

describe("the engineering practices", () => {
  it("reach the coding agents and the Architect, whatever their prompt", () => {
    for (const prompt of [withCodingRules("Custom coder.", "coder"), withPlanningConventions("Custom architect.")]) {
      expect(prompt).toContain(ENGINEERING_PRACTICES);
      expect(prompt).toContain("TDD");
    }
    expect(withPlanningConventions("x")).toContain("Gherkin");
  });

  it("are defaults with judgment, and the repository's conventions win", () => {
    expect(ENGINEERING_PRACTICES).toContain("Defaults, not dogma");
    expect(ENGINEERING_PRACTICES).toContain("win where they differ");
  });

  it("give the Product Agent the user story form", () => {
    expect(withProductConventions("x")).toContain("As a <role>, I'd like to <capability>, so that <benefit>.");
  });
});

describe("verifying", () => {
  it("runs each check once, whatever the coding agent's prompt", () => {
    expect(withCodingRules("Custom coder.", "coder")).toContain(VERIFY_RULE);
    expect(VERIFY_RULE).toContain("Run each check once");
  });

  it("stops at the report when the work is already done", () => {
    expect(ALREADY_DONE_RULE).toContain("Then stop.");
    expect(ALREADY_DONE_RULE).toContain("mention it in your report and change nothing");
  });
});

describe("a spike ticket", () => {
  it("tells the Coder to change no product code and write findings under docs/spikes", () => {
    const prompt = withCodingRules("Custom coder.", "coder", { spike: true });
    expect(prompt).toContain(SPIKE_RULE);
    expect(SPIKE_RULE).toContain("Change no product code");
    expect(SPIKE_RULE).toContain("docs/spikes/");
  });

  it("leaves the instruction out for an ordinary ticket", () => {
    expect(withCodingRules("Custom coder.", "coder")).not.toContain(SPIKE_RULE);
  });
});

describe("sizing plans to the request", () => {
  it("tells every Product Agent, custom brief or not, to keep a small PRD small", () => {
    const prompt = withProductConventions("A custom brief.");
    expect(prompt).toContain("size the PRD to the request");
    expect(prompt).toContain("Do not restate the request");
  });

  it("tells every Architect Agent to use as few tickets as the change allows", () => {
    expect(withPlanningConventions("A custom brief.")).toContain("a small change is one ticket");
  });

  it("accepts a breakdown into a single ticket", () => {
    expect(checkDecomposition({ tickets: [spec] }).ok).toBe(true);
  });
});

describe("work for a person", () => {
  it("is marked on the ticket when the Architect says so, and only then", () => {
    expect(toDraftTicket({ ...spec, needsHuman: " Run it on production " }).needsHuman).toBe("Run it on production");
    expect(toDraftTicket(spec)).not.toHaveProperty("needsHuman");
    expect(toDraftTicket({ ...spec, needsHuman: "  " })).not.toHaveProperty("needsHuman");
  });

  it("is something every Architect Agent is told to mark, whatever its prompt", () => {
    expect(withPlanningConventions("Custom brief.")).toContain("needsHuman");
    expect(withPlanningConventions("Custom brief.")).toContain("its own ticket without needsHuman");
  });

  it("covers a host or vendor the repository does not name: the person picks it, the planner does not", () => {
    const prompt = withPlanningConventions("Custom brief.");
    expect(prompt).toContain("Never choose a host, cloud, database or paid service that nothing in the repository names");
    expect(prompt).toContain("its own needsHuman ticket that asks it");
  });
});

describe("work bigger than the ticket", () => {
  it("is a follow-up for the Coder, whatever its prompt, not work to grind through", () => {
    const prompt = withCodingRules("Custom coder.", "coder");
    expect(prompt).toContain(FOLLOW_UP_RULE);
    expect(prompt).toContain(RUBRIC_FIX_RULE);
    expect(prompt).toContain("follow_ups");
    expect(prompt).not.toContain(REVIEWER_FOLLOW_UP_RULE);
  });

  it("is not a reason for the Reviewer to send the change back", () => {
    const prompt = withCodingRules("Custom reviewer.", "reviewer");
    expect(prompt).toContain(REVIEWER_FOLLOW_UP_RULE);
    expect(prompt).toContain(RUBRIC_FIX_RULE);
    expect(REVIEWER_FOLLOW_UP_RULE).toContain("Send back only for work that fits the ticket's estimate");
  });

  it("tells the Coder and the Reviewer not to propose a follow-up that is only looking at a real screen", () => {
    for (const role of ["coder", "reviewer"] as const) {
      const prompt = withCodingRules("Custom agent.", role);
      expect(prompt).toContain("Never propose a follow-up whose work is only to eyeball the change on a real screen or device");
      expect(prompt).toContain("whether labelled needed or nice to have");
    }
  });

  it("never sits in a ticket's acceptance criteria as a wait on other tickets", () => {
    const prompt = withPlanningConventions("Custom architect.");
    expect(prompt).toContain("never one that holds only once other tickets are done");
    expect(prompt).toContain("tech_debt");
  });

  it("is held to the ticket's estimate, which the brief carries", () => {
    const task = {
      ticketId: "t1",
      key: "T-1",
      title: "Raise coverage thresholds",
      description: "Set them to measured.",
      acceptanceCriteria: ["Each threshold is within 3 points of measured"],
      fileScope: ["vitest.config.ts"],
    };
    expect(taskBrief({ ...task, storyPoints: 2 })).toContain("Estimate: 2 story points.");
    expect(taskBrief({ ...task, storyPoints: null })).not.toContain("Estimate:");
  });
});

describe("a run asked for from the ticket's chat", () => {
  const task = {
    ticketId: "t1",
    key: "T-1",
    title: "Export",
    description: "A CSV download.",
    acceptanceCriteria: ["It downloads"],
    fileScope: ["src/app"],
  };

  it("leads with what the person asked, and keeps the ticket as background", () => {
    const brief = taskBrief({ ...task, instruction: "Only rename the button." });
    expect(brief.indexOf("Only rename the button.")).toBeLessThan(brief.indexOf("Ticket T-1"));
    expect(brief).toContain("Do not start the ticket over");
  });

  it("is the ticket alone when nobody asked for anything", () => {
    expect(taskBrief(task).startsWith("Ticket T-1: Export")).toBe(true);
  });
});

describe("the Product Agent writing a PRD again", () => {
  it("reads what the person said about it since", () => {
    expect(withEpicNotes("Export as CSV.", [])).toBe("Export as CSV.");
    const rewritten = withEpicNotes("Export as CSV.", ["Also JSON."]);
    expect(rewritten).toContain("Export as CSV.");
    expect(rewritten).toContain("- Also JSON.");
  });
});

describe("an audit's check on a ticket", () => {
  it("is run by the Reviewer, not taken from the Coder's summary", () => {
    expect(withCodingRules("Custom reviewer.", "reviewer")).toContain(REVIEWER_AUDIT_RULE);
    expect(REVIEWER_AUDIT_RULE).toContain("run that check yourself");
    expect(REVIEWER_AUDIT_RULE).toContain("summary is not evidence");
  });

  it("is not in the Coder's prompt", () => {
    expect(withCodingRules("Custom coder.", "coder")).not.toContain(REVIEWER_AUDIT_RULE);
  });

  it("is planned as a rule over the whole project, whatever the Architect's own brief", () => {
    expect(withPlanningConventions("Custom architect.")).toContain(ARCHITECT_AUDIT_RULE);
    expect(ARCHITECT_AUDIT_RULE).toContain("examples of where it breaks, not the list of them");
    expect(ARCHITECT_AUDIT_RULE).toContain("carry its Verify line");
  });
});

describe("tests that prove a criterion", () => {
  it("are judged by the Reviewer, whatever its own brief: a test narrower than its criterion does not prove it", () => {
    expect(withCodingRules("Custom reviewer.", "reviewer")).toContain(REVIEWER_PROOF_RULE);
    expect(withCodingRules("Custom coder.", "coder")).not.toContain(REVIEWER_PROOF_RULE);
    expect(REVIEWER_PROOF_RULE).toContain("A test narrower than its criterion");
  });
});

describe("craft", () => {
  const task = {
    ticketId: "t1",
    key: "T-2",
    title: "Ring the bell",
    description: "The bell in the colony popover.",
    acceptanceCriteria: ["A swing rings it"],
    fileScope: ["src/components/colony"],
  };

  it("tells every agent that designs or builds what a person sees to follow the design document", () => {
    for (const prompt of [
      withProductConventions("Custom product."),
      withPlanningConventions("Custom architect."),
      withCodingRules("Custom coder.", "coder"),
      withCodingRules("Custom reviewer.", "reviewer"),
    ]) {
      expect(prompt).toContain(DESIGN_RULE);
    }
  });

  it("lets the Product Agent build on the request, and never drop what the person chose", () => {
    expect(PRODUCT_BRIEF).not.toContain("Do not invent product surface");
    expect(PRODUCT_BRIEF).toContain("you may never replace or drop one");
    expect(withProductConventions("x")).not.toContain("do not list open questions");
  });

  it("has the Reviewer judge the person's intent and the feel, not only the criteria", () => {
    expect(REVIEWER_BRIEF).not.toContain("not to polish");
    expect(REVIEWER_BRIEF).toContain("Intent.");
    expect(REVIEWER_BRIEF).toContain("Feel, for anything a person sees or touches");
  });

  it("has the Reviewer send back a loosened assertion, and match tests to shared code rather than meet it halfway", () => {
    // EPIC-293: a spawned fix edited the interaction test with a comment whose
    // numbers were wrong, and a Reviewer spent four goes on tests that said
    // "2.0k" while the shared formatter says "2k".
    expect(REVIEWER_BRIEF).toContain("An existing assertion removed or loosened");
    expect(REVIEWER_BRIEF).toContain("the shared code is the reference");
    expect(REVIEWER_BRIEF).toContain("Never edit both sides");
  });

  it("has the Reviewer fix red CI in the pull request, whoever caused it, rather than raise a ticket", () => {
    expect(REVIEWER_BLOCKED_RULE).toContain("is yours to fix here, whoever's it is");
    expect(REVIEWER_BLOCKED_RULE).not.toContain("blocked_by_fix");
    expect(withCodingRules("x", "reviewer")).toContain(REVIEWER_BLOCKED_RULE);
  });

  it("has every coding agent check what shared code does before a test asserts it", () => {
    for (const role of ["coder", "reviewer"] as const) expect(withCodingRules("x", role)).toContain(SHARED_CODE_RULE);
  });

  it("quotes the person's own words above the ticket, so they win over it", () => {
    const brief = taskBrief({
      ...task,
      origin: { epic: "Bells", request: "Drag the bell side to side.\nNo misclicks.", summary: "A bell that rings." },
    });
    expect(brief).toContain("> Drag the bell side to side.\n> No misclicks.");
    expect(brief).toContain("the person's words win");
    expect(brief).toContain("The PRD's summary: A bell that rings.");
    expect(brief.indexOf("> Drag the bell")).toBeLessThan(brief.indexOf("Ticket T-2"));
  });

  it("leaves the origin out when the ticket has none", () => {
    expect(taskBrief(task)).not.toContain("own words");
  });
});

describe("the Architect's questions", () => {
  it("come back beside a valid breakdown, capped, and default to none", () => {
    const q = (n: number) => ({ question: `Q${n}?`, why: "w", proposal: "p", because: "b" });
    const asked = checkDecomposition({ tickets: [spec], questions: [q(1), q(2), q(3), q(4)] });
    expect(asked.ok && asked.questions).toEqual([q(1), q(2), q(3)]);
    const none = checkDecomposition({ tickets: [spec] });
    expect(none.ok && none.questions).toEqual([]);
  });
});
