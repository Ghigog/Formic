"use client";

import { useEffect, useRef, useState } from "react";
import {
  BUILDINGS,
  BUILDING_TYPES,
  MAX_CAPACITY,
  MAX_SCOUTS,
  connect,
  trailKind,
  type Building,
  type BuildingType,
  type Factory,
  type FactoryNode,
} from "@/lib/domain/factory";
import {
  build,
  freshBuildingId,
  carriers,
  cut,
  demolish,
  freshTrailId,
  tune,
} from "@/lib/factory/edit";
import { BUILDING_NOTES, defaultBrief } from "@/lib/factory/briefs";
import type { FactoryView } from "@/lib/factory/view";
import { FactoryMap } from "./factory-map";

const SAVE_AFTER_MS = 600;
const field =
  "border-line bg-card text-ink h-9 w-full rounded-md border px-2 text-[13px] max-md:h-11";
const caption = "text-muted text-[11px] font-semibold tracking-wide uppercase";
const quiet =
  "border-line bg-card text-ink flex h-9 items-center rounded-lg border px-3.5 text-[13px] font-semibold max-md:h-11";

/** The map with its tools: build, rearrange, connect, and each building's settings. Saves itself. */
export function FactoryEditor({ view }: { view: FactoryView }) {
  const [factory, setFactory] = useState(view.factory);
  const [selected, setSelected] = useState<string | null>(null);
  const [status, setStatus] = useState<"" | "Saving…" | "Saved" | string>("");
  const dirty = useRef(false);

  const change = (next: Factory) => {
    if (next === factory) return;
    dirty.current = true;
    setFactory(next);
  };

  // One save a little after the last change, so a drag is one request, not hundreds.
  useEffect(() => {
    if (!dirty.current) return;
    const timer = setTimeout(async () => {
      setStatus("Saving…");
      try {
        const res = await fetch("/api/factory", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(factory),
        });
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setStatus(res.ok ? "Saved" : (body.error ?? "Could not save the map."));
      } catch {
        setStatus("Could not save the map.");
      }
    }, SAVE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [factory]);

  const nameOf = (n: FactoryNode) =>
    n.kind === "building"
      ? BUILDINGS[n.type].label
      : n.kind === "colony"
        ? (view.projects.find((p) => p.id === n.projectId)?.name ?? "Project")
        : (view.agents.find((a) => a.id === n.presetId)?.name ?? "Agent");

  const node = factory.nodes.find((n) => n.id === selected) ?? null;
  /** Where the soil was double tapped, while its build menu is open. */
  const [site, setSite] = useState<{
    at: { x: number; y: number };
    screen: { x: number; y: number };
  } | null>(null);
  const [filter, setFilter] = useState("");
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => search.current?.focus(), [site]);
  const choices = BUILDING_TYPES.filter((t) =>
    BUILDINGS[t].label.toLowerCase().includes(filter.trim().toLowerCase()),
  );
  const raise = (type: BuildingType) => {
    const id = freshBuildingId(factory, type);
    change(build(factory, type, site!.at));
    setSelected(id);
    setSite(null);
    setFilter("");
  };

  return (
    <div className="relative flex min-h-0 flex-1">
      <FactoryMap
        view={view}
        factory={factory}
        onChange={change}
        selected={selected}
        onSelect={setSelected}
        onBuildAt={(at, screen) => setSite({ at, screen })}
      />
      {site && (
        <div
          role="menu"
          aria-label="Build here"
          tabIndex={-1}
          className="border-line bg-card text-ink absolute z-10 flex w-52 flex-col rounded-lg border p-1 shadow-lg"
          style={{ left: site.screen.x, top: site.screen.y }}
          onKeyDown={(e) => {
            if (e.key === "Escape") setSite(null);
          }}
          // Closes when focus leaves it, so a click anywhere else dismisses it.
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) setSite(null);
          }}
        >
          <input
            ref={search}
            aria-label="Find a building"
            placeholder="Type to filter…"
            className="border-line mb-1 h-8 rounded-md border px-2 text-[13px] outline-none"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && choices[0]) raise(choices[0]);
            }}
          />
          {choices.map((t, i) => (
            <button
              key={t}
              type="button"
              role="menuitem"
              className={`hover:bg-line/40 focus:bg-line/40 rounded-md px-3 py-1.5 text-left text-[13px] font-semibold outline-none max-md:py-2.5 ${i === 0 && filter ? "bg-line/40" : ""}`}
              onClick={() => raise(t)}
            >
              {BUILDINGS[t].label}
            </button>
          ))}
          {choices.length === 0 && (
            <p className="text-muted px-3 py-1.5 text-[13px]">
              No such building.
            </p>
          )}
        </div>
      )}
      <div className="pointer-events-none absolute top-3 left-3 flex items-center gap-2">
        <p
          role="status"
          className="factory-hint rounded-md px-2 py-1 text-[11px] leading-4 empty:hidden"
        >
          {status}
        </p>
      </div>
      {node && (
        <aside
          aria-label={nameOf(node)}
          className="border-line bg-card text-ink absolute right-0 bottom-0 flex max-h-[60dvh] w-full flex-col gap-4 overflow-y-auto rounded-t-xl border p-4 md:top-0 md:max-h-none md:w-80 md:rounded-none md:border-y-0 md:border-r-0"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="font-serif text-[18px] font-semibold">
              {nameOf(node)}
            </h2>
            <button
              type="button"
              className={quiet}
              onClick={() => setSelected(null)}
            >
              Close
            </button>
          </div>

          {node.kind === "building" && (
            <>
              {(BUILDING_NOTES[node.type] ||
                BUILDINGS[node.type].column === null) && (
                <p className="text-muted text-[13px] leading-5">
                  {BUILDING_NOTES[node.type]}{" "}
                  {BUILDINGS[node.type].column === null &&
                    node.type !== "qa" &&
                    "It stands on the map only: no board work runs through it yet."}
                </p>
              )}
              {BUILDINGS[node.type].ants && (
                <BuildingSettings
                  key={node.id}
                  building={node}
                  onTune={(patch) => change(tune(factory, node.id, patch))}
                />
              )}
            </>
          )}
          {node.kind === "colony" && (
            <p className="text-muted text-[13px] leading-5">
              This project&apos;s ants. They fetch a model from each pile this
              colony has a trail to.
            </p>
          )}
          {node.kind === "pile" && (
            <p className="text-muted text-[13px] leading-5">
              {view.agents.find((a) => a.id === node.presetId)?.model ||
                "The provider's default model"}
              . Colonies with a trail here carry it to the buildings this pile
              supplies.
            </p>
          )}

          <Trails
            factory={factory}
            view={view}
            node={node}
            nameOf={nameOf}
            onChange={change}
          />

          {node.kind === "building" && (
            <button
              type="button"
              className={`${quiet} text-crimson-text self-start`}
              onClick={() => {
                change(demolish(factory, node.id));
                setSelected(null);
              }}
            >
              Take down {nameOf(node)}
            </button>
          )}
        </aside>
      )}
    </div>
  );
}

