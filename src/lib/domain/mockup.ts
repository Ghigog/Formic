import { z } from "zod";

/**
 * A mockup an agent builds to show the person a visual choice: one HTML file
 * holding both the desktop and the phone view. It is stored as an attachment
 * and shown in the card's chat by a marker message.
 *
 * No server imports: the chat renders it and the agents make it.
 */

/** The most HTML a mockup may hold, in characters. */
export const MAX_MOCKUP_HTML = 200_000;

export const MOCKUP_FIDELITIES = ["lo-fi", "hi-fi"] as const;
export type MockupFidelity = (typeof MOCKUP_FIDELITIES)[number];

export const mockupSchema = z.object({
  fidelity: z.enum(MOCKUP_FIDELITIES).describe("lo-fi: boxes and labels. hi-fi: the project's own look."),
  html: z
    .string()
    .min(1)
    .max(MAX_MOCKUP_HTML)
    .describe("One self-contained HTML file showing both the desktop and the phone view."),
});
export type Mockup = z.infer<typeof mockupSchema>;

const MARKER = /^\[mockup:(\S+) (lo-fi|hi-fi)\]$/;

/** The chat message that shows the mockup stored as this attachment. */
export function mockupMarker(attachmentId: string, fidelity: MockupFidelity): string {
  return `[mockup:${attachmentId} ${fidelity}]`;
}

/** The attachment and fidelity a marker message names; null for any other message. */
export function parseMockupMarker(content: string | null | undefined): { attachmentId: string; fidelity: MockupFidelity } | null {
  const m = content ? MARKER.exec(content.trim()) : null;
  return m ? { attachmentId: m[1]!, fidelity: m[2] as MockupFidelity } : null;
}
