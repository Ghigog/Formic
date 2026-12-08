import type { Shape } from "./art";

/**
 * The buildings only the factory has, as drawn in the design mockup
 * (same pad, same two browns, same view as ./art.ts). Each list goes on
 * top of the pad.
 */
export const MORE_ART: Record<
  | "stakeholder"
  | "design"
  | "qa"
  | "evaluation"
  | "gate"
  | "playtest"
  | "summary",
  Shape[]
> = {
  stakeholder: [
    {
      tag: "polyline",
      attrs: {
        points: "102,80.0 102,49.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "102,49.0 95,55.5 102,55.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M52.0 71.0A24.0 12.0 0 0 0 100.0 71.0L100.0 68.0L52.0 68.0Z",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "ellipse",
      attrs: {
        cx: 76,
        cy: 68,
        rx: 24,
        ry: 12,
        fill: "#E2BE94",
        stroke: "#E2BE94",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M54.8 68.0A21.2 10.6 0 0 0 97.2 68.0L97.2 37.0L54.8 37.0Z",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points:
          "97.2,62.0 96.9,63.8 95.9,65.6 94.4,67.3 92.3,68.8 89.6,70.1 86.6,71.2 83.3,72.0 79.7,72.4 76.0,72.6 72.3,72.4 68.7,72.0 65.4,71.2 62.4,70.1 59.7,68.8 57.6,67.3 56.1,65.6 55.1,63.8 54.8,62.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points:
          "97.2,43.0 96.9,44.8 95.9,46.6 94.4,48.3 92.3,49.8 89.6,51.1 86.6,52.2 83.3,53.0 79.7,53.4 76.0,53.6 72.3,53.4 68.7,53.0 65.4,52.2 62.4,51.1 59.7,49.8 57.6,48.3 56.1,46.6 55.1,44.8 54.8,43.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points:
          "86.6,59.2 83.3,60.0 79.7,60.4 76.0,60.6 72.3,60.4 68.7,60.0 65.4,59.2",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 3.2,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    { tag: "circle", attrs: { cx: 96.5, cy: 42.7, r: 0.8, fill: "#E2BE94" } },
    { tag: "circle", attrs: { cx: 92.3, cy: 46.8, r: 0.8, fill: "#E2BE94" } },
    { tag: "circle", attrs: { cx: 85, cy: 49.6, r: 0.8, fill: "#E2BE94" } },
    { tag: "circle", attrs: { cx: 76, cy: 50.6, r: 0.8, fill: "#E2BE94" } },
    { tag: "circle", attrs: { cx: 67, cy: 49.6, r: 0.8, fill: "#E2BE94" } },
    { tag: "circle", attrs: { cx: 59.7, cy: 46.8, r: 0.8, fill: "#E2BE94" } },
    { tag: "circle", attrs: { cx: 55.5, cy: 42.7, r: 0.8, fill: "#E2BE94" } },
    {
      tag: "path",
      attrs: {
        d: "M52.0 37.0A24.0 12.0 0 0 0 100.0 37.0L100.0 34.0L52.0 34.0Z",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M52 34.0A24 20 0 0 1 100 34.0A24 12 0 0 1 52 34.0Z",
        fill: "#E2BE94",
        stroke: "#E2BE94",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "76,14.0 76,7.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    { tag: "circle", attrs: { cx: 76, cy: 6, r: 1.6, fill: "#E2BE94" } },
    {
      tag: "polygon",
      attrs: {
        points: "44,69.0 38,72.0 38.0,69.0 44.0,66.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "32,69.0 38,72.0 38.0,69.0 32.0,66.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "38.0,63.0 44.0,66.0 38.0,69.0 32.0,66.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "44,75.0 39,77.5 39.0,75.5 44.0,73.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "34,75.0 39,77.5 39.0,75.5 34.0,73.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "39.0,70.5 44.0,73.0 39.0,75.5 34.0,73.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "80,91.0 75,93.5 75.0,90.5 80.0,88.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "69,90.5 75,93.5 75.0,90.5 69.0,87.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "74.0,85.0 80.0,88.0 75.0,90.5 69.0,87.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "94.2,72.1 92.2,73.1",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "90.2,74.1 88.2,75.1",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
  ],
  design: [
    {
      tag: "polyline",
      attrs: {
        points: "96,61.0 79,26.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 2,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "62,61.0 59,62.5 59.0,52.5 62.0,51.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "56,61.0 59,62.5 59.0,52.5 56.0,51.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "59.0,49.5 62.0,51.0 59.0,52.5 56.0,51.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "99,79.5 96,81.0 96.0,71.0 99.0,69.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "93,79.5 96,81.0 96.0,71.0 93.0,69.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "96.0,68.0 99.0,69.5 96.0,71.0 93.0,69.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "104,72.0 101,73.5 101.0,37.5 104.0,36.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "51,48.5 101,73.5 101.0,37.5 51.0,12.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "54.0,11.0 104.0,36.0 101.0,37.5 51.0,12.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "101,75.5 97,77.5 97.0,75.5 101.0,73.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "47,52.5 97,77.5 97.0,75.5 47.0,50.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "51.0,48.5 101.0,73.5 97.0,75.5 47.0,50.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "54,47.0 98,69.0 98,39.0 54,17.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "59,41.5 65,38.5 71,48.5 77,45.5",
        fill: "none",
        stroke: "#5C4030",
        strokeWidth: 2,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "82,55.0 88,46.0 94,61.0 82,55.0",
        fill: "none",
        stroke: "#5C4030",
        strokeWidth: 2,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    { tag: "circle", attrs: { cx: 63, cy: 28.5, r: 3.5, fill: "#5C4030" } },
    {
      tag: "path",
      attrs: {
        d: "M37.8 72.0A4.2 2.1 0 0 0 46.2 72.0L46.2 67.0L37.8 67.0Z",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "ellipse",
      attrs: {
        cx: 42,
        cy: 67,
        rx: 4.2,
        ry: 2.1,
        fill: "#E2BE94",
        stroke: "#E2BE94",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M69.2 85.0A2.8 1.4 0 0 0 74.8 85.0L74.8 82.0L69.2 82.0Z",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "ellipse",
      attrs: {
        cx: 72,
        cy: 82,
        rx: 2.8,
        ry: 1.4,
        fill: "#E2BE94",
        stroke: "#E2BE94",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M77.2 87.0A2.8 1.4 0 0 0 82.8 87.0L82.8 84.0L77.2 84.0Z",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "ellipse",
      attrs: {
        cx: 80,
        cy: 84,
        rx: 2.8,
        ry: 1.4,
        fill: "#E2BE94",
        stroke: "#E2BE94",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "65,84.5 60,87.0 60.0,85.0 65.0,82.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "50,82.0 60,87.0 60.0,85.0 50.0,80.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "55.0,77.5 65.0,82.5 60.0,85.0 50.0,80.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
  ],
  qa: [
    {
      tag: "polygon",
      attrs: {
        points: "66,60.0 54,66.0 54.0,26.0 66.0,20.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "48,63.0 54,66.0 54.0,26.0 48.0,23.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "60.0,17.0 66.0,20.0 54.0,26.0 48.0,23.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "98,73.0 80,82.0 80.0,77.0 98.0,68.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "54,69.0 80,82.0 80.0,77.0 54.0,64.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "72.0,55.0 98.0,68.0 80.0,77.0 54.0,64.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "84,66.0 76,70.0 76.0,67.0 84.0,63.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "68,66.0 76,70.0 76.0,67.0 68.0,63.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "76.0,59.0 84.0,63.0 76.0,67.0 68.0,63.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "76,38.0 76,30.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 2,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "92,53.0 78,60.0 78.0,46.0 92.0,39.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "60,51.0 78,60.0 78.0,46.0 60.0,37.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "74.0,30.0 92.0,39.0 78.0,46.0 60.0,37.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "63,45.5 65,46.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "67,47.5 69,48.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "71,49.5 73,50.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "89,47.5 87,48.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "85,49.5 83,50.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "82,51.0 80,52.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "104,79.0 92,85.0 92.0,45.0 104.0,39.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "86,82.0 92,85.0 92.0,45.0 86.0,42.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "98.0,36.0 104.0,39.0 92.0,45.0 86.0,42.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "109,39.5 93,47.5 93.0,41.5 109.0,33.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "43,22.5 93,47.5 93.0,41.5 43.0,16.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "59.0,8.5 109.0,33.5 93.0,41.5 43.0,16.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "48,22.0 50,23.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "54,25.0 56,26.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "60,28.0 62,29.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "66,31.0 68,32.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "72,34.0 74,35.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "78,37.0 80,38.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "84,40.0 86,41.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "106,38.0 104,39.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "101,40.5 99,41.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "97,42.5 95,43.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    { tag: "circle", attrs: { cx: 51, cy: 29.5, r: 0.9, fill: "#E2BE94" } },
    { tag: "circle", attrs: { cx: 51, cy: 55.5, r: 0.9, fill: "#E2BE94" } },
    { tag: "circle", attrs: { cx: 89, cy: 48.5, r: 0.9, fill: "#E2BE94" } },
    { tag: "circle", attrs: { cx: 89, cy: 74.5, r: 0.9, fill: "#E2BE94" } },
    {
      tag: "polygon",
      attrs: {
        points: "40,71.0 35,73.5 35.0,70.5 40.0,68.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "29,70.5 35,73.5 35.0,70.5 29.0,67.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "34.0,65.0 40.0,68.0 35.0,70.5 29.0,67.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "81,91.5 76,94.0 76.0,92.0 81.0,89.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "71,91.5 76,94.0 76.0,92.0 71.0,89.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "76.0,87.0 81.0,89.5 76.0,92.0 71.0,89.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
  ],
  evaluation: [
    {
      tag: "polygon",
      attrs: {
        points: "98,71.0 76,82.0 76.0,79.0 98.0,68.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "54,71.0 76,82.0 76.0,79.0 54.0,68.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "76.0,57.0 98.0,68.0 76.0,79.0 54.0,68.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "54,18.0 46,39.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "54,18.0 62,43.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "54,18.0 50,45.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M41.3 43.0A12.7 6.35 0 0 0 66.7 43.0L66.7 41.5L41.3 41.5Z",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "ellipse",
      attrs: {
        cx: 54,
        cy: 41.5,
        rx: 12.7,
        ry: 6.35,
        fill: "#E2BE94",
        stroke: "#E2BE94",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "61,39.5 56,42.0 56.0,39.0 61.0,36.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "51,39.5 56,42.0 56.0,39.0 51.0,36.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "56.0,34.0 61.0,36.5 56.0,39.0 51.0,36.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "80,68.0 76,70.0 76.0,30.0 80.0,28.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "72,68.0 76,70.0 76.0,30.0 72.0,28.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "76.0,26.0 80.0,28.0 76.0,30.0 72.0,28.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "103.5,41.2 100.5,42.8 100.5,40.8 103.5,39.2",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "48.5,16.8 100.5,42.8 100.5,40.8 48.5,14.8",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "51.5,13.2 103.5,39.2 100.5,40.8 48.5,14.8",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "98,40.0 90,61.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "98,40.0 106,65.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "98,40.0 94,67.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M85.3 65.0A12.7 6.35 0 0 0 110.7 65.0L110.7 63.5L85.3 63.5Z",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "ellipse",
      attrs: {
        cx: 98,
        cy: 63.5,
        rx: 12.7,
        ry: 6.35,
        fill: "#E2BE94",
        stroke: "#E2BE94",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M93.8 63.5A4.2 2.1 0 0 0 102.2 63.5L102.2 60.5L93.8 60.5Z",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "ellipse",
      attrs: {
        cx: 98,
        cy: 60.5,
        rx: 4.2,
        ry: 2.1,
        fill: "#E2BE94",
        stroke: "#E2BE94",
      },
    },
    { tag: "circle", attrs: { cx: 76, cy: 24, r: 2.2, fill: "#E2BE94" } },
    {
      tag: "polyline",
      attrs: {
        points: "58,71.5 60,72.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "63,74.0 65,75.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "68,76.5 70,77.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "94,71.5 92,72.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "89,74.0 87,75.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "84,76.5 82,77.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "80,91.0 75,93.5 75.0,90.5 80.0,88.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "69,90.5 75,93.5 75.0,90.5 69.0,87.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "74.0,85.0 80.0,88.0 75.0,90.5 69.0,87.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "40,71.0 35,73.5 35.0,71.5 40.0,69.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "30,71.0 35,73.5 35.0,71.5 30.0,69.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "35.0,66.5 40.0,69.0 35.0,71.5 30.0,69.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
  ],
  gate: [
    {
      tag: "polygon",
      attrs: {
        points: "78,62.0 64,69.0 64.0,49.0 78.0,42.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "50,62.0 64,69.0 64.0,49.0 50.0,42.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "64.0,35.0 78.0,42.0 64.0,49.0 50.0,42.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "53,54.5 61,58.5 61,50.5 53,46.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "82,42.0 64,51.0 64.0,48.0 82.0,39.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "46,42.0 64,51.0 64.0,48.0 46.0,39.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "64.0,30.0 82.0,39.0 64.0,48.0 46.0,39.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "64,39.0 64,33.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    { tag: "circle", attrs: { cx: 64, cy: 32, r: 1.8, fill: "#E2BE94" } },
    {
      tag: "polygon",
      attrs: {
        points: "78,71.0 73,73.5 73.0,59.5 78.0,57.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "68,71.0 73,73.5 73.0,59.5 68.0,57.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "73.0,54.5 78.0,57.0 73.0,59.5 68.0,57.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "103,83.5 99,85.5 99.0,75.5 103.0,73.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "95,83.5 99,85.5 99.0,75.5 95.0,73.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "99.0,71.5 103.0,73.5 99.0,75.5 95.0,73.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "102.5,74.8 100.0,76.0 100.0,73.0 102.5,71.8",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "69.0,60.5 100.0,76.0 100.0,73.0 69.0,57.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "71.5,56.2 102.5,71.8 100.0,73.0 69.0,57.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: { points: "75,63.5 78,65.0 80,63.0 77,61.5", fill: "#5C4030" },
    },
    {
      tag: "polygon",
      attrs: { points: "82,67.0 85,68.5 87,66.5 84,65.0", fill: "#5C4030" },
    },
    {
      tag: "polygon",
      attrs: { points: "89,70.5 92,72.0 94,70.0 91,68.5", fill: "#5C4030" },
    },
    { tag: "circle", attrs: { cx: 73, cy: 55.5, r: 1.6, fill: "#E2BE94" } },
    {
      tag: "polyline",
      attrs: {
        points: "52,59.0 54,60.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "60,63.0 62,64.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "76,89.0 71,91.5 71.0,88.5 76.0,86.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "65,88.5 71,91.5 71.0,88.5 65.0,85.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "70.0,83.0 76.0,86.0 71.0,88.5 65.0,85.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "45,71.5 40,74.0 40.0,72.0 45.0,69.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "35,71.5 40,74.0 40.0,72.0 35.0,69.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "40.0,67.0 45.0,69.5 40.0,72.0 35.0,69.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M107.8 73.0A4.2 2.1 0 0 0 116.2 73.0L116.2 68.0L107.8 68.0Z",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "ellipse",
      attrs: {
        cx: 112,
        cy: 68,
        rx: 4.2,
        ry: 2.1,
        fill: "#E2BE94",
        stroke: "#E2BE94",
      },
    },
  ],
  playtest: [
    {
      tag: "polygon",
      attrs: {
        points: "104,70.0 84,80.0 84.0,63.0 104.0,53.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "58,67.0 84,80.0 84.0,63.0 58.0,50.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "78.0,40.0 104.0,53.0 84.0,63.0 58.0,50.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "84,67.0 78,70.0 78.0,66.0 84.0,63.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "52,57.0 78,70.0 78.0,66.0 52.0,53.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "58.0,50.0 84.0,63.0 78.0,66.0 52.0,53.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "104,53.0 84,63.0 84.0,41.0 104.0,31.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "58,50.0 84,63.0 84.0,41.0 58.0,28.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "78.0,18.0 104.0,31.0 84.0,41.0 58.0,28.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "62,48.0 80,57.0 80,43.0 62,34.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "65,46.5 69,44.5 73,49.5 77,45.5",
        fill: "none",
        stroke: "#5C4030",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "106,31.0 84,42.0 84.0,37.0 106.0,26.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "56,28.0 84,42.0 84.0,37.0 56.0,23.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "78.0,12.0 106.0,26.0 84.0,37.0 56.0,23.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "60,27.5 62,28.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "65,30.0 67,31.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "70,32.5 72,33.5",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "75,35.0 77,36.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "79,37.0 81,38.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "62,55.0 62,50.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.5,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    { tag: "circle", attrs: { cx: 62, cy: 49, r: 1.8, fill: "#E2BE94" } },
    { tag: "circle", attrs: { cx: 69, cy: 59, r: 1.2, fill: "#E2BE94" } },
    { tag: "circle", attrs: { cx: 73, cy: 61, r: 1.2, fill: "#E2BE94" } },
    {
      tag: "polyline",
      attrs: {
        points: "56,67.0 58,68.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "72,75.0 74,76.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M49.3 80.5A5.7 2.85 0 0 0 60.7 80.5L60.7 74.5L49.3 74.5Z",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "ellipse",
      attrs: {
        cx: 55,
        cy: 74.5,
        rx: 5.7,
        ry: 2.85,
        fill: "#E2BE94",
        stroke: "#E2BE94",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "83,90.5 78,93.0 78.0,90.0 83.0,87.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "73,90.5 78,93.0 78.0,90.0 73.0,87.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "78.0,85.0 83.0,87.5 78.0,90.0 73.0,87.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "41,70.5 36,73.0 36.0,71.0 41.0,68.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "31,70.5 36,73.0 36.0,71.0 31.0,68.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "36.0,66.0 41.0,68.5 36.0,71.0 31.0,68.5",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
  ],
  summary: [
    {
      tag: "polygon",
      attrs: {
        points: "122,72.0 100,52.0 78,94.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "52,28.0 100,52.0 78,94.0 30,70.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "53.1,35.5 93.1,55.5",
        fill: "none",
        stroke: "#5C4030",
        strokeWidth: 3.2,
        strokeLinecap: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "69.4,52.6 89.4,62.6",
        fill: "none",
        stroke: "#5C4030",
        strokeWidth: 1.2,
        strokeLinecap: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "67.6,56.0 87.6,66.0",
        fill: "none",
        stroke: "#5C4030",
        strokeWidth: 1.2,
        strokeLinecap: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "65.9,59.3 85.9,69.3",
        fill: "none",
        stroke: "#5C4030",
        strokeWidth: 1.2,
        strokeLinecap: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "64.1,62.7 84.1,72.7",
        fill: "none",
        stroke: "#5C4030",
        strokeWidth: 1.2,
        strokeLinecap: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "41.0,58.6 81.0,78.6",
        fill: "none",
        stroke: "#5C4030",
        strokeWidth: 1.2,
        strokeLinecap: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "39.3,61.9 79.3,81.9",
        fill: "none",
        stroke: "#5C4030",
        strokeWidth: 1.2,
        strokeLinecap: "round",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "37.5,65.3 69.5,81.3",
        fill: "none",
        stroke: "#5C4030",
        strokeWidth: 1.2,
        strokeLinecap: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "49.8,41.8 65.8,49.8 59.7,61.5 43.7,53.5",
        fill: "#5C4030",
      },
    },
    {
      tag: "polyline",
      attrs: {
        points: "52,28.0 100,52.0",
        fill: "none",
        stroke: "#E2BE94",
        strokeWidth: 1.5,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "78,94.0 74,96.0 74.0,94.0 78.0,92.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "66,92.0 74,96.0 74.0,94.0 66.0,90.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "70.0,88.0 78.0,92.0 74.0,94.0 66.0,90.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "33,73.5 30,75.0 30.0,73.0 33.0,71.5",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "24,72.0 30,75.0 30.0,73.0 24.0,70.0",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "polygon",
      attrs: {
        points: "27.0,68.5 33.0,71.5 30.0,73.0 24.0,70.0",
        fill: "#E2BE94",
        stroke: "#E2BE94",
        strokeWidth: 1,
        strokeLinejoin: "round",
      },
    },
    {
      tag: "path",
      attrs: {
        d: "M69.9 92.0A2.1 1.05 0 0 0 74.1 92.0L74.1 90.0L69.9 90.0Z",
        fill: "#5C4030",
        stroke: "#E2BE94",
        strokeLinejoin: "round",
      },
    },
    {
      tag: "ellipse",
      attrs: {
        cx: 72,
        cy: 90,
        rx: 2.1,
        ry: 1.05,
        fill: "#E2BE94",
        stroke: "#E2BE94",
      },
    },
  ],
};