function BuildingSettings({
  building,
  onTune,
}: {
  building: Building;
  onTune: (patch: Parameters<typeof tune>[2]) => void;
}) {
  const { unit } = BUILDINGS[building.type];
  const number = (value: string) =>
    value.trim() === "" ? null : Number(value);
  return (
    <>
      <div className="grid grid-cols-2 gap-2">
        <label className="flex flex-col gap-1">
          <span className={caption}>
            Capacity ({unit === "points" ? "points" : "cards"})
          </span>
          <input
            className={field}
            type="number"
            min={1}
            max={MAX_CAPACITY}
            value={building.capacity}
            onChange={(e) => onTune({ capacity: e.target.valueAsNumber })}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className={caption}>Scouts</span>
          <input
            className={field}
            type="number"
            min={1}
            max={MAX_SCOUTS}
            value={building.scouts}
            onChange={(e) => onTune({ scouts: e.target.valueAsNumber })}
          />
        </label>
      </div>
      <label className="flex flex-col gap-1">
        <span className={caption}>Prompt</span>
        <textarea
          className={`${field} h-32 py-2 leading-5 max-md:h-32`}
          placeholder="No prompt yet: write what this building should do."
          // Starts from Formic's brief so it can be edited; left as is, it stays Formic's.
          defaultValue={building.prompt ?? defaultBrief(building.type) ?? ""}
          onBlur={(e) =>
            onTune({
              prompt:
                e.target.value.trim() === defaultBrief(building.type)?.trim()
                  ? null
                  : e.target.value,
            })
          }
        />
      </label>
      {/* Only a Coders run is held to a column's own limits today. */}
      {BUILDINGS[building.type].column === "in_progress" && (
        <fieldset className="grid grid-cols-2 gap-2">
          <legend className={`${caption} mb-1`}>Limit override</legend>
          <label className="flex flex-col gap-1">
            <span className="text-muted text-[11px]">Minutes</span>
            <input
              className={field}
              type="number"
              min={1}
              max={1440}
              placeholder="Default"
              value={building.overrideMinutes ?? ""}
              onChange={(e) =>
                onTune({ overrideMinutes: number(e.target.value) })
              }
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted text-[11px]">Attempts</span>
            <input
              className={field}
              type="number"
              min={1}
              max={50}
              placeholder="Default"
              value={building.overrideAttempts ?? ""}
              onChange={(e) =>
                onTune({ overrideAttempts: number(e.target.value) })
              }
            />
          </label>
        </fieldset>
      )}
    </>
  );
}

