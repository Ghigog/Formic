"use client";

import {
  createElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import {
  BUILDINGS,
  connect,
  type Factory,
  usage,
  walkers,
  type FactoryNode,
} from "@/lib/domain/factory";
import { freshTrailId, move } from "@/lib/factory/edit";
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
 * The factory: every project's colony, every agent's pile, the buildings and
 * the trails between them, with each project's ants walking its trails.
 * Dragging the ground moves the map. Given `onChange` it can be rearranged:
 * drag a plate to move it, drag its white dot onto another to lay a trail.
 * Given `onBuildAt`, a double click or double tap on the soil offers to build there.
 */
export function FactoryMap({
  view,
  factory = view.factory,
  onChange,
  selected,
  onSelect,
  onBuildAt,
}: {
  view: FactoryView;
  factory?: Factory;
  onChange?: (next: Factory) => void;
  selected?: string | null;
  onSelect?: (id: string | null) => void;
  /** `at` is on the map; `screen` is within the visible area. */
  onBuildAt?: (
    at: { x: number; y: number },
    screen: { x: number; y: number },
  ) => void;
}) {
  const { projects, agents, load } = view;
  const drag = useRef<{
    id: string;
    dx: number;
    dy: number;
    moved: boolean;
  } | null>(null);
  const dragged = useRef(false);
  const [link, setLink] = useState<{
    from: string;
    x: number;
    y: number;
  } | null>(null);
  const world = useRef<HTMLDivElement>(null);
  /** Where the pointer is on the map, whatever the pan. */
  const point = (e: PointerEvent) => {
    const r = world.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  // A finger stays captured by what it first touched; let it go so the plate under it hears the lift.
  const release = (e: PointerEvent) => {
    const el = e.target as Element;
    if (el.hasPointerCapture?.(e.pointerId))
      el.releasePointerCapture(e.pointerId);
  };
  const size = useMemo(() => mapSize(factory), [factory]);
  const trails = useMemo(() => trailShapes(factory), [factory]);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const grab = useRef<{
    x: number;
    y: number;
    px: number;
    py: number;
    still: boolean;
  } | null>(null);
  // Our own double tap: touch browsers do not reliably send dblclick.
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null);
  const viewport = useRef<HTMLDivElement>(null);
  /** Never past the map's edges. */
  const fit = useCallback(
    (x: number, y: number) => {
      const v = viewport.current!;
      return {
        x: Math.min(0, Math.max(v.clientWidth - size.width, x)),
        y: Math.min(0, Math.max(v.clientHeight - size.height, y)),
      };
    },
    [size.width, size.height],
  );

  // Two fingers on a trackpad (or a mouse wheel) slide the map. Pinch zoom (ctrl) stays the browser's.
  useEffect(() => {
    const v = viewport.current!;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return;
      e.preventDefault();
      setPan((p) => fit(p.x - e.deltaX, p.y - e.deltaY));
    };
    v.addEventListener("wheel", onWheel, { passive: false });
    return () => v.removeEventListener("wheel", onWheel);
  }, [fit]);

  // WASD slides the map while held, unless someone is typing.
  useEffect(() => {
    const STEP = { w: [0, 1], a: [1, 0], s: [0, -1], d: [-1, 0] } as const;
    const held = new Set<keyof typeof STEP>();
    let frame = 0;
    let last = 0;
    const tick = (t: number) => {
      const dt = last ? Math.min(t - last, 50) : 16;
      last = t;
      let dx = 0;
      let dy = 0;
      for (const k of held) {
        dx += STEP[k][0];
        dy += STEP[k][1];
      }
      const px = dt * 0.8; // pixels per millisecond
      setPan((p) => fit(p.x + dx * px, p.y + dy * px));
      frame = held.size ? requestAnimationFrame(tick) : 0;
    };
    const typing = (t: EventTarget | null) =>
      t instanceof HTMLElement &&
      (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if (!(k in STEP)) return;
      if (e.type === "keyup") return void held.delete(k as keyof typeof STEP);
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target)) return;
      e.preventDefault();
      held.add(k as keyof typeof STEP);
      if (!frame) {
        last = 0;
        frame = requestAnimationFrame(tick);
      }
    };
    const stop = () => held.clear();
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
      window.removeEventListener("blur", stop);
      cancelAnimationFrame(frame);
    };
  }, [fit]);

  const colourOf = (projectId: string) =>
    PROJECT_COLOURS[
      Math.max(
        0,
        projects.findIndex((p) => p.id === projectId),
      ) % PROJECT_COLOURS.length
    ]!;

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    grab.current = {
      x: e.clientX,
      y: e.clientY,
      px: pan.x,
      py: pan.y,
      still: true,
    };
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    if (link) return setLink({ ...link, ...point(e) });
    const d = drag.current;
    if (d && onChange) {
      const at = point(e);
      d.moved = true;
      return onChange(move(factory, d.id, at.x - d.dx, at.y - d.dy));
    }
    const g = grab.current;
    if (!g) return;
    if (Math.hypot(e.clientX - g.x, e.clientY - g.y) > 6) g.still = false;
    setPan(fit(g.px + e.clientX - g.x, g.py + e.clientY - g.y));
  };
  const onUp = (e: PointerEvent<HTMLDivElement>) => {
    const tapped =
      grab.current?.still &&
      !(e.target as Element).closest?.("[data-node]") &&
      point(e).y >= GROUND;
    grab.current = null;
    if (tapped && onBuildAt) {
      const prev = lastTap.current;
      const now = { t: e.timeStamp, x: e.clientX, y: e.clientY };
      const double =
        prev &&
        now.t - prev.t < 400 &&
        Math.hypot(now.x - prev.x, now.y - prev.y) < 24;
      lastTap.current = double ? null : now;
      if (double) {
        const r = viewport.current!.getBoundingClientRect();
        onBuildAt(point(e), { x: e.clientX - r.left, y: e.clientY - r.top });
      }
    }
    if (link && onChange) {
      const onto = (e.target as Element)
        .closest?.("[data-node]")
        ?.getAttribute("data-node");
      if (onto && onto !== link.from)
        onChange(connect(factory, link.from, onto, freshTrailId(factory)));
    }
    setLink(null);
    dragged.current = drag.current?.moved ?? false;
    drag.current = null;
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
    const kind = BUILDINGS[n.type];
    // A building with no column has nothing to count: say what it is instead.
    if (kind.column === null) {
      const sub = kind.ants ? "Factory only" : "No ants needed";
      return {
        name: kind.label,
        sub,
        aria: `${kind.label}, ${sub.toLowerCase()}`,
      };
    }
    const u = usage(factory, n, load);
    const unit = u.unit === "points" ? "pts" : "cards";
    return {
      name: kind.label,
      sub: `${u.used} / ${u.capacity} ${unit}`,
      aria: `${kind.label}, ${u.used} of ${u.capacity} ${unit}`,
      over: u.used > u.capacity,
    };
  };

  const blades = Math.ceil(size.width / 6);

  return (
    <div ref={viewport} className="relative min-h-0 flex-1 overflow-hidden">
      <div
        ref={world}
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
          {link &&
            (() => {
              const from = factory.nodes.find((n) => n.id === link.from)!;
              return (
                <path
                  data-linking
                  // From the white dot on the plate's right edge.
                  d={`M${from.x + PLATE.w} ${from.y + PLATE.h / 2} L${link.x} ${link.y}`}
                  stroke="#FFFFFF"
                  strokeWidth={2}
                />
              );
            })()}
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
              data-selected={selected === n.id || undefined}
              onPointerDown={
                onChange &&
                ((e) => {
                  e.stopPropagation();
                  release(e);
                  const at = point(e);
                  drag.current = {
                    id: n.id,
                    dx: at.x - n.x,
                    dy: at.y - n.y,
                    moved: false,
                  };
                })
              }
              onPointerUp={
                onSelect &&
                (() => {
                  if (drag.current && !drag.current.moved) onSelect(n.id);
                })
              }
              className={`absolute box-border flex flex-col justify-between rounded-lg border p-2.5 text-left ${onChange ? "cursor-move touch-none" : ""} ${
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
                {onSelect ? (
                  <button
                    type="button"
                    aria-label={`Open ${l.name}`}
                    className="truncate text-left"
                    onClick={() => {
                      // The click that ends a drag is not a press.
                      if (!dragged.current) onSelect(n.id);
                      dragged.current = false;
                    }}
                  >
                    {l.name}
                  </button>
                ) : (
                  <span className="truncate">{l.name}</span>
                )}
              </span>
              <span
                className={`truncate font-mono text-[11px] leading-4 ${garden ? "text-muted" : "factory-sub"}`}
              >
                {l.sub}
              </span>
              {onChange && (
                <span
                  data-handle={n.id}
                  title="Drag onto something to lay a trail"
                  className="factory-handle absolute -right-2 top-1/2 size-4 -translate-y-1/2 cursor-crosshair rounded-full"
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    release(e);
                    setLink({ from: n.id, ...point(e) });
                  }}
                />
              )}
            </div>
          );
        })}
      </div>
      <p className="pointer-events-none absolute bottom-2.5 left-3 factory-hint rounded-md px-2 py-1 text-[11px] leading-4">
        Drag, scroll or use WASD to move around.
        {onChange && " Drag a plate to move it, its white dot to lay a trail."}
        {onBuildAt && " Double tap the soil to build."}
      </p>
    </div>
  );
}
