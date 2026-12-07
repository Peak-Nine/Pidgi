/**
 * Buyers Peak Nine watches closely. A watched notice is always scored (it jumps the
 * per-run cap), passes the keyword filter on a service-like title alone, and shows in the
 * digest unless the scorer rates it below WATCH_MIN_SCORE. Supplies, works and
 * nationals-only roles are still dropped.
 *
 * Default: UNDP India (asked for on 6 Dec 2026). UNDP India notices already arrive through
 * the official UNDP procurement feed (sources/undp.ts); this makes sure they are not lost.
 *
 * SCOUT_WATCH replaces the list: "Label=buyer regex@country regex" entries, separated by ";",
 * e.g. "UNDP India=UNDP@India;GIZ Kenya=GIZ@Kenya". SCOUT_WATCH=off switches it off.
 */
import type { Opportunity } from "./types.js";

export interface Watch {
  label: string;
  buyer: RegExp;
  country: RegExp;
}

/** Watched items scored at least this much are posted, even when "weak" (under 40). */
export const WATCH_MIN_SCORE = 20;

export const DEFAULT_WATCH: Watch[] = [{ label: "UNDP India", buyer: /\bUNDP\b|United Nations Development Programme/i, country: /\bIndia\b/i }];

export function watchList(env = process.env): Watch[] {
  const raw = (env.SCOUT_WATCH || "").trim();
  if (!raw) return DEFAULT_WATCH;
  if (/^(off|0|none)$/i.test(raw)) return [];
  const out: Watch[] = [];
  for (const part of raw.split(";").map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^([^=]+)=([^@]+)@(.+)$/);
    if (!m) continue;
    try {
      out.push({ label: m[1].trim(), buyer: new RegExp(m[2].trim(), "i"), country: new RegExp(m[3].trim(), "i") });
    } catch {
      /* a bad pattern is skipped */
    }
  }
  return out;
}

/** The watch label for this notice, or null. Country can sit in the country field or the title ("... - UNDP - INDIA"). */
export function watchedAs(o: Opportunity, list = watchList()): string | null {
  for (const w of list) {
    const buyerText = `${o.buyer} ${o.title}`;
    const countryText = `${o.country} ${o.title}`;
    if (w.buyer.test(buyerText) && w.country.test(countryText)) return w.label;
  }
  return null;
}
