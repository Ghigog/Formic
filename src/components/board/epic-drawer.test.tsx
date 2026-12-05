import { questionReason } from "@/lib/domain/question";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { EpicDrawer } from "./epic-drawer";
import { makeCard } from "@/test/cards";
import { resetViewport, setViewportMatches } from "@/test/viewport";
import type { AttachmentSummary, BoardCard, Prd } from "@/lib/domain/entities";

const PRD: Prd = {
  summary: "Deliver board export end to end.",
  problem: "People track work in spreadsheets.",
  scope: ["Stream the CSV"],
  decidedAgainst: [], outOfScope: [],
  technicalContext: [],
  userStories: ["As a board owner, I'd like to export my board."],
  successCriteria: ["The feature works end to end"],
};

const epic: BoardCard = makeCard({
  id: "e-1",
  kind: "epic",
  key: "EPIC-1",
  title: "Board export",
  status: "ready",
  stage: 3,
  size: null,
  childCount: 2,
  doneCount: 0,
});

function detail(
  overrides: Partial<{ epic: BoardCard; children: BoardCard[] }> = {},
) {
  return {
    epic: overrides.epic ?? epic,
    title: epic.title,
    rawRequest: "Let people export their board as a CSV.",
    prd: PRD,
    showcase: null,
    children: overrides.children ?? [],
    canRetry: false,
    canGenerateShowcase: false,
  };
}

vi.mock("./card-chat", () => ({
  CardChat: () => <div data-testid="chat">chat</div>,
}));

afterEach(() => {
  vi.unstubAllGlobals();
  resetViewport();
});

function open(
  body: ReturnType<typeof detail> = detail(),
  attachments: AttachmentSummary[] = [],
) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/attachments"))
        return Response.json({ attachments });
      return Response.json(body);
    }),
  );
  render(<EpicDrawer epicId="e-1" onClose={() => {}} />);
}

