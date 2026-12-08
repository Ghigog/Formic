"use client";

import {
  createElement,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import {
  BUILDINGS,
  usage,
  walkers,
  type FactoryNode,
} from "@/lib/domain/factory";
import { artFor, type ArtKind } from "@/lib/factory/art";
import { BLADE_GREENS, PROJECT_COLOURS } from "@/lib/factory/colours";
import {
  ART,
  GROUND,
  PLATE,
  mapSize,
  trailShapes,
} from "@/lib/factory/geometry";
import type { FactoryView } from "@/lib/factory/view";

/** The app's ant, facing along its trail. */
function Ant({ colour, carrying }: { colour: string; carrying: boolean }) {
  return (
    <>
      <svg
        width={15}
        height={10}
        viewBox="-6 -4 12 8"
        fill="none"
        stroke="rgba(245,237,228,0.82)"
        strokeWidth={0.8}
        strokeLinecap="round"
        className="block"
      >
        <path d="M-1.2 0 L-1.7 -3.3 M-1.2 0 L-3.5 3.3 M0 0 L-0.9 -3.3 M0 0 L0.9 3.3 M1.2 0 L3.5 -3.3 M1.2 0 L1.7 3.3" />
        <path d="M3 -0.5 L5.2 -2 M3 0.5 L5.2 2" />
        <g fill={colour} stroke="none">
          <ellipse cx={-3.3} cy={0} rx={2.3} ry={1.6} />
          <ellipse cx={-0.2} cy={0} rx={1.3} ry={0.95} />
          <ellipse cx={2.3} cy={0} rx={1.25} ry={1.15} />
        </g>
      </svg>
      {carrying && (
        <span
          data-nutrient
          className="border-anthracite absolute top-[2px] left-[5px] size-[6px] rounded-full border bg-white"
        />
      )}
    </>
  );
}

function Art({ kind }: { kind: ArtKind }) {
  return (
    <svg
      aria-hidden
      viewBox={`0 0 ${ART.w} ${ART.h}`}
      width={ART.w}
      height={ART.h}
      className="absolute bottom-full -left-px overflow-visible"
    >
      {artFor(kind).map((s, i) => createElement(s.tag, { key: i, ...s.attrs }))}
    </svg>
  );
}

/**
 * The factory, to look at: every project's colony, every agent's pile, the
 * buildings and the trails between them, with each project's ants walking
 * its trails. Dragging the ground moves the map.
 */
export function FactoryMap({ view }: { view: FactoryView }) {
  const { factory, projects, agents, load } = view;
  const size = useMemo(() => mapSize(factory), [factory]);
  const trails = useMemo(() => trailShapes(factory), [factory]);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const grab = useRef<{
    x: number;
    y: number;
    px: number;
    py: number;
    vw: number;
    vh: number;
  } | null>(null);

  const colourOf = (projectId: string) =>
    PROJECT_COLOURS[
      Math.max(
        0,
        projects.findIndex((p) => p.id === projectId),
      ) % PROJECT_COLOURS.length
    ]!;

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    const viewport = e.currentTarget.parentElement!;
    grab.current = {
      x: e.clientX,
      y: e.clientY,
      px: pan.x,
      py: pan.y,
      vw: viewport.clientWidth,
      vh: viewport.clientHeight,
    };
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const g = grab.current;
    if (!g) return;
    // Never past the map's edges.
    setPan({
      x: Math.min(0, Math.max(g.vw - size.width, g.px + e.clientX - g.x)),
      y: Math.min(0, Math.max(g.vh - size.height, g.py + e.clientY - g.y)),
    });
  };
  const onUp = () => {
    grab.current = null;
  };

  const label = (
    n: FactoryNode,
  ): {
    name: string;
    sub: string;
    aria: string;
    mark?: string;
    over?: boolean;
  } => {
    if (n.kind === "colony") {
      const p = projects.find((x) => x.id === n.projectId);
      return {
        name: p?.name ?? "Project",
        sub: `Lv ${p?.level ?? 1}`,
        aria: `Colony: ${p?.name ?? "project"}`,
        mark: colourOf(n.projectId),
      };
    }
    if (n.kind === "pile") {
      const a = agents.find((x) => x.id === n.presetId);
      return {
        name: a?.name ?? "Agent",
        sub: a?.model || "its default model",
        aria: `Nutrients: ${a?.name ?? "agent"}`,
      };
    }
    const u = usage(factory, n, load);
    const unit = u.unit === "points" ? "pts" : "cards";
    return {
      name: BUILDINGS[n.type].label,
      sub: `${u.used} / ${u.capacity} ${unit}`,
      aria: `${BUILDINGS[n.type].label}, ${u.used} of ${u.capacity} ${unit}`,
      over: u.used > u.capacity,
    };
  };

  const blades = Math.ceil(size.width / 6);

  return (
    <main className="relative min-h-0 flex-1 overflow-hidden">
      <div
        data-testid="factory-world"
        className="factory-world absolute top-0 left-0 cursor-grab touch-none"
        style={{
          width: size.width,
          height: size.height,
          transform: `translate(${pan.x}px, ${pan.y}px)`,
        }}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onUp}
      >
        <div
          aria-hidden
          className="pointer-events-none absolute right-0 left-0 flex h-7 items-end overflow-hidden"
          style={{ top: GROUND - 28 }}
        >
          {Array.from({ length: blades }, (_, i) => (
            <i
              key={i}
              className="factory-blade -mr-px w-[7px] flex-none"
              style={{
                height: 12 + ((i * 7) % 5) * 3,
                background: BLADE_GREENS[(i * 5) % 3],
                animationDuration: `${1.8 + ((i * 3) % 7) * 0.2}s`,
                animationDelay: `${-((i * 37) % 30) / 10}s`,
              }}
            />
          ))}
        </div>

        <svg
          aria-hidden
          width={size.width}
          height={size.height}
          className="pointer-events-none absolute top-0 left-0"
          fill="none"
        >
          {trails.map((t) => (
            // Brown under white, so a trail shows on the sky as well as the soil.
            <g key={t.id} strokeDasharray="1 6" strokeLinecap="round">
              <path d={t.d} stroke="#5C4030" strokeWidth={4} />
              <path
                data-trail={t.id}
                d={t.d}
                stroke="#FFFFFF"
                strokeWidth={2}
              />
            </g>
          ))}
        </svg>

        {trails.flatMap((shape) => {
          const trail = factory.trails.find((t) => t.id === shape.id)!;
          const from = factory.nodes.find((n) => n.id === trail.from);
          const who = walkers(factory, trail);
          const seconds = Math.max(3, Math.round(shape.length / 36));
          const slots = Math.max(2, who.length);
          return who.map((projectId, k) => (
            <span
              key={`${shape.id}:${projectId}`}
              aria-hidden
              data-ant={shape.id}
              className="factory-ant pointer-events-none absolute top-0 left-0 h-[10px] w-[15px]"
              style={{
                offsetPath: `path('${shape.d}')`,
                offsetRotate: "auto",
                offsetDistance: `${Math.round((100 * (k + 0.5)) / slots)}%`,
                animationDuration: `${seconds}s`,
                animationDelay: `${-((seconds * k) / slots).toFixed(2)}s`,
              }}
            >
              <Ant
                colour={colourOf(projectId)}
                carrying={from?.kind === "pile"}
              />
            </span>
          ));
        })}

        {factory.nodes.map((n) => {
          const l = label(n);
          const garden = n.kind === "pile";
          return (
            <div
              key={n.id}
              role="group"
              aria-label={l.aria}
              data-node={n.id}
              data-over={l.over || undefined}
              className={`absolute box-border flex flex-col justify-between rounded-lg border p-2.5 text-left ${
                garden
                  ? "border-line-dashed text-ink border-dashed"
                  : "factory-plate"
              }`}
              style={{
                left: n.x,
                top: n.y,
                width: PLATE.w,
                height: PLATE.h,
                ...(l.mark ? { borderColor: l.mark } : {}),
              }}
            >
              <Art kind={n.kind === "building" ? n.type : n.kind} />
              <span className="flex items-center gap-1.5 text-[13px] leading-4 font-semibold">
                {l.mark && (
                  <span
                    aria-hidden
                    className="size-2.5 flex-none rounded-sm"
                    style={{ background: l.mark }}
                  />
                )}
                <span className="truncate">{l.name}</span>
              </span>
              <span
                className={`truncate font-mono text-[11px] leading-4 ${garden ? "text-muted" : "factory-sub"}`}
              >
                {l.sub}
              </span>
            </div>
          );
        })}
      </div>
      <p className="pointer-events-none absolute bottom-2.5 left-3 factory-hint rounded-md px-2 py-1 text-[11px] leading-4">
        Drag the ground to move around.
      </p>
    </main>
  );
}
