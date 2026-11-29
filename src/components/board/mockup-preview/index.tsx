"use client";

import { useEffect, useId, useState } from "react";
import type { MockupFidelity } from "@/lib/domain/mockup";
import { MarkdownLite } from "@/components/ui/markdown-lite";

/**
 * The mockup an agent built, shown in the card's chat. Its HTML is fetched as
 * text and put in an iframe's srcdoc with an empty sandbox: no scripts and no
 * Formic origin, so it can only be looked at. It is never opened by
 * navigating to the attachment's URL.
 */
function Frame({ html, title, className }: { html: string; title: string; className: string }) {
  return <iframe title={title} srcDoc={html} sandbox="" className={className} />;
}

export function MockupPreview({
  attachmentId,
  fidelity,
  question,
}: {
  attachmentId: string;
  fidelity: MockupFidelity;
  /** The agent's question the mockup answers, repeated below the frame. */
  question?: string | null;
}) {
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const titleId = useId();

  useEffect(() => {
    let live = true;
    fetch(`/api/attachments/${encodeURIComponent(attachmentId)}`)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((t) => live && setHtml(t))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [attachmentId]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const label = `Mockup · ${fidelity}`;
  return (
    <div className="border-line bg-card w-full max-w-full min-w-0 overflow-hidden rounded-xl border motion-safe:animate-[reqFade_160ms_ease-out]">
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="bg-plum-chip text-plum-chip-text inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium">
          <span className="bg-plum size-1.5 rounded-full" aria-hidden />
          Question
        </span>
        <span className="text-fg-subtle text-[11px]">{label}</span>
      </div>
      {failed ? (
        <p role="alert" className="text-crimson-text px-3 pb-3 text-[12px]">
          The mockup could not be loaded.
        </p>
      ) : html === null ? (
        <div role="status" className="text-fg-subtle px-3 pb-3 text-[12px]">
          Loading the mockup…
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label={`Open the mockup full size`}
          className="relative block h-56 w-full cursor-zoom-in"
        >
          <Frame html={html} title={label} className="pointer-events-none size-full border-0 bg-white" />
        </button>
      )}
      {question && (
        <div className="border-line text-fg border-t px-3 py-2 text-[12px] leading-[1.55]">
          <MarkdownLite text={question} keepLineBreaks />
        </div>
      )}
      {open && html !== null && (
        <div
          className="fixed inset-0 z-[120] flex items-center justify-center bg-[color-mix(in_srgb,var(--anthracite)_32%,transparent)] p-3 backdrop-blur-[3px] sm:p-6"
        >
          <button
            type="button"
            tabIndex={-1}
            aria-hidden
            onClick={() => setOpen(false)}
            className="absolute inset-0 cursor-default"
          />
          <div
            role="dialog"
            aria-modal
            aria-labelledby={titleId}
            className="bg-card relative border-line flex h-full max-h-[92vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border"
          >
            <div className="flex items-center justify-between px-3 py-2">
              <h2 id={titleId} className="text-fg m-0 text-[12px] font-medium">
                {label}
              </h2>
              <button
                type="button"
                autoFocus
                onClick={() => setOpen(false)}
                className="text-fg-subtle hover:text-fg h-[30px] px-2 text-[12px] font-medium"
              >
                Close
              </button>
            </div>
            <Frame html={html} title={`${label}, full size`} className="min-h-0 w-full flex-1 border-0 bg-white" />
          </div>
        </div>
      )}
    </div>
  );
}