describe("EpicDrawer", () => {
  it("looks again when the board sees the Epic stall after it opened", async () => {
    const asking = { ...epic, status: "blocked" as const, stalledIn: "backlog" as const, stage: 2, blockedReason: questionReason("The Product Agent", [{ question: "Who sees this?", why: "Access.", proposal: "", because: "" }]) };
    let body = detail();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      return url.includes("/api/attachments") ? Response.json({ attachments: [] }) : Response.json(body);
    }));
    const { rerender } = render(<EpicDrawer epicId="e-1" onClose={() => {}} listedAs="specified" />);
    await screen.findByRole("dialog", { name: "Epic detail" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    body = detail({ epic: asking });
    rerender(<EpicDrawer epicId="e-1" onClose={() => {}} listedAs="blocked" />);
    expect(await screen.findByRole("alert")).toHaveAttribute("data-severity", "question");
  });

  it("looks again when the board's view of the Epic changes", async () => {
    const fetchEpic = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/attachments")) return Response.json({ attachments: [] });
      return Response.json(detail());
    });
    vi.stubGlobal("fetch", fetchEpic);
    const loads = () => fetchEpic.mock.calls.filter(([u]) => String(u) === "/api/epics/e-1").length;
    const { rerender } = render(<EpicDrawer epicId="e-1" onClose={() => {}} listedAs="waiting|" />);
    await waitFor(() => expect(loads()).toBe(1));
    rerender(<EpicDrawer epicId="e-1" onClose={() => {}} listedAs="blocked|Question" />);
    await waitFor(() => expect(loads()).toBe(2));
  });

  describe("stopping its agent", () => {
    it("offers Stop agent while an agent is on the Epic, and stops it", async () => {
      const onChanged = vi.fn();
      const stops = vi.fn(async () => Response.json({ stopped: true }));
      let writing = true;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/api/attachments")) return Response.json({ attachments: [] });
          if (url === "/api/epics/e-1/stop" && init?.method === "POST") {
            writing = false;
            return stops();
          }
          return Response.json({ ...detail({ epic: { ...epic, agentRole: writing ? "product" : null } }), prd: null });
        }),
      );
      render(<EpicDrawer epicId="e-1" onClose={() => {}} onChanged={onChanged} />);
      fireEvent.click(await screen.findByRole("button", { name: "Stop agent" }));
      await waitFor(() => expect(stops).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Stop agent" })).not.toBeInTheDocument());
      expect(onChanged).toHaveBeenCalled();
    });

    it("offers no Stop when nothing is working on it", async () => {
      open();
      expect(await screen.findByRole("button", { name: "Archive" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Stop agent" })).not.toBeInTheDocument();
    });
  });

  it("removes the Epic's Queen with a DELETE for its id", async () => {
    const calls: { method?: string; body?: string }[] = [];
    const onChanged = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/attachments")) return Response.json({ attachments: [] });
        if (url === "/api/queens") {
          calls.push({ method: init?.method, body: String(init?.body) });
          return Response.json({ ok: true });
        }
        return Response.json(detail({ epic: { ...epic, queen: true } }));
      }),
    );
    render(<EpicDrawer epicId="e-1" onClose={() => {}} onChanged={onChanged} />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove Queen" }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(calls).toEqual([{ method: "DELETE", body: JSON.stringify({ cardId: "e-1" }) }]);
  });

  describe("archiving", () => {
    function openWith(archive: () => Response | Promise<Response>) {
      const onClose = vi.fn();
      const onChanged = vi.fn();
      const archives = vi.fn(archive);
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/api/attachments"))
            return Response.json({ attachments: [] });
          if (url === "/api/epics/e-1/archive" && init?.method === "PATCH")
            return archives();
          return Response.json(detail());
        }),
      );
      render(<EpicDrawer epicId="e-1" onClose={onClose} onChanged={onChanged} />);
      return { onClose, onChanged, archives };
    }

    it("offers Archive and no Delete", async () => {
      openWith(() => Response.json({}));
      expect(await screen.findByRole("button", { name: "Archive" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    });

    it("archives the Epic and closes the drawer", async () => {
      const { onClose, onChanged, archives } = openWith(() => Response.json({}));
      fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(archives).toHaveBeenCalledTimes(1);
      expect(onChanged).toHaveBeenCalled();
    });

    it("shows the server's reason and stays open on a 409", async () => {
      const reason = "EPIC-1-T2 is running. Stop it before archiving.";
      const { onClose } = openWith(() => Response.json({ error: reason }, { status: 409 }));
      fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(reason);
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  it("shows the PRD as it was written", async () => {
    open();
    await screen.findByText("Board export");
    expect(
      screen.getByText(/Deliver board export end to end/),
    ).toBeInTheDocument();
  });

  it("stacks the header below sm so the title gets the full width", async () => {
    open();
    const title = await screen.findByText("Board export");
    const row = title.closest("header")!.querySelector(".flex-col")!;
    expect(row).toHaveClass("flex-col", "sm:flex-row");
    const close = screen.getByRole("button", { name: "Close" });
    expect(close.parentElement).toHaveClass("justify-start", "sm:justify-end");
  });

  it("says nothing about a reroute for an Epic that was never moved", async () => {
    open();
    await screen.findByText("Board export");
    expect(screen.queryByText(/Moved from/)).not.toBeInTheDocument();
  });

  it("shows where a rerouted Epic came from and why, so it survives after the toast is gone", async () => {
    const rerouted = makeCard({
      ...epic,
      rerouteFrom: "backlog",
      rerouteReason: "Small enough for one ticket; skipping the PRD.",
    });
    open(detail({ epic: rerouted }));
    await screen.findByText("Board export");
    expect(
      screen.getByText(
        "Moved from Backlog: Small enough for one ticket; skipping the PRD.",
      ),
    ).toBeInTheDocument();
  });

  it("shows an image thumbnail and a downloadable file chip for its attachments", async () => {
    const attachments: AttachmentSummary[] = [
      {
        id: "a-1",
        filename: "mock.png",
        mimeType: "image/png",
        kind: "image",
        size: 2048,
        url: "/api/attachments/a-1",
      },
      {
        id: "a-2",
        filename: "notes.txt",
        mimeType: "text/plain",
        kind: "file",
        size: 512,
        url: "/api/attachments/a-2",
      },
    ];
    open(detail(), attachments);
    await screen.findByText("Board export");

    const thumb = await screen.findByRole("button", {
      name: "Enlarge mock.png",
    });
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Download" })).toHaveAttribute(
      "href",
      "/api/attachments/a-2",
    );

    thumb.click();
    const lightbox = await screen.findByRole("dialog", { name: "mock.png" });
    expect(within(lightbox).getByAltText("mock.png")).toHaveAttribute(
      "src",
      "/api/attachments/a-1",
    );
  });

  it("shows nothing where an Epic has no attachments", async () => {
    open();
    await screen.findByText("Board export");
    expect(screen.queryByText("Attachments")).not.toBeInTheDocument();
  });

  describe("generating a showcase", () => {
    const done = makeCard({
      kind: "epic",
      key: "EPIC-1",
      title: "Board export",
      status: "merged",
      stage: 8,
      size: null,
    });

    function openDone(
      overrides: {
        canGenerateShowcase?: boolean;
        showcase?: string | null;
        epic?: BoardCard;
      } = {},
      post: () => Promise<Response> = async () => Response.json({ ok: true }),
    ) {
      const posts = vi.fn(post);
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/api/attachments"))
            return Response.json({ attachments: [] });
          if (url.endsWith("/showcase") && init?.method === "POST")
            return posts();
          return Response.json({
            ...detail({ epic: overrides.epic ?? done }),
            showcase: overrides.showcase ?? null,
            canGenerateShowcase: overrides.canGenerateShowcase ?? true,
          });
        }),
      );
      render(<EpicDrawer epicId="e-1" onClose={() => {}} />);
      return posts;
    }

    it("offers the button on a done Epic with no showcase, and posts on click", async () => {
      const posts = openDone();
      fireEvent.click(
        await screen.findByRole("button", { name: "Generate showcase" }),
      );
      await waitFor(() => expect(posts).toHaveBeenCalledTimes(1));
    });

    it("hides the button once there is a showcase", async () => {
      openDone({ canGenerateShowcase: false, showcase: "Shipped." });
      await screen.findByText("Shipped.");
      expect(
        screen.queryByRole("button", { name: "Generate showcase" }),
      ).not.toBeInTheDocument();
    });

    it("hides the button on an Epic that is not done", async () => {
      openDone({ canGenerateShowcase: false, epic });
      await screen.findByText("Board export");
      expect(
        screen.queryByRole("button", { name: "Generate showcase" }),
      ).not.toBeInTheDocument();
    });

    it("disables the button while the request is in flight", async () => {
      let finish: (res: Response) => void = () => {};
      openDone(
        {},
        () => new Promise<Response>((resolve) => (finish = resolve)),
      );
      const button = await screen.findByRole("button", {
        name: "Generate showcase",
      });
      fireEvent.click(button);
      await waitFor(() => expect(button).toBeDisabled());
      finish(Response.json({ ok: true }));
      await waitFor(() => expect(button).toBeEnabled());
    });

    it("disables the button while the PM Agent is running", async () => {
      openDone({ epic: { ...done, agentRole: "pm" } });
      expect(
        await screen.findByRole("button", { name: "Generate showcase" }),
      ).toBeDisabled();
    });

    it("shows the error when the request fails", async () => {
      openDone({}, async () =>
        Response.json(
          { error: "EPIC-1 already has a showcase." },
          { status: 409 },
        ),
      );
      fireEvent.click(
        await screen.findByRole("button", { name: "Generate showcase" }),
      );
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "EPIC-1 already has a showcase.",
      );
    });
  });
});

