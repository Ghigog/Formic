"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/components/ui/cn";
import {
  AGENT_ROLE_LABELS,
  COLUMN_AGENT_ROLE,
  type AgentPreset,
} from "@/lib/domain/entities";
import { COLUMN_LABELS, type ColumnId } from "@/lib/domain/status";
import { modelLabel } from "@/lib/agents/models";
import { provider as providerInfo, shortModelName } from "@/lib/llm/providers";
import { AutoTour } from "@/components/onboarding/tour";
import { ProviderLogo } from "./provider-logo";
import { ScoutAnt, useScoutAgents } from "./scout-agents";
import { compact } from "@/components/ui/compact-number";
import { formatCountdown, useCountdown } from "@/lib/hooks/use-countdown";

/** "Sonnet 5" for a known Claude model, the bare id for anything else. */
function modelName(model: string): string {
  return shortModelName(modelLabel(model));
}

export interface ColumnAgentControls {
  presets: AgentPreset[];
  /** The preset this column runs, or undefined for the built-in agent. */
  selected: AgentPreset | undefined;
  onAssign: (presetId: string | null) => Promise<void>;
  /** Opens the editor: an existing preset, or null for a new one. */
  onEdit: (preset: AgentPreset | null) => void;
}

/**
 * Which agent works this column. Shows the current one; opens to the saved
 * presets, the built-in agent, and a way to make a new one.
 */
