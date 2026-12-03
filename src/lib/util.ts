import { createHash } from "node:crypto";

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const sha = (s: string, n = 12) => createHash("sha1").update(s).digest("hex").slice(0, n);
export const round2 = (n: number) => Math.round(n * 100) / 100;
export const hoursBetween = (a: string | Date, b: string | Date) =>
  (new Date(b).getTime() - new Date(a).getTime()) / 3_600_000;

/** Floor a date to a multiple of `hours` in UTC so cold starts agree on the same dataset. */
export function floorToHours(d: Date, hours: number): Date {
  const ms = hours * 3_600_000;
  return new Date(Math.floor(d.getTime() / ms) * ms);
}

/** Rate card shared by the generator (to create invoices) and reconciliation. */
export const RATE_CARD = {
  STANDARD: { base: 4.5, perKg: 1.2, promisedDays: 5 },
  EXPRESS: { base: 9, perKg: 2.0, promisedDays: 2 },
  allowedSurcharges: { FUEL: 0.1 }, // FUEL up to 10% of freight; anything else is unauthorized
} as const;

export const billableWeight = (kg: number) => Math.max(0.5, Math.ceil(kg * 2) / 2);
export const expectedFreight = (service: "STANDARD" | "EXPRESS", kg: number) =>
  round2(RATE_CARD[service].base + RATE_CARD[service].perKg * billableWeight(kg));