describe("EpicDrawer progress strip", () => {
  it("shows the three planning stages while there are no tickets", async () => {
    open(detail({ epic: { ...epic, stage: 2 } }));
    await screen.findByText("Board export");
    const stepper = screen.getByLabelText("Epic lifecycle");
    expect(within(stepper).getAllByRole("listitem")).toHaveLength(3);
    expect(within(stepper).getByText("PRD Draft: active")).toBeInTheDocument();
    expect(screen.queryByText("Sandbox Mint")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Epic timeline")).not.toBeInTheDocument();
  });

  it("shows the Epic timeline instead once there are tickets", async () => {
    open(
      detail({
        children: [
          makeCard({ id: "t-1", key: "T-1", title: "One", status: "merged" }),
          makeCard({ id: "t-2", key: "T-2", title: "Two", status: "ready" }),
        ],
      }),
    );
    expect(await screen.findByLabelText("Epic timeline")).toBeInTheDocument();
    expect(screen.queryByLabelText("Epic lifecycle")).not.toBeInTheDocument();
    expect(screen.getByText("1 merged · 1 to do")).toBeInTheDocument();
  });
});

describe("EpicDrawer on-screen keyboard", () => {
  it("lifts the drawer above the keyboard and caps its height", async () => {
    const vv = Object.assign(new EventTarget(), { height: 500, offsetTop: 0 });
    vi.stubGlobal("innerHeight", 800);
    vi.stubGlobal("visualViewport", vv);
    open();
    await screen.findByText("Board export");
    const dialog = screen.getByRole("dialog");
    expect(dialog.parentElement).toHaveStyle({ paddingBottom: "300px" });
    expect(dialog).toHaveStyle({ maxHeight: "500px" });
  });

  it("hides the progress strip while the keyboard is open", async () => {
    const vv = Object.assign(new EventTarget(), { height: 800, offsetTop: 0 });
    vi.stubGlobal("innerHeight", 800);
    vi.stubGlobal("visualViewport", vv);
    open();
    await screen.findByText("Board export");
    expect(screen.getByLabelText("Epic lifecycle")).toBeInTheDocument();
    act(() => {
      vv.height = 400;
      vv.dispatchEvent(new Event("resize"));
    });
    expect(screen.queryByLabelText("Epic lifecycle")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Epic timeline")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  describe("the Chat tab", () => {
    it("is offered below lg, and shows only the chat", async () => {
      open();
      await screen.findByText("Board export");
      expect(screen.getByRole("button", { name: "PRD" })).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Tickets/ }),
      ).toBeInTheDocument();
      expect(screen.queryByTestId("chat")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Chat" }));
      expect(screen.getByTestId("chat")).toBeInTheDocument();
    });

    it("keeps the chat off the Tickets tab", async () => {
      open();
      await screen.findByText("Board export");
      fireEvent.click(screen.getByRole("button", { name: /Tickets/ }));
      expect(screen.queryByTestId("chat")).not.toBeInTheDocument();
    });

    it("is a tab on a wide screen too, with no chat beside the tickets", async () => {
      setViewportMatches(true);
      open();
      await screen.findByText("Board export");
      expect(screen.getByRole("button", { name: "Chat" })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Tickets/ }));
      expect(screen.queryByTestId("chat")).not.toBeInTheDocument();
    });

    it("shows a question's plum banner with the question, its detail, the chip and the stepper", async () => {
      open(
        detail({
          epic: { ...epic, status: "blocked", stalledIn: "backlog", blockedReason: questionReason("The Product Agent", [{ question: "Which format?", why: "It sets the export.", proposal: "", because: "" }]) },
        }),
      );
      const banner = await screen.findByRole("alert");
      expect(banner.dataset.severity).toBe("question");
      expect(banner.className).toContain("bg-plum/10");
      expect(banner).toHaveTextContent("Question");
      expect(banner).toHaveTextContent("Which format?");
      expect(banner.innerHTML).not.toContain("crimson");
      fireEvent.click(screen.getByRole("button", { name: /Question/ }));
      expect(banner).toHaveTextContent("The Product Agent is waiting for your answer");
      expect(banner).toHaveTextContent("Why: It sets the export.");
      expect(screen.getByRole("button", { name: "Answer in the chat" })).toBeInTheDocument();
      const dialog = screen.getByRole("dialog");
      expect(dialog).toHaveTextContent("Question");
      expect(dialog).not.toHaveTextContent("failed");
      expect(dialog).toHaveTextContent("?");
    });

    it("opens from a question's notice", async () => {
      open(
        detail({
          epic: {
            ...epic,
            status: "blocked",
            stalledIn: "backlog",
            blockedReason: "Question: Which format?\nThe agent is waiting.",
          },
        }),
      );
      fireEvent.click(await screen.findByRole("button", { name: /Question/ }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Answer in the chat" }),
      );
      expect(screen.getByTestId("chat")).toBeInTheDocument();
    });
  });
});

