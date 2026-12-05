"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { useColonySettings } from "@/components/colony/colony-settings";
import type { ScoutAgents, ScoutSlot } from "@/lib/domain/entities";

/**
 * Which saved agent each column's scouts run on: the ant in its agent menu.
 * Only the board's owner sets them; a member's menus show no ant.
 */
interface ScoutAgentsState {
  agents: ScoutAgents;
  /** Auto-scouting is on: the ant is gold. */
  auto: boolean;
  mark: (slot: ScoutSlot, presetId: string | null) => Promise<void>;
}

const ScoutAgentsContext = createContext<ScoutAgentsState | null>(null);

export function ScoutAgentsProvider({ initial, children }: { initial: ScoutAgents | null; children: ReactNode }) {
  const [agents, setAgents] = useState<ScoutAgents | null>(initial);
  const { view } = useColonySettings();
  const mark = useCallback(async (slot: ScoutSlot, presetId: string | null) => {
    const res = await fetch(`/api/agents/scouts/${slot}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ presetId }),
    });
    const body = (await res.json().catch(() => ({}))) as { scouts?: ScoutAgents; error?: string };
    if (!res.ok || !body.scouts) throw new Error(body.error ?? "Could not change the scout.");
    setAgents(body.scouts);
  }, []);
  const state = useMemo(
    () => (agents ? { agents, auto: !!view?.autoScout, mark } : null),
    [agents, view?.autoScout, mark],
  );
  return <ScoutAgentsContext.Provider value={state}>{children}</ScoutAgentsContext.Provider>;
}

/** The board's scout marks, or null where this person cannot set them. */
export function useScoutAgents(): ScoutAgentsState | null {
  return useContext(ScoutAgentsContext);
}

/** An ant: the scout's mark. Gold while auto-scouting, as an armed bell is. */
export function ScoutAnt({ gold = false, size = 14 }: { gold?: boolean; size?: number }) {
  const fill = gold ? "url(#scout-ant-gold)" : "currentColor";
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" data-gold={gold || undefined}>
      {gold && (
        <defs>
          <linearGradient id="scout-ant-gold" x1="0" x2="1">
            <stop offset="0" stopColor="#f7df8f" />
            <stop offset="0.45" stopColor="#c99a2e" />
            <stop offset="0.7" stopColor="#f3d374" />
            <stop offset="1" stopColor="#a87b1c" />
          </linearGradient>
        </defs>
      )}
      <g fill={fill} stroke={fill} strokeWidth="1" strokeLinecap="round">
        <circle cx="3.2" cy="8" r="1.7" stroke="none" />
        <ellipse cx="7" cy="8" rx="1.5" ry="1.2" stroke="none" />
        <ellipse cx="11.6" cy="8" rx="2.6" ry="2" stroke="none" />
        <path d="M2.2 6.6 1 4.6M3.4 6.4 3.8 4.2" fill="none" />
        <path d="M6.2 7 4.8 4.6M7 7 7.6 4.4M7.8 7.2 10 4.8M6.2 9 4.8 11.4M7 9 7.6 11.6M7.8 8.8 10 11.2" fill="none" />
      </g>
    </svg>
  );
}
