/**
 * Money stays with the founders. Budgets, prices, rates, revenue, costs and margins are only for
 * the people in FINANCE_VIEWERS (default Niels and Jonas), and only in their DM with Pidgi.
 * Everything else (channel answers, Notion cards and pages, Slack posts, calendar invites, task
 * texts in Teamleader) stays free of amounts. Enforced in code, so the model can't talk past it:
 *
 *   - Teamleader money tools (deals, quotations, invoices, ...) are refused outside a founder DM.
 *   - Money fields are stripped from every other tool result outside a founder DM.
 *   - Amounts are blanked from the final answer outside a founder DM.
 *   - Writes to shared places that contain an amount are refused, also for the founders.
 */

const DEFAULT_VIEWERS = ["niels@peaknine.studio", "jonas@peaknine.studio"];

export function financeViewers(): string[] {
  const raw = process.env.FINANCE_VIEWERS;
  const list = raw ? raw.split(",") : DEFAULT_VIEWERS;
  return list.map((e) => e.trim().toLowerCase()).filter(Boolean);
}

export function isFinanceViewer(email: string | null | undefined): boolean {
  return !!email && financeViewers().includes(email.trim().toLowerCase());
}

/** Slack DM channel ids start with "D". */
export function mayDiscussMoney(email: string | null | undefined, channel: string | null | undefined): boolean {
  return isFinanceViewer(email) && !!channel && /^D/.test(channel);
}

// ── Spotting amounts ─────────────────────────────────────────────────────────

const NUM = String.raw`\d[\d.,' ]*\d|\d`;
/** Hours, days and the like are planning, not money. */
const NOT_TIME = String.raw`(?![\d.,])(?!\s?(?:h|u|uur|uren|hrs?|hours?|d|days?|dag|dagen|weeks?|weken|min|minutes?|minuten|months?|maanden|people|persons?|mensen|tasks?|taken)\b)`;
const AMOUNT = new RegExp(
  [
    String.raw`[€$£]\s?(?:${NUM})(?:\s?(?:k|K|m|M|mio|miljoen|million)\b)?`, // €950, € 1.500, €10k
    String.raw`(?:${NUM})\s?(?:k|K)?\s?(?:€|EUR\b|eur\b|euro(?:s)?\b|USD\b|GBP\b)`, // 950 euro, 1.500 EUR, 10k€
    String.raw`\b(?:EUR|USD|GBP)\s?(?:${NUM})`, // EUR 950
  ].join("|"),
  "g"
);
// "rate of 95", "dagtarief 950", "margin 40%", "40% marge", "budget: 12000"
const KEYWORD_FIGURE = new RegExp(
  String.raw`\b(?:budget(?:s|ten)?|rates?|tarie(?:f|ven)|uurtarief|dagtarief|day ?rate|hourly ?rate|marg(?:in|e)s?|omzet|revenue|price|prijs|kost(?:en|prijs)?|cost(?:s)?)\b[^.\n]{0,25}?(?!20\d\d\b)(?:${NUM})${NOT_TIME}\s?%?` +
    "|" +
    String.raw`(?:${NUM})\s?%\s?(?:marg(?:in|e)|of (?:the )?(?:budget|revenue|price))`,
  "gi"
);

export function containsMoney(text: string): boolean {
  const t = String(text || "");
  AMOUNT.lastIndex = 0;
  KEYWORD_FIGURE.lastIndex = 0;
  return AMOUNT.test(t) || KEYWORD_FIGURE.test(t);
}

/** Blank out amounts: "€ (hidden)". Words around them stay. */
export function redactMoney(text: string): string {
  return String(text || "")
    .replace(AMOUNT, "€ (hidden)")
    .replace(KEYWORD_FIGURE, (m) => m.replace(new RegExp(String.raw`(?:${NUM})\s?%?$`), "(hidden)"));
}

// ── Tools ────────────────────────────────────────────────────────────────────

/** Teamleader tools that are about money as a whole: refused outside a founder DM. */
const MONEY_TOOL = /^teamleader_.*(deal|quotation|invoice|credit_?note|subscription|product|price|payment|expense|budget|margin|rate|cost|bookkeep|account_?ing|tax)/i;
export function isMoneyTool(name: string): boolean {
  return MONEY_TOOL.test(name);
}

/** Field names that hold money, split on _ so "created_at" never counts as "rate". */
const MONEY_KEY = new Set([
  "budget", "budgets", "price", "prices", "pricing", "rate", "rates", "revenue", "margin", "margins",
  "cost", "costs", "discount", "discounts", "invoice", "invoices", "invoiced", "invoicable", "invoiceable",
  "payment", "payments", "tariff", "tariffs", "currency", "billing", "purchase", "selling", "unit_price",
]);
function moneyKey(key: string): boolean {
  const k = key.toLowerCase();
  // "total", "value" and "amount" are left alone (durations use them); money objects carry a currency.
  return key.split(/[_\-\s]+|(?=[A-Z])/).some((p) => MONEY_KEY.has(p.toLowerCase())) || MONEY_KEY.has(k);
}

/** Drop money from a tool result: {amount,currency} objects, and fields named like money. */
export function stripMoneyFields(value: any): any {
  if (Array.isArray(value)) return value.map(stripMoneyFields);
  if (value && typeof value === "object") {
    if ("currency" in value) return "(hidden)";
    const out: any = {};
    for (const [k, v] of Object.entries(value)) {
      if (moneyKey(k)) continue;
      out[k] = stripMoneyFields(v);
    }
    return out;
  }
  if (typeof value === "string" && containsMoney(value)) return redactMoney(value);
  return value;
}

/** Same, for a tool result that came back as text (usually JSON). */
export function stripMoneyText(text: string): string {
  try {
    return JSON.stringify(stripMoneyFields(JSON.parse(text)));
  } catch {
    return redactMoney(text);
  }
}

/** Tools that put text where the team can read it. */
const SHARED_WRITE = /^(notion_(create|append|update)|send_slack_message|create_slack_channel|add_slack_bookmarks|gcal_(create|update)_event|teamleader_.*(create|update|add|log|note|comment))/i;
/** In Teamleader only free-text fields count: budget fields on a project are where money belongs. */
const TL_TEXT_KEY = /^(title|name|description|note|notes|content|text|remarks|summary|body)$/i;

function strings(value: any, keyOk: (k: string) => boolean, parentOk = true, out: string[] = []): string[] {
  if (typeof value === "string") {
    if (parentOk) out.push(value);
  } else if (Array.isArray(value)) {
    for (const v of value) strings(v, keyOk, parentOk, out);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) strings(v, keyOk, keyOk(k), out);
  }
  return out;
}

/** A reason to refuse this write, or null. Applies to everyone, founders included. */
export function sharedWriteProblem(name: string, input: any): string | null {
  if (!SHARED_WRITE.test(name)) return null;
  const isTl = name.startsWith("teamleader_");
  const texts = strings(input, (k) => (isTl ? TL_TEXT_KEY.test(k) : true), !isTl);
  if (texts.some(containsMoney)) {
    return "this would put a budget, price, rate or other amount where the team can read it. Leave the figure out (say \"see Teamleader\" or describe it without the number) and try again.";
  }
  return null;
}
