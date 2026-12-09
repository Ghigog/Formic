import type { BuildingType } from "@/lib/domain/factory";
import { MORE_ART } from "./art-more";

/**
 * The buildings, drawn isometric in two browns: tops bright, walls dark with
 * a bright edge, details as specks. Each is one big form with its own
 * outline, so a building is known from across the map. Drawn in a 152x104
 * box, standing on the bottom edge.
 */
export const DARK = "#5C4030";
export const BRIGHT = "#E2BE94";
const WHITE = "#FFFFFF";
const HOLE = "#1A0D08";

export type ArtKind = BuildingType | "colony" | "pile";
export interface Shape {
  tag: "polygon" | "polyline" | "path" | "circle" | "ellipse";
  attrs: Record<string, string | number>;
}

type P = readonly [number, number];
const r1 = (n: number) => Math.round(n * 10) / 10;
/** A point in the building's own space, seen from above and to the side. */
const at = (x: number, y: number, z: number): P => [
  r1(76 + x - y),
  r1(46 + (x + y) / 2 - z),
];
const pts = (ps: readonly P[]) => ps.map(([x, y]) => `${x},${y}`).join(" ");
const rad = (deg: number) => (deg * Math.PI) / 180;

const poly = (ps: readonly P[], fill: string): Shape => ({
  tag: "polygon",
  attrs: {
    points: pts(ps),
    fill,
    stroke: BRIGHT,
    strokeWidth: 1,
    strokeLinejoin: "round",
  },
});
const line = (ps: readonly P[], width = 1, stroke = BRIGHT): Shape => ({
  tag: "polyline",
  attrs: {
    points: pts(ps),
    fill: "none",
    stroke,
    strokeWidth: width,
    strokeLinecap: "round",
    strokeLinejoin: "round",
  },
});
const dots = (ps: readonly P[], r = 0.9): Shape[] =>
  ps.map(([cx, cy]) => ({ tag: "circle", attrs: { cx, cy, r, fill: BRIGHT } }));

/** A block, or a block narrowing to a smaller top: two walls and, unless it comes to a point, a top. */
function block(
  x: number,
  y: number,
  z: number,
  w: number,
  d: number,
  h: number,
  o: {
    w2?: number;
    d2?: number;
    top?: string | null;
    left?: string;
    right?: string;
  } = {},
): Shape[] {
  const w2 = o.w2 ?? w;
  const d2 = o.d2 ?? d;
  const x2 = x + (w - w2) / 2;
  const y2 = y + (d - d2) / 2;
  const t = z + h;
  const top = o.top === undefined ? BRIGHT : o.top;
  const out = [
    poly(
      [
        at(x + w, y, z),
        at(x + w, y + d, z),
        at(x2 + w2, y2 + d2, t),
        at(x2 + w2, y2, t),
      ],
      o.right ?? DARK,
    ),
    poly(
      [
        at(x, y + d, z),
        at(x + w, y + d, z),
        at(x2 + w2, y2 + d2, t),
        at(x2, y2 + d2, t),
      ],
      o.left ?? DARK,
    ),
  ];
  if (top && w2 > 0)
    out.push(
      poly(
        [
          at(x2, y2, t),
          at(x2 + w2, y2, t),
          at(x2 + w2, y2 + d2, t),
          at(x2, y2 + d2, t),
        ],
        top,
      ),
    );
  return out;
}

/** A drum, or a cone cut short when the two radii differ. */
function drum(
  cx: number,
  cy: number,
  z: number,
  rBase: number,
  rTop: number,
  h: number,
  top: string | null = BRIGHT,
): Shape[] {
  const [ax, ay] = at(cx, cy, z);
  const [bx, by] = at(cx, cy, z + h);
  const a = r1(rBase * 1.414);
  const c = r1(rTop * 1.414);
  const out: Shape[] = [
    {
      tag: "path",
      attrs: {
        d: `M${ax - a} ${ay}A${a} ${a / 2} 0 0 0 ${ax + a} ${ay}L${bx + c} ${by}L${bx - c} ${by}Z`,
        fill: DARK,
        stroke: BRIGHT,
        strokeLinejoin: "round",
      },
    },
  ];
  if (top)
    out.push({
      tag: "ellipse",
      attrs: { cx: bx, cy: by, rx: c, ry: c / 2, fill: top, stroke: BRIGHT },
    });
  return out;
}

/** A band round the near side of a drum. */
function band(
  cx: number,
  cy: number,
  z: number,
  r: number,
  from = -45,
  to = 135,
  width = 1,
): Shape {
  const ps: P[] = [];
  for (let t = from; t <= to; t += 10)
    ps.push(at(cx + r * Math.cos(rad(t)), cy + r * Math.sin(rad(t)), z));
  return line(ps, width);
}

