/**
 * Pidgi's modes: one hashtag and one emoji each, only at the start of a message (right after
 * @Pidgi), so "this is going great 🚀" halfway a sentence never launches a project.
 *
 *   Ask (default)  no tag          questions about planning, calendars, projects
 *   Plan           #plan    🗓️     scope and plan a project; nothing is written until "push the plan"
 *   Coach          #coach   🧭     one-on-one about your own planning; writes nothing
 *   Task           #task    📌     a card for a Notion board
 *   GTD            #gtd     🎙️     follow-ups from a meeting recording (plain "GTD" still works)
 *   Launch         #launch  🚀     deal won → Teamleader project
 *   Overview       #help    ❓     this list (also "what can you do", "help", "modes")
 *   Leave a mode   #done
 *
 * Plan and Coach stick to their thread (or the DM) until #done, another mode, or 12 hours of quiet.
 * The others act on one message.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import path from "path";
import os from "os";

export type ModeKey = "plan" | "coach" | "task" | "gtd" | "launch";
export type Control = "help" | "done";

export interface ModeDef {
  key: ModeKey;
  tag: string;
  emoji: string;
  /** Slack sends emoji as :shortcodes: in message text; typed unicode stays unicode. */
  shortcodes: string[];
  name: string;
  what: string;
  sticky: boolean;
}

export const MODES: ModeDef[] = [
  { key: "plan", tag: "#plan", emoji: "🗓️", shortcodes: [":spiral_calendar_pad:", ":calendar_spiral:"], name: "Plan", what: "Scope and plan a project with me. I keep one draft plan in the thread and write nothing until you say *push the plan*.", sticky: true },
  { key: "coach", tag: "#coach", emoji: "🧭", shortcodes: [":compass:"], name: "Coach", what: "A one-on-one about your own planning: what's on your plate, what's at risk, what comes next. I only look, I don't change anything.", sticky: true },
  { key: "task", tag: "#task", emoji: "📌", shortcodes: [":pushpin:"], name: "Task", what: "Turn this (or the thread above) into a card for a Notion board.", sticky: false },
  { key: "gtd", tag: "#gtd", emoji: "🎙️", shortcodes: [":studio_microphone:"], name: "GTD", what: "Follow-ups from your latest meeting recording, as one overview to tick. Only in our DM.", sticky: false },
  { key: "launch", tag: "#launch", emoji: "🚀", shortcodes: [":rocket:"], name: "Launch", what: "A won deal becomes a Teamleader project, from the offer. You check the card before anything is created.", sticky: false },
];

const HELP_TAG = "#help";
const HELP_EMOJI = ["❓", ":question:", "❔", ":grey_question:"];
const NATURAL_HELP = /^(help|hulp|modes?|commands?|what can you do\??|wat kan je( allemaal)?( doen)?\??|how do i use (you|pidgi)\??|hoe werk je\??)[.!?]*$/i;

const strip = (text: string) => String(text || "").replace(/<@[A-Z0-9]+>/g, "").trim();
/** Leading punctuation people put after the mention: "@Pidgi - #plan", "@Pidgi: 📌". */
const lead = (t: string) => t.replace(/^(?:[\s\-–—,.]|:(?![a-z0-9_+-]+:))+/i, "");
const VS16 = /️/g;

/**
 * The mode (or control) a message starts with, and the rest of the message.
 * Matches only at the very start, after the mention.
 */
export function parseMode(text: string): { mode: ModeKey | Control | null; rest: string } {
  const t = lead(strip(text));
  const low = t.toLowerCase();
  const startsWithToken = (token: string) => {
    const tok = token.toLowerCase();
    if (!low.startsWith(tok)) return false;
    const next = low.charAt(tok.length);
    return !next || !/[a-z0-9_]/.test(next);
  };
  const cut = (token: string) => lead(t.slice(token.length));
  // Slack may turn "#plan" into a channel link when a channel by that name exists: <#C123|plan>.
  const chan = /^<#[A-Z0-9]+\|([a-z0-9_-]+)>/i.exec(t);
  if (chan) {
    const name = chan[1].toLowerCase();
    const m = MODES.find((x) => x.tag.slice(1) === name);
    if (m) return { mode: m.key, rest: lead(t.slice(chan[0].length)) };
    if (name === "help") return { mode: "help", rest: lead(t.slice(chan[0].length)) };
    if (name === "done") return { mode: "done", rest: lead(t.slice(chan[0].length)) };
  }
  if (startsWithToken(HELP_TAG)) return { mode: "help", rest: cut(HELP_TAG) };
  if (startsWithToken("#done")) return { mode: "done", rest: cut("#done") };
  for (const m of MODES) {
    if (startsWithToken(m.tag)) return { mode: m.key, rest: cut(m.tag) };
    for (const sc of m.shortcodes) if (low.startsWith(sc)) return { mode: m.key, rest: cut(sc) };
    const bare = m.emoji.replace(VS16, "");
    if (t.replace(VS16, "").startsWith(bare)) return { mode: m.key, rest: lead(t.replace(VS16, "").slice(bare.length)) };
  }
  for (const h of HELP_EMOJI) if (t.startsWith(h)) return { mode: "help", rest: cut(h) };
  if (NATURAL_HELP.test(t)) return { mode: "help", rest: "" };
  return { mode: null, rest: t };
}

export function modeDef(key: ModeKey): ModeDef {
  return MODES.find((m) => m.key === key)!;
}

