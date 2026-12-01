import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SentinelsSection } from "./sentinels-section";

afterEach(() => vi.unstubAllGlobals());

const project = (established: boolean) => ({ ok: true, json: async () => ({ established }) });

describe("SentinelsSection", () => {
  it("stays hidden while the project loads and when it did not arrive established", async () => {
    const fetchMock = vi.fn().mockResolvedValue(project(false));
    vi.stubGlobal("fetch", fetchMock);
    render(<SentinelsSection projectId="p1" initial={false} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("is shown when the project arrived established", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(project(true)));
    render(<SentinelsSection projectId="p1" initial={false} />);
    expect(await screen.findByRole("checkbox", { name: "Unlock everything" })).not.toBeChecked();
  });

  it("is shown checked when already on, so it can be switched off", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(project(false)));
    render(<SentinelsSection projectId="p1" initial />);
    expect(await screen.findByRole("checkbox")).toBeChecked();
  });

  it("saves the toggle for the project", async () => {
    const fetchMock = vi.fn().mockImplementation(async (_u: string, init?: RequestInit) =>
      init?.method === "PATCH" ? { ok: true } : project(true),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<SentinelsSection projectId="p1" initial={false} />);

    await userEvent.click(await screen.findByRole("checkbox", { name: "Unlock everything" }));

    await waitFor(() => expect(screen.getByRole("checkbox")).toBeChecked());
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/p1",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ unlockAllSentinels: true }) }),
    );
  });

  it("stays off and says so when the save fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (_u: string, init?: RequestInit) =>
      init?.method === "PATCH" ? { ok: false } : project(true),
    ));
    render(<SentinelsSection projectId="p1" initial={false} />);

    await userEvent.click(await screen.findByRole("checkbox"));

    expect(await screen.findByRole("alert")).toHaveTextContent("did not save");
    expect(screen.getByRole("checkbox")).not.toBeChecked();
  });
});