/** The trails that touch one thing: remove them, say who carries, lay a new one. */
function Trails({
  factory,
  view,
  node,
  nameOf,
  onChange,
}: {
  factory: Factory;
  view: FactoryView;
  node: FactoryNode;
  nameOf: (n: FactoryNode) => string;
  onChange: (next: Factory) => void;
}) {
  const [target, setTarget] = useState("");
  const byId = new Map(factory.nodes.map((n) => [n.id, n]));
  const mine = factory.trails.filter(
    (t) => t.from === node.id || t.to === node.id,
  );
  const joined = new Set(mine.map((t) => (t.from === node.id ? t.to : t.from)));
  const joinable = factory.nodes.filter(
    (n) =>
      n.id !== node.id &&
      !joined.has(n.id) &&
      (trailKind(node, n) || trailKind(n, node)),
  );

  return (
    <section className="flex flex-col gap-2">
      <h3 className={caption}>Trails</h3>
      {mine.length === 0 && <p className="text-muted text-[13px]">None yet.</p>}
      <ul className="flex flex-col gap-2">
        {mine.map((t) => {
          const from = byId.get(t.from)!;
          const to = byId.get(t.to)!;
          const other = t.from === node.id ? to : from;
          const words = `${t.from === node.id ? "To" : "From"} ${nameOf(other)}`;
          // Who could carry along this trail: the colonies that fetch from its pile.
          const fetching =
            trailKind(from, to) === "supply"
              ? factory.trails.flatMap((f) => {
                  const colony = byId.get(f.from);
                  return f.to === from.id && colony?.kind === "colony"
                    ? [colony.projectId]
                    : [];
                })
              : [];
          return (
            <li
              key={t.id}
              className="border-line flex flex-col gap-1 rounded-lg border p-2"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold">{words}</span>
                <button
                  type="button"
                  aria-label={`Remove trail ${words.toLowerCase()}`}
                  className="text-muted text-[12px] font-semibold underline"
                  onClick={() => onChange(cut(factory, t.id))}
                >
                  Remove
                </button>
              </div>
              {fetching.map((projectId) => {
                const on = t.projectIds?.includes(projectId) ?? false;
                return (
                  <label
                    key={projectId}
                    className="flex items-center gap-2 text-[12px]"
                  >
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() =>
                        onChange(
                          carriers(
                            factory,
                            t.id,
                            on
                              ? (t.projectIds ?? []).filter(
                                  (p) => p !== projectId,
                                )
                              : [...(t.projectIds ?? []), projectId],
                          ),
                        )
                      }
                    />
                    {view.projects.find((p) => p.id === projectId)?.name ??
                      "Project"}{" "}
                    carries
                  </label>
                );
              })}
            </li>
          );
        })}
      </ul>
      {joinable.length > 0 && (
        <div className="flex gap-2">
          <label className="min-w-0 flex-1">
            <span className="sr-only">Lay a trail to</span>
            <select
              className={field}
              value={target}
              onChange={(e) => setTarget(e.target.value)}
            >
              <option value="">Lay a trail to…</option>
              {joinable.map((n) => (
                <option key={n.id} value={n.id}>
                  {nameOf(n)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className={quiet}
            disabled={!target}
            onClick={() => {
              onChange(
                connect(factory, node.id, target, freshTrailId(factory)),
              );
              setTarget("");
            }}
          >
            Lay
          </button>
        </div>
      )}
    </section>
  );
}