/** "push the plan" (and a few variants) ends the planning and lets Pidgi write. */
export function isPushPlan(text: string): boolean {
  return /\b(push|zet|stuur)\s+(the\s+|het\s+|de\s+)?(plan|planning)\b|\bpush\s+it\b|\bplan\s+(pushen|doorzetten)\b/i.test(strip(text));
}

/**
 * Without a mode: is this an explicit ask to put something on a board? Board cards no longer
 * appear just because "tasks" is in a sentence.
 */
export function isExplicitTaskRequest(text: string): boolean {
  const t = strip(text);
  if (/teamleader|reservation|reservering/i.test(t)) return false;
  const ADD = /(^|[^a-z])(turn|make|maak|zet|put|add|voeg|plaats|log|capture|noteer|schrijf)([^a-z]|$)/i;
  const TARGET = /(^|[^a-z])(tasks?|taak|taken|to-?dos?|todo's|action items?|actiepunt(en)?|talking points?|bespreekpunt(en)?|board|bord|backlog|touchdown|mothership|events?\s+list|evenement(en)?(lijst)?|lijst|agenda)([^a-z]|$)/i;
  // "task for Laura: ..." at the start of the message, not "the tasks for this project".
  const DIRECT = /^(new\s+|nieuwe\s+)?(task|taak|to-?do|talking point|bespreekpunt)\s+(for|voor)\s+\S/i;
  return (ADD.test(t) && TARGET.test(t)) || DIRECT.test(t);
}

/** The overview, per person: only the modes they can use, and nothing about budgets. */
export function overviewText(can: { gtd: boolean; launch: boolean }): string {
  const shown = MODES.filter((m) => (m.key === "gtd" ? can.gtd : m.key === "launch" ? can.launch : true));
  const rows = shown.map((m) => `${m.emoji}  \`${m.tag}\`  *${m.name}*: ${m.what}`);
  return [
    "*How to work with me* 🕊️",
    "Start your message with a hashtag or its emoji, right after tagging me. No tag means a normal question.",
    "",
    "💬  *Ask* (no tag): anything about planning, calendars, projects and capacity. I only change something after your go.",
    ...rows,
    "",
    "`#plan` and `#coach` stay on for the rest of the thread. `#done` switches them off, and so does another tag.",
    "`#help` or ❓ shows this list again.",
  ].join("\n");
}

/** What the model is told for the mode it's in. */
export function modeInstruction(key: ModeKey, push: boolean): string {
  switch (key) {
    case "plan":
      return push
        ? 'MODE: PLAN, and the person just said to push the plan. Show the final plan once more in a compact form, then write it: Teamleader tasks with hours, reservations, Notion items and meetings as the plan says, following all usual rules. Report exactly what was written.'
        : 'MODE: PLAN. Work with the person on ONE draft plan for this project in this thread: deliverables, tasks with hours, who, when, dependencies (what is needed from whom by when), and the critical path. For an existing project, start from get_project_hours (hours per task, planned, left) and keep every task within its hours; flag any task that would go over. Keep the whole draft up to date in every answer (short, structured). Do NOT create or change anything (no Teamleader, Notion, calendar or Slack writes, no board cards): the code blocks every write until they say "push the plan". Remind them of that phrase when the plan looks complete.';
    case "coach":
      return "MODE: COACH. A one-on-one with this person about THEIR OWN planning: what is on their plate, hours left per task, what is at risk on the critical path, what to do first, and how deep to go given the time available. Be warm, direct and concrete; ask one good question at a time. Read whatever you need, but change nothing: the code blocks every write in this mode. If they want to change something, tell them to start a message with #plan.";
    case "launch":
      return "MODE: LAUNCH. The person wants a won deal turned into a Teamleader project: follow the 'Deal won → Teamleader project' routine, using the attached offer when there is one.";
    default:
      return "";
  }
}

// ── Which mode a thread is in (Plan and Coach stick) ─────────────────────────

export const MODE_TTL_MS = 12 * 60 * 60 * 1000;

function file(): string {
  const base = process.env.PIDGI_DATA_DIR || (existsSync("/var/data") ? "/var/data" : os.tmpdir());
  try {
    mkdirSync(base, { recursive: true });
  } catch {
    /* ignore */
  }
  return path.join(base, "modes.json");
}

type Entry = { mode: ModeKey; at: number };
let cache: Record<string, Entry> | null = null;
function load(): Record<string, Entry> {
  if (cache) return cache;
  try {
    cache = JSON.parse(readFileSync(file(), "utf8"));
  } catch {
    cache = {};
  }
  return cache!;
}
function save(): void {
  try {
    writeFileSync(file(), JSON.stringify(cache || {}));
  } catch {
    /* memory still works until a restart */
  }
}

/** The key for "this conversation": a channel thread, a DM thread, or the DM itself. */
export const threadKey = (channel: string, threadTs?: string) => `${channel}:${threadTs || "-"}`;

export function stickyMode(key: string, now = Date.now()): ModeKey | null {
  const e = load()[key];
  if (!e) return null;
  if (now - e.at > MODE_TTL_MS) {
    delete load()[key];
    save();
    return null;
  }
  return e.mode;
}
export function setSticky(key: string, mode: ModeKey | null, now = Date.now()): void {
  const all = load();
  if (mode && modeDef(mode).sticky) all[key] = { mode, at: now };
  else delete all[key];
  // Keep the file small: drop expired entries.
  for (const [k, v] of Object.entries(all)) if (now - v.at > MODE_TTL_MS) delete all[k];
  save();
}
/** Activity in a sticky thread keeps the mode alive. */
export function touchSticky(key: string, now = Date.now()): void {
  const e = load()[key];
  if (e) {
    e.at = now;
    save();
  }
}