describe("EpicDrawer Escape and focus", () => {
  function Harness() {
    const [id, setId] = useState<string | null>(null);
    return (
      <>
        <button onClick={() => setId("e-1")}>Open epic</button>
        <EpicDrawer epicId={id} onClose={() => setId(null)} />
      </>
    );
  }

  it("closes on Escape and returns focus to the opener", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/attachments"))
          return Response.json({ attachments: [] });
        return Response.json(detail());
      }),
    );
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Open epic" });
    opener.focus();
    fireEvent.click(opener);
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("wraps Tab and Shift+Tab inside the drawer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/attachments"))
          return Response.json({ attachments: [] });
        return Response.json(detail());
      }),
    );
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Open epic" }));
    const dialog = await screen.findByRole("dialog");
    const buttons = within(dialog).getAllByRole("button");
    const first = buttons[0] as HTMLElement;
    const last = buttons[buttons.length - 1] as HTMLElement;
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    first.focus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("closes only an enlarged attachment on the first Escape", async () => {
    const attachment: AttachmentSummary = {
      id: "a-1",
      filename: "shot.png",
      kind: "image",
      size: 10,
      url: "/a/shot.png",
    } as AttachmentSummary;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/attachments"))
          return Response.json({ attachments: [attachment] });
        return Response.json(detail());
      }),
    );
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Open epic" });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(
      await screen.findByRole("button", { name: "Enlarge shot.png" }),
    );
    const enlarged = screen.getByRole("dialog", { name: "shot.png" });
    expect(enlarged).toHaveFocus();
    fireEvent.keyDown(enlarged, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "shot.png" })).toBeNull();
    const drawer = screen.getByRole("dialog", { name: "Epic detail" });
    fireEvent.keyDown(drawer, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });
});