export function AgentSelect({
  slot,
  presets,
  selected,
  onAssign,
  onEdit,
}: ColumnAgentControls & { slot: ColumnId | "assistant" }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const left = useCountdown(selected?.limitedUntil);
  const backAt =
    left !== null && selected?.limitedUntil
      ? new Date(selected.limitedUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : null;
  const isAssistant = slot === "assistant";
  const role = `${AGENT_ROLE_LABELS[isAssistant ? "pm" : COLUMN_AGENT_ROLE[slot]]} Agent`;
  // The PM's agents have no column; a column lists only its own.
  const owner = isAssistant ? null : slot;
  const name = isAssistant ? "The PM's agent" : `Agent for ${COLUMN_LABELS[slot]}`;
  const scouts = useScoutAgents();
  // The ant sits on the agent marked for this column's scouts, else on the column's own.
  const marked = scouts?.agents[slot];
  const scoutId = marked ?? selected?.id;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element;
      // The ant is portaled out of the menu; using it must not close the menu and end its tour.
      if (t.closest?.("[data-tour-overlay]")) return;
      if (!root.current?.contains(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  async function pick(presetId: string | null) {
    setOpen(false);
    setError(null);
    try {
      await onAssign(presetId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not change the agent.");
    }
  }

  async function markScout(presetId: string) {
    setError(null);
    try {
      // The ant on the marked agent again puts scouts back on the column's own.
      await scouts?.mark(slot, marked === presetId ? null : presetId);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not change the scout.");
    }
  }

  const item =
    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] hover:bg-cream outline-none focus-visible:bg-cream";

  // What the closed button shows: the agent and its model (or its plan), or none.
  const shown = selected ? selected.name : "No agent";
  const detail = selected
    ? selected.model
      ? modelName(selected.model)
      : (providerInfo(selected.provider)?.label ?? selected.provider).split(" (")[0]
    : role;

  // Progress toward the token allowance, measured as the start gate measures it.
  const allowance = selected?.tokenAllowance;
  const meter =
    selected && allowance != null && allowance > 0 && selected.allowanceUsed != null
      ? allowanceMeter(selected.name, selected.allowanceUsed, allowance)
      : null;

  return (
    <div ref={root} data-tour={isAssistant ? undefined : "column-head"} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={backAt && selected ? (selected.limitNote ?? undefined) : meter?.label}
        // Starts from what the button shows, so a screen reader and a voice command name it alike.
        aria-label={
          backAt && selected && left !== null
            ? `${selected.name} is out of usage · back at ${backAt} ${formatCountdown(left)}. ${name}. Change`
            : `${shown} ${detail}. ${name}. Change`
        }
        className={cn(
          "bg-card @container/agent relative flex h-11 w-full items-center gap-1.5 overflow-hidden rounded-md border px-2 xl:h-8 text-left text-[11px] transition-colors",
          "border-line hover:border-clay",
        )}
      >
        {backAt && selected && left !== null ? (
          <>
            <span aria-hidden className="bg-idle size-1.5 shrink-0 rounded-full" />
            <span role="status" className="text-muted min-w-0 flex-1 truncate">
              {selected.name} is out of usage · back at {backAt}
            </span>{" "}
            <span
              aria-label={`Available in ${formatCountdown(left)}`}
              className="text-ink shrink-0 font-mono font-semibold tabular-nums"
            >
              {formatCountdown(left)}
            </span>
          </>
        ) : (
          <>
            {selected ? <ProviderLogo provider={selected.provider} size={14} /> : <AgentIcon />}
            <span className="text-ink min-w-0 flex-1 truncate font-medium md:max-xl:@max-[200px]/agent:hidden">{shown}</span>{" "}
            <span className="text-muted min-w-0 truncate font-mono text-[10px]">{detail}</span>
          </>
        )}
        <Chevron />
        {meter && (
          <span
            role="progressbar"
            aria-label={meter.label}
            aria-valuenow={meter.percent}
            aria-valuemin={0}
            aria-valuemax={100}
            data-tone={meter.tone}
            style={{ width: `${meter.percent}%` }}
            className={cn(
              "absolute bottom-0 left-0 h-0.5 ease-out motion-safe:transition-[width] motion-safe:duration-500",
              meter.tone === "crimson" ? "bg-crimson" : meter.tone === "rust" ? "bg-rust" : "bg-clay",
            )}
          />
        )}
      </button>

      {open && (
        <div
          role="menu"
          aria-label={isAssistant ? "Agents for the PM" : `Agents for ${COLUMN_LABELS[slot]}`}
          data-tour="agent-menu-agents"
          className="bg-card border-line shadow-lift absolute top-full right-0 left-0 z-50 mt-1 flex max-h-80 flex-col overflow-y-auto rounded-lg border p-1"
        >
          {!isAssistant && <AutoTour id="agent-menu" />}
          <button
            type="button"
            role="menuitemradio"
            data-tour="agent-menu-none"
            aria-checked={!selected}
            className={item}
            onClick={() => void pick(null)}
          >
            <span className="min-w-0 flex-1">
              <span className="text-ink block truncate font-medium">No agent</span>
              <span className="text-muted block text-[10px]">Nothing runs here: you move cards by hand</span>
            </span>
            {!selected && <Check />}
          </button>

          {/* Each agent belongs to one column, or to the PM (no column). The
              one already picked always shows, so it can be edited or changed. */}
          {presets
            .filter((p) => p.column === owner || p.id === selected?.id)
            .map((p) => (
            <div key={p.id} className="group flex flex-col">
              <div className="flex items-center">
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected?.id === p.id}
                  className={item}
                  onClick={() => void pick(p.id)}
                >
                  <ProviderLogo provider={p.provider} size={16} />
                  <span className="min-w-0 flex-1">
                    <span className="text-ink block truncate font-medium">{p.name}</span>
                    <span className="text-muted block font-mono text-[10px]">
                      {providerInfo(p.provider)?.label ?? p.provider}
                      {p.model ? ` · ${modelName(p.model)}` : ""}
                    </span>
                  </span>
                  {selected?.id === p.id && <Check />}
                </button>
                {scouts && (
                  <button
                    type="button"
                    aria-pressed={scoutId === p.id}
                    aria-label={scoutId === p.id ? `Scouts run on ${p.name}` : `Send scouts with ${p.name}`}
                    title={scoutId === p.id ? `Scouts run on ${p.name}` : `Send scouts with ${p.name}`}
                    data-scout-ant={scoutId === p.id ? "on" : "off"}
                    onClick={() => void markScout(p.id)}
                    className={cn(
                      "ml-0.5 inline-flex size-11 shrink-0 items-center justify-center rounded-md md:size-7",
                      scoutId === p.id ? "text-clay" : "text-muted/40 hover:text-muted hover:bg-cream",
                    )}
                  >
                    <ScoutAnt gold={scoutId === p.id && scouts.auto} />
                  </button>
                )}
                <button
                  type="button"
                  aria-label={`Edit ${p.name}`}
                  onClick={() => {
                    setOpen(false);
                    onEdit(p);
                  }}
                  className="text-muted hover:text-ink hover:bg-cream ml-0.5 inline-flex size-11 shrink-0 md:size-7 items-center justify-center rounded-md"
                >
                  <Pencil />
                </button>
              </div>
              {p.limitedUntil && (
                <LimitNote until={p.limitedUntil} />
              )}
            </div>
          ))}

          {!presets.some((p) => p.hasKey) && (
            <p data-tour="agent-menu-key" className="text-muted px-2 py-1.5 text-[11px]">
              Agents need an API key.{" "}
              <a href="/settings" className="text-ink font-semibold underline">
                Add a key in Settings
              </a>
            </p>
          )}
          <div aria-hidden className="bg-hairline my-1 h-px" />
          <button
            type="button"
            role="menuitem"
            data-tour="agent-menu-key"
            className={cn(item, "text-terracotta font-semibold")}
            onClick={() => {
              setOpen(false);
              onEdit(null);
            }}
          >
            + New agent…
          </button>
        </div>
      )}

      {error && (
        <p role="alert" className="text-crimson-text mt-1 text-[11px]">
          {error}
        </p>
      )}
    </div>
  );
}

/** The allowance line: how full, in which colour, and the sentence that says so. */
function allowanceMeter(name: string, used: number, allowance: number) {
  const ratio = Math.min(used / allowance, 1);
  const percent = Math.round(ratio * 100);
  const tone = ratio >= 1 ? "crimson" : ratio >= 0.8 ? "rust" : "clay";
  return { percent, tone, label: `${name} has used ${percent}% of its ${compact(allowance)}-token allowance` };
}

function AgentIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" className="shrink-0">
      <rect x="2" y="3.5" width="8" height="6" rx="1.5" stroke="var(--color-muted)" strokeWidth="1.2" />
      <path d="M6 1.5v2M4.5 6.5h.01M7.5 6.5h.01" stroke="var(--color-muted)" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

function Chevron() {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true" className="shrink-0">
      <path d="M3 4.5 6 7.5 9 4.5" stroke="var(--color-muted)" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Check() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true" className="shrink-0">
      <path d="M2.5 6.5 5 9l4.5-5.5" stroke="var(--color-jade)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Pencil() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path d="M8 2.5 9.5 4 4.5 9H3V7.5L8 2.5Z" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  );
}

/** "Out of usage until 6:30 PM", while it is. */
function LimitNote({ until }: { until: string | null }) {
  const left = useCountdown(until);
  if (left === null || !until) return null;
  return (
    <span className="text-rust block truncate px-2 pb-1.5 text-[10px]">
      Out of usage until{" "}
      {new Date(until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
    </span>
  );
}
