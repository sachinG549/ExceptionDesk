import { z } from "zod";
import { emptyOverlay, type Overlay } from "./view";

const Decision = z.object({ decision: z.enum(["approve", "reject"]), note: z.string().max(500).optional(), at: z.string() });
const Loose = z.object({
  anchor: z.string().optional(),
  extraA: z.array(z.any()).max(300).default([]),
  extraB: z.array(z.any()).max(300).default([]),
  decisions: z.record(z.string(), Decision).default({}),
  ai: z.record(z.string(), z.any()).default({}),
});

/** Parse an overlay sent by the browser; anything malformed degrades to an empty overlay. */
export function parseOverlay(input: unknown): Overlay {
  const r = Loose.safeParse(input);
  if (!r.success) return emptyOverlay();
  const o = r.data;
  const anchor = o.anchor && !isNaN(Date.parse(o.anchor)) ? new Date(o.anchor).toISOString() : undefined;
  return { anchor, extraA: o.extraA, extraB: o.extraB, decisions: o.decisions, ai: o.ai as Overlay["ai"] };
}
