"use client";

import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { FactoryEditor } from "./factory-editor";
import type { FactoryView } from "@/lib/factory/view";

/**
 * The factory, under the app's own header: a spinner while it loads, then it slides up from the bottom.
 * Portalled to the body so the board's swipe-to-swap gestures never hear the map's drags.
 */
export function FactorySheet() {
  const [view, setView] = useState<FactoryView | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    fetch("/api/factory")
      .then(async (res) => {
        if (!res.ok) throw new Error("factory");
        const body = (await res.json()) as FactoryView;
        if (live) setView(body);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, []);

  if (!view && !failed)
    return createPortal(
      <div
        role="status"
        aria-label="Opening the factory"
        className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center"
      >
        <span className="bg-card border-line flex size-12 items-center justify-center rounded-full border shadow-lg">
          <span className="border-ink/60 size-5 animate-spin rounded-full border-2 border-t-transparent" />
        </span>
      </div>,
      document.body,
    );

  return createPortal(
    <section
      aria-label="Factory"
      className="factory-sheet bg-cream fixed inset-x-0 top-14 bottom-0 z-40 flex flex-col md:top-16"
    >
      {view ? (
        <FactoryBody view={view} />
      ) : (
        <p className="text-muted m-auto text-[13px]">
          Couldn&apos;t open the factory. Try again from your profile picture.
        </p>
      )}
    </section>,
    document.body,
  );
}

/** The map once it is unlocked, and until then how far there is to go. */
export function FactoryBody({ view }: { view: FactoryView }) {
  const { progress } = view;
  if (progress.unlocked) return <FactoryEditor view={view} />;
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
      <h2 className="font-serif text-[22px] font-semibold">
        The factory is still underground
      </h2>
      <p className="text-muted max-w-md text-[13px] leading-6">
        It opens when {progress.needed} of your projects reach Lv{" "}
        {progress.level}. {progress.ready} of {progress.needed} are there.
      </p>
      <ul className="text-muted font-mono text-[12px] leading-6">
        {view.projects.map((p) => (
          <li key={p.id}>
            {p.name} · Lv {p.level}
          </li>
        ))}
      </ul>
    </div>
  );
}
