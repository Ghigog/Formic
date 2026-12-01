/**
 * Whether a column shows as a slim rail. Manual (the person's own "Collapse
 * column") wins everywhere in the tablet band; auto folds an empty column
 * until it is tapped open for the visit.
 */
export function columnFold(c: {
  tablet: boolean;
  empty: boolean;
  tapped: boolean;
  manual: boolean;
}): "manual" | "auto" | null {
  if (!c.tablet) return null;
  if (c.manual) return "manual";
  return c.empty && !c.tapped ? "auto" : null;
}