/** One tooth of a saw-tooth roof: a bright slope and its dark end. */
function tooth(
  x: number,
  y: number,
  z: number,
  w: number,
  d: number,
  h: number,
): Shape[] {
  return [
    poly(
      [
        at(x, y, z + h),
        at(x, y + d, z + h),
        at(x + w, y + d, z),
        at(x + w, y, z),
      ],
      BRIGHT,
    ),
    poly([at(x, y + d, z), at(x, y + d, z + h), at(x + w, y + d, z)], DARK),
  ];
}

/** A circle stood on end, facing the near-left. */
function hoop(cx: number, y: number, cz: number, r: number): P[] {
  const ps: P[] = [];
  for (let t = 0; t < 360; t += 12)
    ps.push(at(cx + r * Math.cos(rad(t)), y, cz + r * Math.sin(rad(t))));
  return ps;
}

const speckLeft = (y: number, xs: number[], z: number) =>
  xs.map((x) => line([at(x, y, z), at(x + 2, y, z)], 1.6));
const speckRight = (x: number, ys: number[], z: number) =>
  ys.map((y) => line([at(x, y, z), at(x, y + 2, z)], 1.6));

/** The square of ground every building stands on. */
const pad = () => block(0, 0, 0, 56, 56, 3, { top: DARK });

function ball(x: number, y: number, z: number): Shape[] {
  const [cx, cy] = at(x, y, z);
  return [
    {
      tag: "circle",
      attrs: { cx, cy, r: 8.5, fill: WHITE, stroke: DARK, strokeWidth: 1.2 },
    },
    {
      tag: "path",
      attrs: {
        d: `M${cx - 4.5} ${cy - 2}a5.5 5.5 0 0 1 4-4`,
        fill: "none",
        stroke: DARK,
        strokeWidth: 1,
      },
    },
  ];
}

const DRAW: Partial<Record<ArtKind, () => Shape[]>> = {
  // A square spike on steps: the obelisk.
  product: () => [
    ...pad(),
    ...block(46, 5, 3, 5, 5, 9),
    ...block(11, 11, 3, 34, 34, 4),
    ...block(16, 16, 7, 24, 24, 3),
    ...block(21, 21, 10, 14, 14, 36, { w2: 8, d2: 8, top: null }),
    ...block(24, 24, 46, 8, 8, 12, { w2: 0, d2: 0, right: BRIGHT }),
    ...speckRight(34.6, [25, 29], 16),
    ...speckRight(33.8, [25, 28], 26),
    ...speckRight(33, [26, 28], 36),
    ...speckLeft(34.6, [24, 28], 16),
    ...speckLeft(33.8, [25, 28], 26),
    ...speckLeft(33, [26, 28], 36),
    ...speckRight(45, [18, 24, 30, 36], 5),
    ...speckLeft(45, [18, 24, 30, 36], 5),
    ...block(4, 45, 3, 7, 7, 5),
    ...drum(49, 49, 3, 3, 3, 4),
  ],
  // A wide cone drawn up into a narrow neck: the flask.
  architect: () => [
    ...pad(),
    ...drum(28, 28, 3, 23, 6, 30, null),
    band(28, 28, 15, 16.2, -45, 135, 1.6),
    ...drum(28, 28, 33, 6, 6, 12, null),
    ...drum(28, 28, 45, 8, 8, 2),
    ...dots([at(38, 34, 8), at(30, 42, 6), at(42, 30, 5), at(34, 38, 11)], 1.3),
    ...dots([at(36, 36, 5)], 0.8),
    ...[
      [9, 19.6],
      [15, 16.2],
      [21, 12.8],
      [27, 9.4],
    ].map(([z, r]) =>
      line([
        at(28 + r! * 0.707 + 0.5, 28 - r! * 0.707 + 0.5, z!),
        at(28 + r! * 0.707 + 3, 28 - r! * 0.707 + 3, z!),
      ]),
    ),
    ...drum(49, 48, 3, 4, 4, 6),
    ...block(4, 45, 3, 7, 6, 3),
    line([at(49, 48, 9), at(49, 48, 14), at(40, 40, 14)]),
  ],
  // Saw-tooth sheds beside one towering stack: the chimney.
  coders: () => {
    const [sx, sy] = at(46, 12, 62);
    return [
      ...pad(),
      ...drum(46, 12, 3, 8, 6, 52, null),
      band(46, 12, 20, 7.3),
      band(46, 12, 38, 6.5),
      ...drum(46, 12, 55, 7.5, 7.5, 2, DARK),
      ...(
        [
          [sx + 3, sy - 4, 4],
          [sx + 11, sy - 12, 5.5],
          [sx + 22, sy - 19, 7],
        ] as const
      ).map(
        ([cx, cy, r]): Shape => ({
          tag: "circle",
          attrs: { cx, cy, r, fill: "none", stroke: BRIGHT },
        }),
      ),
      ...block(4, 22, 3, 39, 28, 11, { top: DARK }),
      ...tooth(4, 22, 14, 13, 28, 8),
      ...tooth(17, 22, 14, 13, 28, 8),
      ...tooth(30, 22, 14, 13, 28, 8),
      ...speckLeft(50, [8, 14, 20, 26, 32], 8),
      ...speckRight(43, [26, 32, 38, 44], 8),
      ...block(45, 30, 3, 4, 16, 2),
      ...block(44, 46, 3, 8, 8, 5, { w2: 0, d2: 0, right: BRIGHT }),
    ];
  },
  // A ring stood on end on its handle: the magnifying glass.
  reviewer: () => {
    const glint: P[] = [];
    for (let t = 110; t <= 170; t += 10)
      glint.push(
        at(28 + 9 * Math.cos(rad(t)), 30.5, 42 + 9 * Math.sin(rad(t))),
      );
    return [
      ...pad(),
      ...block(13, 19, 3, 30, 18, 5),
      ...speckLeft(37, [17, 22, 34, 39], 5.5),
      ...speckRight(43, [23, 28, 33], 5.5),
      ...block(25.5, 25.5, 8, 5, 5, 15),
      poly(hoop(28, 25.5, 42, 19), DARK),
      poly(hoop(28, 30.5, 42, 19), BRIGHT),
      poly(hoop(28, 30.5, 42, 14), DARK),
      line(glint, 2),
      ...block(4, 44, 3, 6, 6, 4),
      ...block(46, 43, 3, 6, 5, 6),
      ...dots([at(28, 28, 62)], 1.6),
    ];
  },
  // An anthill with its crater.
  colony: () => {
    const [hx, hy] = at(28, 28, 27);
    return [
      ...pad(),
      ...drum(28, 28, 3, 25, 8, 24, DARK),
      band(28, 28, 10, 21),
      band(28, 28, 17, 16.5),
      band(28, 28, 23, 12),
      { tag: "ellipse", attrs: { cx: hx, cy: hy, rx: 6, ry: 3, fill: HOLE } },
      ...drum(48, 48, 3, 6, 2.5, 6, DARK),
      ...drum(7, 46, 3, 4, 2, 4, DARK),
      ...dots(
        [
          at(40, 50, 3),
          at(18, 50, 3),
          at(50, 36, 3),
          at(34, 52, 3),
          at(52, 42, 3),
        ],
        1,
      ),
      line([at(46, 10, 3), at(46, 10, 30)]),
      poly([at(46, 10, 30), at(46, 18, 26.5), at(46, 10, 23)], BRIGHT),
    ];
  },
  // A heap of white nutrient balls.
  pile: () => [
    ...pad(),
    ...(
      [
        [
          9,
          [13, 13],
          [28, 13],
          [13, 28],
          [43, 13],
          [28, 28],
          [13, 43],
          [43, 28],
          [28, 43],
          [43, 43],
        ],
        [20, [20, 20], [35, 20], [20, 35], [35, 35]],
        [31, [27.5, 27.5]],
      ] as const
    ).flatMap(([z, ...spots]) => spots.flatMap(([x, y]) => ball(x, y, z))),
  ],
};

/** A crane over a crate: the tower, the jib, the hook. Ship is the one drawn here by hand. */
const ship = (): Shape[] => [
  ...pad(),
  ...block(8, 20, 3, 14, 14, 4),
  ...block(12, 24, 7, 6, 6, 44),
  ...speckLeft(30, [13, 15], 18),
  ...speckLeft(30, [13, 15], 30),
  ...speckLeft(30, [13, 15], 42),
  ...block(6, 25, 51, 46, 4, 3),
  ...block(4, 23, 49, 8, 8, 5, { top: DARK }),
  line([at(44, 27, 51), at(44, 27, 24)]),
  ...block(37, 20, 12, 14, 14, 12),
  ...speckLeft(34, [40, 44, 48], 18),
  ...speckRight(51, [23, 27, 31], 18),
  ...block(36, 44, 3, 8, 6, 4),
  ...block(46, 42, 3, 6, 6, 3),
  ...dots([at(15, 27, 56)], 1.6),
];

const drawn = new Map<ArtKind, Shape[]>();

/** The shapes that draw a building, back to front. */
export function artFor(kind: ArtKind): Shape[] {
  let shapes = drawn.get(kind);
  if (!shapes) {
    shapes =
      DRAW[kind]?.() ??
      (kind === "ship"
        ? ship()
        : [...pad(), ...MORE_ART[kind as keyof typeof MORE_ART]]);
    drawn.set(kind, shapes);
  }
  return shapes;
}
