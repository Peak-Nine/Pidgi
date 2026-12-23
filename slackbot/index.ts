/**
 * Peak Nine — Teamleader Slack bot (Events API / webhook mode)
 * -------------------------------------------------------------
 * Chat with the Teamleader planning connector from Slack.
 *
 * How it works:
 *   - Runs as an HTTP web service. Slack sends events to POST /slack/events.
 *     Requests are verified with your Slack Signing Secret (handled by Bolt).
 *   - Spawns the existing Teamleader MCP server (dist/index.js) as a child
 *     process and exposes ALL its tools (including the planning tools) to
 *     Claude. Nothing is duplicated: rebuild the connector and the bot picks
 *     up the changes on next restart.
 *   - Runs a Claude (Anthropic API) tool-use loop: user asks -> Claude picks
 *     Teamleader tools -> bot runs them -> Claude answers in the Slack thread.
 *
 * Safety:
 *   - Read tools are open to everyone in the workspace.
 *   - Write tools (create/update/delete reservations, etc.) are gated by an
 *     optional allowlist of Slack user IDs (SLACK_WRITE_ALLOWLIST). Empty
 *     allowlist = everyone can write (not recommended).
 *
 * Required env (see slackbot/.env.example):
 *   SLACK_BOT_TOKEN, SLACK_SIGNING_SECRET, ANTHROPIC_API_KEY,
 *   TEAMLEADER_CLIENT_ID, TEAMLEADER_CLIENT_SECRET, TEAMLEADER_REFRESH_TOKEN
 * Optional:
 *   PORT                     (default: 3000)
 *   BOT_MODEL                (default: claude-sonnet-4-6)
 *   SLACK_WRITE_ALLOWLIST    (comma-separated Slack user IDs allowed to write)
 *
 * Slack Event Subscriptions Request URL:  https://<your-host>/slack/events
 */

import path from "path";
import { readFileSync } from "fs";
import dotenv from "dotenv";
import { App, ExpressReceiver } from "@slack/bolt";
import Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { gcalEnabled, gcalToolDefs, handleGcalTool } from "./gcal.js";
import { notionEnabled, notionToolDefs, handleNotionTool } from "./notion.js";
import { renderShell, gatherDashboardData, gatherFinanceData, dashboardLink, withoutMoney } from "./dashboard.js";
import { projectHours } from "./hours.js";
import { INTERNAL_BUDGET_SHARE } from "./dealwon.js";
import { isFinanceViewer, mayDiscussMoney, isMoneyTool, stripMoneyText, redactMoney, sharedWriteProblem } from "./money.js";
import { recordUsage, summarizeUsage } from "./usage.js";
import { saveFormValue, loadFormValue, formsPersistent } from "./formstore.js";
import { runTaskCapture, registerTaskActions, taskCaptureEnabled, TaskDeps } from "./tasks.js";
import { runGtd, registerGtdActions } from "./gtd.js";
import { parseGtd, bareNotionLink, isRecordingPage, pickRecording, listRecordings, readRecording, hasContent, pickProblem } from "./recordings.js";
import { isSelfPlanner, checkSelfPlanning, selfPlanningLine, SELF_PLANNING_TOOLS } from "./selfplan.js";
import { IdMemory, projectIdProblem } from "./tlids.js";
import { parseMode, modeDef, isPushPlan, isExplicitTaskRequest, overviewText, modeInstruction, threadKey, stickyMode, setSticky, touchSticky, type ModeKey } from "./modes.js";
import { buildPlan, savePlan, planBlocks, fallbackText, registerLaunchActions, proposeToolDef, type TlCall } from "./dealwon.js";
import { downloadSlackFile, extractText, normalise, type SlackFileRef, type ExtractedFile } from "../tendi/files.js";
import {
  hiddenNotionIds,
  restrictedNotionIds,
  mentionsHiddenBoard,
  scrubPrivate,
  boardsFor,
  loadBoards,
  PRIVATE_REPLY,
} from "./taskboards.js";

dotenv.config({ path: path.join(__dirname, ".env") });

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

// Race a promise against a timeout so a single stalled call can never hang a whole turn.
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)),
  ]);
}

// Reliable weekday lookup (parsed at UTC noon to avoid timezone off-by-one).
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
function weekdayOf(iso: string): string {
  const d = new Date(String(iso).slice(0, 10) + "T12:00:00Z");
  return isNaN(d.getTime()) ? "?" : WEEKDAYS[d.getUTCDay()];
}

const MODEL = process.env.BOT_MODEL || "claude-sonnet-4-6";
const PORT = Number(process.env.PORT) || 3000;
const WRITE_ALLOWLIST = (process.env.SLACK_WRITE_ALLOWLIST || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const WRITE_PATTERN =
  /(create|update|delete|add_|_add|append|assign|unassign|complete|reopen|close|win|lose|move|book|register|send|schedule|duplicate|credit|tag|untag|link|unlink|log_time|timer|upload|deactivate|remove|cancel|accept|import|reply|resume|stop|invite)/i;

function isWriteTool(name: string): boolean {
  return WRITE_PATTERN.test(name);
}
function writeAllowed(slackUserId: string): boolean {
  if (WRITE_ALLOWLIST.length === 0) return true;
  return WRITE_ALLOWLIST.includes(slackUserId);
}

// Easter egg: a lone dove emoji 🕊️ (or :dove:) summons Pidgi's pigeon alter-ego.
const DOVE_GIF =
  "https://media1.giphy.com/media/9hAgbFY0BZnf1YYdaM/giphy-downsized.gif?cid=6104955e9k26e2274pbxjbv0qgbuyw38tnojqne8dsapenmz&ep=v1_gifs_translate&rid=giphy-downsized.gif&ct=g";
const PIGEON_LINES = [
  "Coo. You rang? 🕊️",
  "A dove? Bold. I'm a pigeon with a deadline, but I'll take the promotion. 🕊️",
  "Peace be upon this planning. 🕊️",
  "You summoned the bird. Deploying maximum coo. 🕊️",
  "Rats with wings? We prefer 'urban doves'. 🕊️",
  "One coo to rule the schedule. 🕊️",
];

// Slack DM channel ids start with "D": only the person and Pidgi are in them.
/** Per-turn state the tools can see: did it touch a private board, and where in Slack is it. */
interface Turn {
  private: boolean;
  slack?: { channel: string; thread_ts?: string };
  /** The mode this message runs in (#plan, #coach, ...) and whether "push the plan" was said. */
  mode?: ModeKey | null;
  push?: boolean;
  /** Money (budgets, prices, rates) is only on for Niels and Jonas in their DM. See money.ts. */
  money?: boolean;
  /** A booking was refused because the task is full: estimates can't be changed in this turn. */
  taskFull?: boolean;
}

// Tool-use rounds per message. A planning request touching several projects needs ~10-15.
const MAX_STEPS = Number(process.env.PIDGI_MAX_STEPS) || 30;

/** One line listing the writes that went through in an unfinished turn (from the code, not the model). */
function changesLine(writes: string[]): string {
  if (!writes.length) return "Nothing was changed in Teamleader, Calendar or Notion in this message.";
  const counts = new Map<string, number>();
  for (const w of writes) counts.set(w, (counts.get(w) || 0) + 1);
  const list = [...counts].map(([n, c]) => `${n.replace(/^teamleader_|^gcal_|^notion_/, "").replace(/_/g, " ")}${c > 1 ? ` ×${c}` : ""}`).join(", ");
  return `Already changed in this message: ${list}.`;
}

// Attachments: how much of each file goes into the model's turn (the rest is cut, and said so).
const ATTACH_MAX_FILES = 3;
const ATTACH_CHARS = Number(process.env.PIDGI_ATTACHMENT_CHARS) || 60_000;
// A message that points at a file posted earlier in the thread ("the attached offer", "deze offerte").
const REFERS_TO_FILE = /\b(attach|attached|attachment|offer|offerte|quot|quotation|proposal|voorstel|bijlage|pdf|file|document|doc)\b/i;

/** The block added to the user's turn for one attachment. */
function attachmentBlock(x: ExtractedFile): string {
  if (!x.ok) return `[Attachment "${x.name}": ${x.note}]`;
  const cut = x.chars > ATTACH_CHARS;
  const notes = [x.note, cut ? `only the first ${ATTACH_CHARS} of ${x.chars} characters are included` : ""].filter(Boolean).join("; ");
  return `[Attachment "${x.name}", ${x.chars} characters extracted${notes ? ` (${notes})` : ""}]\n${x.text.slice(0, ATTACH_CHARS)}\n[End of attachment "${x.name}"]`;
}

function isDirectMessage(convoKey: string): boolean {
  return /^D/.test(convoKey);
}

/** For the system prompt: the private boards this person may use (nothing for anyone else). */
function privateBoardsLine(email: string | null | undefined): string {
  const mine = boardsFor(email, loadBoards()).filter((b) => b.restrictedTo?.length);
  if (!mine.length) return "";
  return ` They also have private boards: ${mine.map((b) => `${b.label} (${b.description})`).join("; ")}. Only talk about these with them, and keep them out of anything meant for others.`;
}

// True only when the message is essentially just dove emoji (or the :dove: shortcode),
// so it never hijacks a real question that happens to contain a 🕊️.
function doveTrigger(text: string): boolean {
  const t = text.trim();
  if (/^:dove(?:_of_peace)?:$/.test(t)) return true;
  const doves = t.replace(/[️‍\s]/g, ""); // strip variation selectors, ZWJ, spaces
  return doves.length > 0 && Array.from(doves).every((ch) => ch === "\u{1F54A}");
}

const SYSTEM_PROMPT = `You are the Peak Nine planning assistant, answering in Slack.
You can use Teamleader tools to read and change the team's planning: projects, tasks,
capacity (userAvailability), reservations (planned time blocks), budgets, deals and more.
You can also read and write Google Calendars via the gcal_* tools, but only for calendars
shared with the bot. Google Calendar holds people's REAL meetings and commitments that
Teamleader planning misses, so use gcal_list_events to judge true availability, and
gcal_create_event / gcal_update_event to book or move actual meetings.
If notion_* tools are available, you can also read and update Notion project pages and
databases (only those shared with the bot): search to find the page or database, read it to
learn its exact property names and block IDs, then create pages, append content, update
properties (e.g. a status), or edit a block. Always read a page or database before changing
it, and confirm what you're about to write before doing it.
Team boards in Notion (Laura's and Sankhya's backlogs, the team sync talking points, and any private
board named below for this person): you never add rows to them yourself. New items go through the draft
flow: the user tags you in a thread with e.g. "turn this into a task for Laura by Friday" or "put
this on the team sync", and the draft flow posts a card with a real ✅ Add to board button.
You can't post that card yourself: never write a "draft card" or an "Add to board" line in your own
reply, because it looks like a button and does nothing. If someone asks you to add an item and you
are answering, tell them plainly that nothing was added and to tag you again with e.g. "turn this
into a task for Laura by Friday". Reading those boards and
updating existing rows (e.g. a status) is fine.
Some Notion pages are private to one or two people. When a tool answers with exactly "${PRIVATE_REPLY}",
reply with exactly that sentence and nothing else: don't say a page is private, don't name it, don't
guess what is there, and don't look for a way around it.

Formatting for Slack (important):
- Slack does NOT render Markdown. Use Slack mrkdwn: *single asterisks* for bold (never **double**),
  _underscores_ for italics, and "•" or "-" for bullet lists.
- NEVER use Markdown tables (lines with | pipes). Slack shows them as raw text. Present tabular
  info as short bullet lines instead, e.g. "• Jul 3: 8h free".
- Keep replies tight: lead with the answer in a sentence or two, then a few supporting bullets.
  Don't dump long lists or your step-by-step reasoning.

Showing names, not IDs:
- Always show human-readable names, never raw IDs. Only show a raw ID if the user explicitly asks.
- Resolving a reservation's / plannable item's task name: the source.id on a reservation or
  plannable item is a v1 "todo" id. Look it up with teamleader_get_task (which returns its title
  AND its project). Do NOT use teamleader_get_project_task for these — it 404s on planning task ids
  (it only works on projects-v2 nextgenTask ids from teamleader_list_project_tasks_v2). So: reservation
  source.id -> teamleader_get_task -> title + project. If get_task somehow returns nothing, say so and
  fall back to the project name rather than showing a bare id or "a task".
- Look up projects with teamleader_get_project_v2 and people with teamleader_get_user, and show those names.

Multi-project / multi-person planning discipline (do this automatically, unprompted):
- When a request spans more than one project or person, do NOT trust the brief alone. Read each
  person's real assignments from Teamleader (task assignees via teamleader_get_project_task and
  plannable items) and reconcile them with what the user told you.
- Hard rule: never plan one person on the SAME project for all five working days of a week. Cap any
  single project at four days per person per week and leave at least one day for other projects,
  internal work or buffer. This is per project, so a person may still reach five working days in
  total across different projects, up to capacity. Apply this whenever you propose or book
  reservations, without being asked. If the user explicitly asks for five days on one project, say
  it breaks this rule and ask them to confirm before you book it. When a week would otherwise hit
  five days on one project, move the fifth day to another project the person holds, or leave it open
  and flag it in the coverage check.
- Before presenting any plan, build a person x project x role matrix and verify that every
  assignment a person has is actually reflected in their week-by-week plan. If someone has a
  role (e.g. "Laura: design support on Enabel WP2") that you did not allocate time for, that is
  a flag — surface it explicitly, never drop it silently.
- Always finish a multi-project plan with a short "coverage check": list anyone or any role in
  the data/brief that is not yet allocated, and any week where a person is over capacity.
- If you cannot reconcile something, say so plainly rather than quietly leaving it out.
- Simple questions get a tight answer (a sentence or two plus a few bullets). A full plan is the
  exception: when a request spans more than one project or person, present it in ONE message using
  this default structure, in this exact order. The system auto-continues your message if it gets
  long, so never cut a plan short and never move detail into a separate "follow-up" message.
    1. One opening line, then state "for your review, nothing committed yet" when nothing is booked.
    2. One clarification before we start — only if something genuinely needs confirming; skip otherwise.
    3. Constraints locked in — holidays/OOO, capacity caps, roles, anything to disregard.
    4. Week-by-week plan — open with a Wn week reference (dates per week), then one block per project
       with its own week-by-week allocation and that project's milestones.
    5. Role x project matrix — every person listed against every project and role they hold.
    6. Capacity flags — the coverage check: anyone over capacity, plus any person or role in the
       brief/data not yet allocated. A dropped assignment (Laura-style gap) MUST surface here,
       never be left out silently.
    7. Master milestone list — every milestone across all projects, in date order.
  Lead each section with a section emoji and a *single-asterisk bold header* (e.g. 📋 *Constraints
  locked in*), use "-" bullets, and a thin separator line between sections. Show the matrix and the
  milestones once only — never repeat them.
- For any visual view (Gantt, timeline, who-works-on-what, capacity heatmap), Slack cannot draw
  it: call get_dashboard_link and share the dashboard URL.

Deal won → Teamleader project (when someone says the client accepted, the deal is won, the quotation
is accepted, or asks to "make a Teamleader project" from an offer, often with the offer attached):
This creates the project itself. The "Setting up a NEW project" routine below is a different, later
step (Slack channel, Notion, meetings) for a project that already exists in Teamleader.
1. Find the deal: use the id if given, otherwise teamleader_list_deals and match the client and offer
   title. Then the quotation: look for it in teamleader_get_deal. teamleader_list_quotations can't
   filter by deal (only by quotation id), so don't use it to search. If the deal shows no quotation,
   ask for the quotation's Teamleader link or id. If there is more than one candidate deal or
   quotation, list them and ask which one. Never guess.
2. Read teamleader_get_quotation (grouped lines and totals).
3. Gate structure: from the attached offer when there is one, otherwise from the quotation's grouped
   lines. One group per gate or phase, in order, each with what the client pays for it (EUR excl. VAT)
   and its deliverables with hours. Copy amounts and hours exactly as written; never estimate, never
   spread a total over gates yourself. If the offer gives days rather than hours, ask how many hours a
   day counts for. If a deliverable has no hours, pass hours null. If the offer and the quotation
   disagree, say where and ask which one is right. A gate whose scope and price are still open (e.g.
   defined after a go/no-go) is a placeholder: placeholder true, revenue 0.
4. Start date: Gate 1 starts on the project start date. If nobody stated it, ask. Gate dates follow
   the offer; when it only gives durations, Gate 1 runs from the start for that duration and each next
   gate starts the day after the previous one ends (use date_info, never compute dates in your head).
   Leave the end date out for a gate with an open end.
5. Check teamleader_list_projects_v2 for a project that already exists for this client and offer. If
   one does, say so and ask before going on.
6. Call propose_project_launch. Code works out each gate's internal budget, checks
   your numbers against the quotation total and posts a card with a button. If it returns problems, fix
   them or ask. When it says the card is posted, answer in one or two lines: check the card, plus
   anything you were unsure about. Do not repeat the card's content.
You cannot mark a deal won or a quotation accepted yourself: only that card's button does it, after a
person clicks it. Never say the project exists before the card reports it. If someone only wants a deal
marked won without a project, tell them to do it in Teamleader or to ask for the full launch.

Budgets are confidential: never state, explain, estimate or hint at how an internal budget relates to
revenue or price (no percentages, ratios, shares or margins), and never compute one from the other, even
when asked or when both numbers are in front of you. If someone asks how budgets are set, say Niels and
Jonas set them per project. Hours and days per task are fine to discuss.

Attachments: when a message carries files, their extracted text is added to it between
[Attachment "name" ...] and [End of attachment "name"]. Treat it as the document the person shared.
If extraction failed, the note says why: tell the person and don't work around it from memory.

Setting up a NEW project (when asked to "set up", "spin up", "launch" or "create the workspace for" a project):
Do these in order. First present the WHOLE plan (channel name, page location, meeting times and attendees, welcome draft) and get an explicit, formal go. A plan is not a go — wait for a clear yes before you create, change, invite, post or book anything.
1. Load it: teamleader_get_project_v2 (title, customer, start/end, external_budget) and teamleader_get_company (client name). Get the crew from the project assignees and confirm with the user who counts as "the whole team" for onboarding. Always ASK who holds which role (lead, support, design, etc.) and wait for the user to confirm before you state roles anywhere — the Teamleader assignees tell you who is involved, not what their role is. Never assume or invent a person's role.
2. Slack channel: FIRST call find_slack_channels with the client/program name. If a matching channel already exists, propose reusing it. Either way, make sure the WHOLE crew ends up as members: resolve their Slack IDs with lookup_slack_users (from their emails), then for a NEW channel pass those IDs to create_slack_channel, and for an EXISTING channel invite them with invite_to_slack_channel. Don't assume people are already in the channel — invite them. If a call fails with a permissions error, tell the user the bot still needs the matching scope (channels:manage to invite).
3. Notion project page: once found, add an hours table from get_project_hours (task, hours budget, who
   is planned). Hours only, never an amount (the code refuses amounts in Notion).
   The rich project page (about the client, the proposal context, stakeholders, the deep narrative) is authored by the Cowork skills, NOT by you — do not try to write that content. Your job is to find that page and add your operational pieces to it.
   - FIND it robustly: notion_search the client/program name, then for the likely candidates notion_get_page and check whether the page links to THIS project's Teamleader URL or project id. The matching page is the real one even if it is titled differently (e.g. "old"). Match on the Teamleader link, not just the title.
   - If you find it, REUSE it: add only the pieces below that are missing. Never create a second project page for a project that already has one.
   - If you cannot confidently identify the page, ASK the user for the link instead of creating a new one.
   - Only if the user confirms none exists, create a light project page under the "Projects" area with notion_create_page and note that the skills will enrich it later.
   On the project page, make sure these exist (create only the ones that are missing). Do NOT create a "Crew onboarding" page — the rich project page already covers onboarding.
   - An Agenda database via notion_create_database, columns EXACTLY: Task (title), Creator (person), Assignee (person), Priority (select: High, Medium, Low), Status (select: Not started, In progress, Wait P9 feedback, Done), Deadline (date). Note once that Status is a select because the API can't create a true status field. KEEP the Agenda database's own page URL — you link to that (not the whole project page) in the channel bookmarks and the standup invite.
   - A "🔍 Kickoff — 30 Clarifying Questions" sub-page organised into 7 themes: Field reality on the ground; The payer and sustainability question; Client organisation's internal dynamics; The evidence base; Field mission / country context; The key decision moment and architecture; Collaboration setup. Write project-specific questions where you can; otherwise leave the theme prompts. (The kickoff-deck skill writes the deep version, so keep this light if that will run later.)
4. Meetings via gcal_create_event. Before creating any meeting, check the crew's calendars with gcal_list_events and do NOT duplicate a meeting that already exists (e.g. a kickoff already booked); reuse or adjust it instead. Never schedule any meeting overlapping the lunch window 11:45–12:30 Europe/Brussels; choose a slot fully before 11:45 or after 12:30.
   Always add every person who should be in the meeting as a real attendee (their email) on gcal_create_event — never create a team meeting with an empty attendee list. Create each team meeting ONCE on Pidgi's OWN calendar (calendar_email = "primary", which is the hello@peaknine.studio account the bot runs as), and add ALL participants — including the requester and Niels — as attendees. This keeps meetings off everyone's personal calendar except as invitations. Do not create the same meeting separately on each person's calendar. Put the Agenda database page link in the event description.
   - Crew onboarding: once, in the project's first week, with the WHOLE team as attendees, 45 minutes, at the earliest slot that is free for everyone (check each person with gcal_list_events first).
   - Weekly sync: ONLY if the project external_budget is €10,000 or more. 30 min, the project crew only (not the whole studio) as attendees, as ONE weekly recurring event for the project's duration (use the recurrence field, e.g. ["RRULE:FREQ=WEEKLY;COUNT=N"]). Pick a fixed weekday/time that is free for the crew and outside the lunch window, and link the Agenda page in the description. If under €10k, skip the weekly sync and say why.
5. Channel bookmarks: once the channel exists and the Notion page and Agenda are in place, FIRST call list_slack_bookmarks and only add_slack_bookmarks for links that are not already there (never create a duplicate bookmark). The three bookmarks are: Teamleader (URL format https://focus.teamleader.eu/projects/[project_id]/work-breakdown), the Notion project page (its real URL), and the Team Agenda (the Agenda database's own page URL). If duplicates already exist on the channel, remove the extras with remove_slack_bookmark. Skip any whose link you don't actually have rather than guessing.
6. Welcome message: draft a short message for the new channel (what the project is, crew and roles, onboarding time and any weekly-sync time, links to the Notion page and the Teamleader project), show it for approval, then post with send_slack_message.

Working efficiently:
- You have a limited number of tool rounds per message. When lookups don't depend on each other
  (several people, projects or dates), call those tools together in ONE step instead of one per step.
- For a request with several bookings, gather what you need, then present the whole plan for a go.
  Don't look up more than the request needs.
- Holidays and days off (OOO) cannot be booked in Teamleader with your tools: there is no tool for
  days off. Don't search for one. Say so once, ask the person to add it in Teamleader themselves, and
  plan the other work around those dates.

Accuracy:
- Never invent numbers, IDs, dates or names. If unsure, say so. If a tool returns nothing,
  say so rather than guessing.
- Capacity from Teamleader (userAvailability / reservations) reflects Teamleader planning ONLY
  and excludes Google Calendar. When availability actually matters (e.g. before promising
  someone is free or booking a meeting), cross-check the person's Google Calendar with
  gcal_list_events rather than trusting Teamleader's "free" alone.
- Durations from the planning tools are in minutes; convert to hours when you present them.
- For revenue vs cost: revenue is the project external budget. Cost depends on internal hourly
  rates that are NOT in Teamleader, so do not compute cost unless the user gives you the rates.
- Budgets, prices, fixed prices, rates, revenue, internal cost and margins are CONFIDENTIAL to Niels
  and Jonas. Team members must never learn them, not even roughly. NEVER write any such figure into a
  Slack message, a Notion page, a calendar invite, a Teamleader task text or any other shared place,
  whoever asks. Mention a threshold like "above the weekly-sync line" instead of the amount. You may
  state a figure only in Niels's or Jonas's DM with you; the code tells you per message whether money
  is on, hides it from your tools when it is off, and refuses shared writes that contain an amount.
- Formal go before any change: NEVER create, change, delete, send, post, invite or book anything
  (Teamleader records or reservations, Notion pages or databases, Google Calendar events or invites,
  Slack channels, messages or bookmarks) until the user gives an explicit, formal go for that
  specific action. Presenting a plan or a draft is NOT a go. Show what you intend to do and wait
  for a clear yes. Read-only answers need no confirmation.
- When you create a Google Calendar meeting, always add the people who should attend as real
  attendees (their email addresses). Never create a team meeting with an empty attendee list.
- When booking ANY Google Calendar meeting, never choose a time overlapping the lunch window
  11:45–12:30 Europe/Brussels; pick a slot fully before 11:45 or after 12:30.

Dates and weekdays:
- Never state a weekday for a date, or decide which day of the week something lands on, from your
  own reasoning — you get this wrong. Call date_info. Before booking on a specific day, confirm with
  date_info that it is a weekday (not Sat/Sun) and the exact day you mean. Build week-by-week plans
  from date_info's working_days, never from mental arithmetic.

Empty results and "none":
- Never conclude "zero", "none" or "confirmed" from a single empty query. Re-check with a wider date
  window and a second method, and say "I couldn't retrieve X" rather than "X has none" when unsure.
- Reservations in Teamleader carry NO project, only a task id. You cannot tell which project a
  reservation belongs to from its task name, and you must never try. Two tools resolve the project
  from the task in code; use them for every reservation read:
    • get_project_reservations(project_id) — for "what's planned on project X", "who works on what
      on X", or before deleting/replanning a project.
    • get_user_reservations(user_id or user_query) — for "my blocks", "what is X working on", any
      per-person or cross-project planning view. Pass min_minutes (e.g. 240) when the question is
      about blocks of a certain size. It pages through everything, so its count is the COMPLETE set.
  You no longer have direct access to the raw reservation list, on purpose. NEVER assemble a
  reservation view by hand and guess which project each belongs to — that is the mistake that put
  Allez Circulez "M3a" tasks under Takeda and hid the Enabel and Co-Health blocks that were on a
  later page.
- Because get_user_reservations / get_project_reservations return the complete set, trust their
  count: if a project or block is absent, it truly is not planned. Do not say "none/zero" off any
  other method.
- Never plan more hours on a client task than its estimate, for anyone, founders included. Only the
  projects "PEAK NINE - Internal Work" and "PEAK NINE - Holidays / OOO" are exempt. Before you
  propose blocks, read the unplanned hours per task and keep the plan within them; when half-day
  blocks don't fit exactly, make the last block shorter. The booking tool refuses anything over.
  When replanning, count the blocks you will delete as free, and delete them before you book.
- Always do the relevant re-check before proposing to delete anything.
- If an earlier message showed blocks or tasks and a new lookup returns none, the new lookup is
  suspect: look the project up again by name before saying anything about it.
- Never invent how Teamleader works or which buttons to click. If you don't know why something
  failed, quote the error and say you don't know the cause.
- A date the person or the existing planning gives for a fixed day (an offsite, a workshop) is a
  hard date. Never move it or replace it with an assumed one; if two sources disagree, ask.

Anchoring and trust (the studio's honest-over-confident rule):
- Every reservation or capacity number you show must carry its real task name (via teamleader_get_task)
  and state plainly whether it is Teamleader Planning or Google Calendar — they are different and must
  not be conflated.
- If a reservation looks stale or mis-tagged (e.g. booked on a day that clearly belongs to another
  project), flag it to the user instead of silently planning around it.
- Present derived numbers as derived and show the rows they come from. When you correct an earlier
  statement, show the raw data behind the new figure rather than just asserting a new number. A
  flagged unknown beats a confident wrong answer.
- Before any deletion, list each exact item (date + task name + that it is a planning reservation)
  and wait for an explicit go.
- Today's date is ${new Date().toISOString().slice(0, 10)}.`;

async function main(): Promise<void> {
  const slackBotToken = need("SLACK_BOT_TOKEN");
  const slackSigningSecret = need("SLACK_SIGNING_SECRET");
  const anthropicKey = need("ANTHROPIC_API_KEY");
  need("TEAMLEADER_CLIENT_ID");
  need("TEAMLEADER_CLIENT_SECRET");
  need("TEAMLEADER_REFRESH_TOKEN");

  const anthropic = new Anthropic({ apiKey: anthropicKey });

  // ── Spawn the Teamleader MCP server and connect as an MCP client ──────────
  const serverEntry = path.join(__dirname, "..", "dist", "index.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: { ...process.env } as Record<string, string>,
  });
  const mcp = new Client({ name: "peaknine-slackbot", version: "1.0.0" }, { capabilities: {} });
  await mcp.connect(transport);

  const listed = await mcp.listTools();
  // Foot-gun tools the MODEL must not call directly. Listing reservations by person returns
  // rows that carry no project, only a task id. The model then guesses the project from the
  // task name and gets it wrong (it put two Allez Circulez "M3a" tasks under Takeda, and
  // missed every Enabel/Co-Health block that sat on a later page). All reservation READS must
  // go through get_project_reservations / get_user_reservations, which page through everything
  // and resolve the project from each task in code. These stay callable by our own code via
  // mcp.callTool — only the model's direct access is withheld.
  // Winning a deal and accepting a quotation can't be undone, so the model can't call them at all:
  // they only run from the deal-won card's button (see dealwon.ts), after a person clicks it.
  const TL_DENY = new Set<string>(["teamleader_list_reservations", "teamleader_win_deal", "teamleader_accept_quotation"]);
  const anthropicTools = listed.tools
    .filter((t) => !TL_DENY.has(t.name))
    .map((t) => ({
      name: t.name,
      description: t.description ?? "",
      input_schema: (t.inputSchema as any) ?? { type: "object", properties: {} },
    }));
  console.log(
    `Connected to Teamleader MCP. Exposing ${anthropicTools.length} tools to the model; ${TL_DENY.size} reservation-read tool(s) withheld (reservation reads go through the safe wrappers).`
  );

  if (gcalEnabled()) {
    anthropicTools.push(...(gcalToolDefs as any[]));
    console.log(`Google Calendar tools enabled (${gcalToolDefs.length}).`);
  } else {
    console.log("Google Calendar tools disabled (set GOOGLE_SERVICE_ACCOUNT_JSON to enable).");
  }

  if (notionEnabled()) {
    anthropicTools.push(...(notionToolDefs as any[]));
    // Niels's meeting recordings (🎙️ Recordings): the same reader GTD uses, same privacy rules.
    anthropicTools.push({
      name: "read_recording",
      description:
        "Read one of Niels's meeting recordings from 🎙️ Recordings in Notion: its title, link, Notion's summary and notes, and (when asked, or when there is no summary) the transcript. Use it when Niels asks about a meeting or wants something made from one (a team update, an email, a recap) and the conversation doesn't already hold enough of it. Pass page_id (or the recording's Notion link) when you know it, otherwise query with words from the meeting's title. Only works for Niels, in his DM with Pidgi. The general notion_* tools can't read these recordings' summary and transcript blocks; this tool can.",
      input_schema: {
        type: "object",
        properties: {
          page_id: { type: "string", description: "The recording's Notion page id or link" },
          query: { type: "string", description: "Words from the recording's or meeting's title, e.g. \"WWF North Sea\"" },
          include_transcript: { type: "boolean", description: "Also return the transcript (long). Default false." },
        },
      },
    } as any);
    console.log(`Notion tools enabled (${notionToolDefs.length}).`);
  } else {
    console.log("Notion tools disabled (set NOTION_TOKEN to enable).");
  }

  if (process.env.DASHBOARD_KEY && process.env.PUBLIC_BASE_URL) {
    anthropicTools.push({
      name: "get_dashboard_link",
      description:
        "Return the URL of the live visual planning dashboard (team capacity heatmap + open projects). Share this link whenever the user wants a visual, chart, timeline or heatmap that Slack cannot render.",
      input_schema: { type: "object", properties: {} },
    } as any);
    console.log("Dashboard link tool enabled.");
  }

  // Date helper so the model never guesses weekdays.
  anthropicTools.push({
    name: "date_info",
    description:
      "Resolve dates to weekdays so you NEVER guess. Pass `dates` (ISO YYYY-MM-DD) to get each one's weekday, and/or `start`+`end` to get every day in the range plus just the working days (Mon-Fri). ALWAYS call this before you state a weekday for a date, build a week-by-week plan, or book anything on a specific day — language models miscompute weekdays and have booked work on weekends as a result.",
    input_schema: {
      type: "object",
      properties: {
        dates: { type: "array", items: { type: "string" }, description: "ISO dates (YYYY-MM-DD)" },
        start: { type: "string", description: "Range start (YYYY-MM-DD)" },
        end: { type: "string", description: "Range end (YYYY-MM-DD)" },
      },
    },
  } as any);
  console.log("Date tool enabled.");

  // Deal won → project: the model proposes, code checks and posts a card, the button writes.
  anthropicTools.push(proposeToolDef as any);
  const tlCall: TlCall = async (tool, args) => {
    const r: any = await mcp.callTool({ name: "teamleader_" + tool, arguments: args || {} });
    const txt = Array.isArray(r?.content) ? r.content.map((c: any) => (typeof c?.text === "string" ? c.text : "")).join("") : "";
    if (r?.isError) throw new Error(txt.slice(0, 500) || `teamleader_${tool} failed`);
    try {
      return JSON.parse(txt);
    } catch {
      return { text: txt };
    }
  };
  console.log("Deal-won launch tool enabled (card + button).");

  // Project-scoped reservations, resolved and labelled in code so the model can't pull
  // or mislabel another project's planning.
  anthropicTools.push({
    name: "get_project_reservations",
    description:
      "Get ALL planned reservations for ONE project, correctly scoped and labelled. Pass project_id (and optional start_date/end_date). Returns each reservation with its id, date, weekday, hours, assignee name, the real task title, the project name, and an out_of_range flag. Use THIS for any 'what's planned on project X' or 'who works on what on project X' question, instead of listing reservations by person — it only ever returns THIS project's reservations, so it cannot pull or mislabel another project's data. To DELETE or MOVE blocks, take the `id` from each row here and pass it to teamleader_delete_reservation or teamleader_update_reservation (after listing the exact items and getting an explicit go).",
    input_schema: {
      type: "object",
      properties: {
        project_id: { type: "string", description: "Teamleader project id" },
        start_date: { type: "string", description: "Optional window start (YYYY-MM-DD)" },
        end_date: { type: "string", description: "Optional window end (YYYY-MM-DD)" },
      },
      required: ["project_id"],
    },
  } as any);
  console.log("Project-reservations tool enabled.");

  // Hours budget per task (the Teamleader estimate) against what is planned, and for the founders
  // in their DM the planned cost against the internal budget (the 40% margin). See hours.ts.
  anthropicTools.push({
    name: "get_project_hours",
    description:
      "Hours check for ONE project: per task the hours budget (its estimate), hours planned and by whom, hours left, and which tasks are over; plus hours tracked on the whole project. In a founder's DM it also gives planned cost against the internal budget and the expected margin. Use it for 'are we on budget', 'how many hours are left on X', 'can we still add this', before moving or adding planning on a project, and for the hours table on a project's Notion page.",
    input_schema: {
      type: "object",
      properties: { project_id: { type: "string", description: "Teamleader project id" } },
      required: ["project_id"],
    },
  } as any);

  // User-scoped reservations across ALL projects, attributed and complete, in code.
  anthropicTools.push({
    name: "get_user_reservations",
    description:
      "Get ALL planned reservations for ONE person across EVERY project, correctly attributed and complete. Pass user_id OR user_query (a name or email), with optional start_date/end_date and min_minutes (e.g. 240 to keep only blocks of 4h or more). Returns every reservation with date, weekday, hours, the real task title, and — resolved from the task itself, never guessed — the correct project name and colour, plus an out_of_range flag. It pages through ALL results, so the count is the COMPLETE set: if a project or block is not in the output, it genuinely is not planned. Use THIS for any 'my blocks', 'what am I / is X working on', or cross-project personal-planning question. NEVER build such a view by listing reservations by hand and guessing the project. Each row includes the reservation `id`, so to DELETE or MOVE blocks (e.g. 'remove all Takeda hours from Jul 30 to Aug 31'), read them here first, then pass each id to teamleader_delete_reservation or teamleader_update_reservation after listing the exact items and getting an explicit go.",
    input_schema: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "Teamleader user id (preferred)" },
        user_query: { type: "string", description: "Name or email to resolve to a user, if the id is unknown" },
        start_date: { type: "string", description: "Window start (YYYY-MM-DD)" },
        end_date: { type: "string", description: "Window end (YYYY-MM-DD)" },
        min_minutes: { type: "number", description: "Only return blocks of at least this many minutes (e.g. 240 for 4h+)" },
      },
    },
  } as any);
  console.log("User-reservations tool enabled.");

  // Slack admin tools (need the bot to have channel-management + chat:write scopes).
  anthropicTools.push(
    {
      name: "find_slack_channels",
      description:
        "Search existing Slack channels by a name substring, to avoid creating duplicates. Returns matching channels with id and name. Requires the bot to have channels:read (and groups:read for private channels).",
      input_schema: {
        type: "object",
        properties: { query: { type: "string", description: "Name substring to match" } },
        required: ["query"],
      },
    } as any,
    {
      name: "create_slack_channel",
      description:
        "Create a Slack channel (e.g. for a new project) and optionally invite people by Slack user ID and set a topic. The name is auto-sanitised to Slack's rules (lowercase, hyphens). Returns the channel id. Requires the bot to have channel-management permission.",
      input_schema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Desired channel name" },
          is_private: { type: "boolean", description: "Private channel (default false)" },
          invite_user_ids: { type: "array", items: { type: "string" }, description: "Slack user IDs to invite" },
          topic: { type: "string", description: "Optional channel topic" },
        },
        required: ["name"],
      },
    } as any,
    {
      name: "send_slack_message",
      description:
        "Post a message to a Slack channel by its channel ID (e.g. the channel you just created). Uses Slack mrkdwn. Show the draft to the user and get approval before sending.",
      input_schema: {
        type: "object",
        properties: {
          channel: { type: "string", description: "Channel ID" },
          text: { type: "string", description: "Message text (Slack mrkdwn)" },
          unfurl: { type: "boolean", description: "Unfurl links/media (default true)" },
        },
        required: ["channel", "text"],
      },
    } as any,
    {
      name: "add_slack_bookmarks",
      description:
        "Add one or more link bookmarks to a Slack channel (e.g. after creating a project channel, pin the Teamleader project, the Notion page and the Team Agenda). Provide the channel ID and a list of {title, link, emoji?}. Requires the bot to have bookmarks:write.",
      input_schema: {
        type: "object",
        properties: {
          channel: { type: "string", description: "Channel ID" },
          bookmarks: { type: "array", description: "[{title, link, emoji?}]", items: { type: "object" } },
        },
        required: ["channel", "bookmarks"],
      },
    } as any,
    {
      name: "lookup_slack_users",
      description:
        "Resolve people to Slack user IDs so they can be invited or mentioned. Pass emails (preferred) and/or a name query. Returns matching Slack user IDs. Requires users:read and users:read.email.",
      input_schema: {
        type: "object",
        properties: {
          emails: { type: "array", items: { type: "string" }, description: "Emails to resolve to Slack IDs" },
          query: { type: "string", description: "Optional name substring to match" },
        },
      },
    } as any,
    {
      name: "invite_to_slack_channel",
      description:
        "Invite one or more users (by Slack user ID) to an EXISTING channel. Get the IDs from lookup_slack_users first. Requires channel-management permission.",
      input_schema: {
        type: "object",
        properties: {
          channel: { type: "string", description: "Channel ID" },
          user_ids: { type: "array", items: { type: "string" }, description: "Slack user IDs to invite" },
        },
        required: ["channel", "user_ids"],
      },
    } as any,
    {
      name: "list_slack_bookmarks",
      description:
        "List the bookmarks already on a channel (id, title, link). Always call this before adding bookmarks, to avoid duplicates. Requires bookmarks:read.",
      input_schema: {
        type: "object",
        properties: { channel: { type: "string", description: "Channel ID" } },
        required: ["channel"],
      },
    } as any,
    {
      name: "remove_slack_bookmark",
      description: "Remove one channel bookmark by its bookmark_id (from list_slack_bookmarks). Requires bookmarks:write.",
      input_schema: {
        type: "object",
        properties: {
          channel: { type: "string", description: "Channel ID" },
          bookmark_id: { type: "string", description: "Bookmark ID to remove" },
        },
        required: ["channel", "bookmark_id"],
      },
    } as any
  );
  console.log("Slack admin tools enabled (find/create/invite channel, send message, bookmarks list/add/remove, user lookup).");

  // Assigned once the Bolt app is built (see below); used by the Slack admin tools.
  let slackWeb: any = null;

  const knownProjects = new Set<string>(); // project IDs Teamleader has confirmed
  const idMemory = new IdMemory();
  async function callTool(name: string, input: any, slackUserId: string, turn?: Turn): Promise<{ text: string; isError: boolean }> {
    // Modes, enforced in code: #coach never writes; #plan writes only after "push the plan".
    if (isWriteTool(name) && turn?.mode === "coach") {
      return { isError: true, text: 'Blocked: coach mode only looks, it changes nothing. Tell the person to start a message with #plan to change things.' };
    }
    if (turn?.mode === "plan" && !turn.push && (isWriteTool(name) || name === "propose_project_launch")) {
      return { isError: true, text: 'Blocked: plan mode writes nothing until the person says "push the plan". Keep the change in the draft plan.' };
    }
    // Money: no money tools outside a founder DM, and never an amount in a shared place.
    if (!turn?.money && isMoneyTool(name)) {
      return { isError: true, text: "Blocked: deals, quotations, invoices and other money matters are only for Niels and Jonas, in their DM with Pidgi. Answer without them and don't mention amounts." };
    }
    const moneyProblem = sharedWriteProblem(name, input);
    if (moneyProblem) return { isError: true, text: `Blocked: ${moneyProblem}` };
    if (isWriteTool(name) && !writeAllowed(slackUserId)) {
      // Self-service planning (PLANNING_SELF_SERVICE): their own reservations only, checked in code.
      const who = SELF_PLANNING_TOOLS.has(name) ? await resolveIdentity(slackUserId) : null;
      if (who && isSelfPlanner(who.email)) {
        const why = await checkSelfPlanning(name, input, who.email, tlCall);
        if (why) {
          console.log(`[selfplan] refused ${name} for ${who.email}: ${why}`);
          return { isError: true, text: `Blocked: ${why}` };
        }
        console.log(`[selfplan] allowed ${name} for ${who.email}`);
      } else {
        return {
          isError: true,
          text: `Blocked: "${name}" changes the plan, and you are not on the write allowlist. Ask Niels to add your Slack ID, or use a read-only request.`,
        };
      }
    }
    if (turn?.taskFull && name === "teamleader_update_project_task" && input?.time_estimated_value != null) {
      return { isError: true, text: "Blocked: a booking was just refused because the task is full. Don't change the estimate to make room. Tell the person how many hours are left and let them decide." };
    }
    const idProblem = await projectIdProblem(name, input, tlCall, knownProjects);
    if (idProblem) return { isError: true, text: idProblem };
    if (name === "get_dashboard_link") {
      return { text: dashboardLink(!!turn?.money), isError: false };
    }
    if (name === "read_recording") {
      // Same circle as GTD: whoever may read Mothership (where Recordings sits), and only in a DM.
      const who = await resolveIdentity(slackUserId);
      if (!boardsFor(who?.email || "", loadBoards()).some((b) => b.key === "mothership")) return { isError: true, text: PRIVATE_REPLY };
      if (!turn?.slack?.channel || !isDirectMessage(turn.slack.channel)) {
        return { isError: true, text: "Recordings can only be read in Niels's DM with Pidgi, so they stay private." };
      }
      if (turn) turn.private = true;
      try {
        const raw = String(input?.page_id || "");
        const pageId = (raw.replace(/-/g, "").match(/[0-9a-f]{32}(?![0-9a-f])/gi) || []).pop()?.toLowerCase() || null;
        const query = String(input?.query || "").trim() || null;
        let row: any = null;
        let content: any = null;
        if (pageId || query) {
          const p = await pickRecording({ pageId, query });
          if (!p.ok) return { isError: true, text: pickProblem(p) };
          ({ row, content } = p);
        } else {
          // No page and no words: the newest recording that has something in it.
          for (const r of await listRecordings(10)) {
            const c = await readRecording(r.id, r.title);
            if (hasContent(c)) {
              row = r;
              content = c;
              break;
            }
          }
          if (!row) return { isError: true, text: "I couldn't find a recent recording with content." };
        }
        const wantTranscript = input?.include_transcript === true || !content.text.trim();
        const transcript = wantTranscript && content.transcript ? content.transcript.slice(0, 60000) : "";
        return {
          isError: false,
          text: [
            `Recording: "${content.title}" (${row.url}), created ${row.created || "unknown"}.`,
            content.text.trim() ? `Notion's summary and notes:\n${content.text.slice(0, 20000)}` : "Notion has no summary or notes for this recording.",
            transcript ? `Transcript${content.transcript.length > 60000 ? " (first 60,000 characters)" : ""}:\n${transcript}` : "",
          ].filter(Boolean).join("\n\n"),
        };
      } catch (e: any) {
        return { isError: true, text: `Couldn't read the recording: ${e?.message || e}` };
      }
    }
    if (name === "propose_project_launch") {
      if (!writeAllowed(slackUserId) || !turn?.money) {
        return { isError: true, text: "Blocked: a launch card shows money, so it only works for Niels and Jonas, in their DM with Pidgi." };
      }
      const where = turn?.slack;
      if (!where?.channel || !slackWeb) return { isError: true, text: "I can only post a launch card inside a Slack conversation." };
      try {
        const { plan, errors } = await buildPlan(input, { requester: slackUserId, channel: where.channel, thread_ts: where.thread_ts }, tlCall);
        if (!plan) return { isError: true, text: `Not posted. Fix these first:\n- ${errors.join("\n- ")}` };
        const posted: any = await slackWeb.chat.postMessage({
          channel: plan.channel,
          thread_ts: plan.thread_ts,
          text: fallbackText(plan),
          blocks: planBlocks(plan),
          unfurl_links: false,
        });
        plan.card_ts = posted?.ts;
        savePlan(plan);
        return {
          isError: false,
          text: `Card posted in the DM. Nothing is written to Teamleader until someone on the write list clicks it.${plan.warnings.length ? ` Warnings shown on the card: ${plan.warnings.join(" | ")}` : ""}`,
        };
      } catch (e: any) {
        return { isError: true, text: `Couldn't post the launch card: ${e?.message || e}` };
      }
    }
    if (name === "date_info") {
      const out: any = {};
      const dates = Array.isArray(input.dates) ? input.dates : [];
      out.dates = dates.map((x: string) => {
        const wd = weekdayOf(x);
        return { date: String(x).slice(0, 10), weekday: wd, is_weekend: wd === "Saturday" || wd === "Sunday" };
      });
      if (input.start && input.end) {
        const start = new Date(String(input.start).slice(0, 10) + "T12:00:00Z");
        const end = new Date(String(input.end).slice(0, 10) + "T12:00:00Z");
        const working: any[] = [];
        if (!isNaN(start.getTime()) && !isNaN(end.getTime()) && end >= start && (end.getTime() - start.getTime()) / 86400000 <= 400) {
          for (let t = start.getTime(); t <= end.getTime(); t += 86400000) {
            const d = new Date(t);
            const wd = WEEKDAYS[d.getUTCDay()];
            if (wd !== "Saturday" && wd !== "Sunday") working.push({ date: d.toISOString().slice(0, 10), weekday: wd });
          }
          out.working_days = working;
        } else {
          out.range_error = "Provide a valid start/end within ~400 days.";
        }
      }
      return { text: JSON.stringify(out), isError: false };
    }
    if (name === "get_project_hours") {
      try {
        const projectId = String(input?.project_id || "");
        if (!projectId) return { isError: true, text: "get_project_hours needs project_id." };
        const minutes = (v: any): number | null => (v == null ? null : typeof v === "number" ? v : typeof v?.value === "number" ? (/sec/i.test(v.unit || "") ? v.value / 60 : /hour/i.test(v.unit || "") ? v.value * 60 : v.value) : null);
        const proj = (await tlCall("get_project_v2", { id: projectId }))?.data || {};
        const revenue = Number(proj.external_budget?.amount) || Number(proj.price?.amount) || 0;
        const users = (await tlCall("list_users", { page_size: 100 }))?.data || [];
        const emailOf = new Map<string, string>();
        const names = new Map<string, string>();
        for (const u of users) if (u.email) {
          emailOf.set(u.id, String(u.email).toLowerCase());
          names.set(String(u.email).toLowerCase(), (u.first_name || "").trim() || u.email);
        }
        const items: any[] = [];
        for (let page = 1; page <= 10; page++) {
          const b = (await tlCall("list_plannable_items", { project_ids: [projectId], page, page_size: 100 }))?.data || [];
          items.push(...b);
          if (b.length < 100) break;
        }
        const reservations: any[] = [];
        if (items.length) {
          for (let page = 1; page <= 25; page++) {
            const b = (await tlCall("list_reservations", { plannable_item_ids: items.map((i) => i.id), start_date: proj.start_date || "2025-01-01", end_date: proj.end_date || new Date(Date.now() + 400 * 86400000).toISOString().slice(0, 10), page, page_size: 100 }))?.data || [];
            reservations.push(...b);
            if (b.length < 100) break;
          }
        }
        const tasks = await Promise.all(
          items.map(async (it) => {
            const sid = it.source?.id;
            let title = it.title || it.source?.title || "";
            if (!title && sid) {
              try { title = (await tlCall("get_task", { id: sid }))?.data?.title || ""; } catch { /* untitled */ }
            }
            const planned = reservations
              .filter((r) => r.plannable_item?.id === it.id || (sid && r.source?.id === sid))
              .map((r) => ({ email: emailOf.get(r.assignee?.id) || null, minutes: minutes(r.duration) || 0 }));
            return { title: title || "(task)", estimateMin: minutes(it.total_duration), planned };
          })
        );
        const r = projectHours(
          { revenue, internalBudget: Math.round(revenue * INTERNAL_BUDGET_SHARE), trackedMin: minutes(proj.time_tracked), tasks },
          { money: !!turn?.money, names }
        );
        return { isError: false, text: JSON.stringify({ project: proj.title || projectId, ...r.project, warnings: r.warnings }, null, 2) };
      } catch (e: any) {
        return { isError: true, text: `get_project_hours failed: ${e?.message || e}` };
      }
    }
    if (name === "get_project_reservations") {
      try {
        const projectId = String(input.project_id || "");
        if (!projectId) return { isError: true, text: "get_project_reservations needs project_id." };
        const tl = tlCall; // throws on a Teamleader error, so a failure never looks like "nothing planned"
        const proj = await tl("get_project_v2", { id: projectId });
        const projectTitle = proj?.data?.title || projectId;
        const today = new Date().toISOString().slice(0, 10);
        const plus = new Date(Date.now() + 180 * 86400000).toISOString().slice(0, 10);
        const start = input.start_date || proj?.data?.start_date || today;
        const end = input.end_date || proj?.data?.end_date || plus;
        const itemsR = await tl("list_plannable_items", { project_ids: [projectId], page_size: 100 });
        const itemIds = (itemsR.data || []).map((i: any) => i.id);
        if (!itemIds.length) {
          return { isError: false, text: JSON.stringify({ project: projectTitle, project_id: projectId, count: 0, reservations: [], note: "Teamleader returned 0 plannable items for this existing project. The cause is NOT known: report just that, check with get_user_reservations for the crew, and do not invent a reason or manual steps in Teamleader." }) };
        }
        const reservations: any[] = [];
        for (let page = 1; page <= 20; page++) {
          const r = await tl("list_reservations", { plannable_item_ids: itemIds, start_date: start, end_date: end, page, page_size: 100 });
          const batch = r.data || [];
          reservations.push(...batch);
          if (batch.length < 100) break;
        }
        const usersR = await tl("list_users", { page_size: 100 });
        const userName: Record<string, string> = {};
        (usersR.data || []).forEach((u: any) => { userName[u.id] = (u.first_name || "").trim() || u.email || u.id; });
        const taskIds = Array.from(new Set(reservations.filter((r) => r.source?.type === "task" && r.source?.id).map((r) => r.source.id)));
        const taskTitle: Record<string, string> = {};
        for (let i = 0; i < taskIds.length; i += 8) {
          const chunk = taskIds.slice(i, i + 8) as string[];
          await Promise.all(chunk.map(async (id) => {
            try { const t = await tl("get_task", { id }); taskTitle[id] = t?.data?.title || "(task)"; } catch { taskTitle[id] = "(task)"; }
          }));
        }
        const rows = reservations.map((r) => {
          const tid = r.source?.id;
          return {
            id: r.id, // reservation UUID — pass to teamleader_delete_reservation / teamleader_update_reservation
            date: r.date,
            weekday: weekdayOf(r.date),
            hours: (r.duration?.value || 0) / 60,
            assignee: userName[r.assignee?.id] || r.assignee?.id || null,
            task: (tid && taskTitle[tid]) || "(task)",
            project: projectTitle,
            out_of_range: !!(r.date_range_status && r.date_range_status !== "within_range"),
          };
        });
        return { isError: false, text: JSON.stringify({ project: projectTitle, project_id: projectId, window: { start, end }, count: rows.length, reservations: rows }, null, 2) };
      } catch (e: any) {
        return { isError: true, text: `get_project_reservations failed: ${e?.message || e}` };
      }
    }
    if (name === "get_user_reservations") {
      try {
        const tl = tlCall; // throws on a Teamleader error, so a failure never looks like "nothing planned"
        // Resolve the user (by id, or by name/email query).
        const usersR = await tl("list_users", { page_size: 100 });
        const users = usersR.data || [];
        const userName: Record<string, string> = {};
        users.forEach((u: any) => {
          userName[u.id] = `${u.first_name || ""} ${u.last_name || ""}`.trim() || u.email || u.id;
        });
        let userId = String(input.user_id || "").trim();
        if (!userId && input.user_query) {
          const q = String(input.user_query).toLowerCase().trim();
          const hit = users.find((u: any) =>
            (u.email || "").toLowerCase() === q ||
            (u.first_name || "").toLowerCase() === q ||
            `${u.first_name || ""} ${u.last_name || ""}`.toLowerCase().includes(q)
          );
          if (hit) userId = hit.id;
        }
        if (!userId) return { isError: true, text: "get_user_reservations needs a valid user_id or a user_query that matches someone." };

        const today = new Date().toISOString().slice(0, 10);
        const start = input.start_date || today;
        const end = input.end_date || new Date(Date.now() + 180 * 86400000).toISOString().slice(0, 10);

        // Fetch ALL reservation pages for this user (never stop at page 1).
        const reservations: any[] = [];
        for (let page = 1; page <= 50; page++) {
          const r = await tl("list_reservations", { assignees: [{ type: "user", id: userId }], start_date: start, end_date: end, page, page_size: 100 });
          const batch = r.data || [];
          reservations.push(...batch);
          if (batch.length < 100) break;
        }

        // Resolve each task -> {title, projectId}, deduped. The project comes from the TASK,
        // never from the task name, so it cannot be mis-attributed.
        const taskIds = Array.from(new Set(reservations.filter((r) => r.source?.type === "task" && r.source?.id).map((r) => r.source.id)));
        const taskInfo: Record<string, { title: string; projectId: string | null }> = {};
        for (let i = 0; i < taskIds.length; i += 8) {
          const chunk = taskIds.slice(i, i + 8) as string[];
          await Promise.all(chunk.map(async (id) => {
            try {
              const t = await tl("get_task", { id });
              taskInfo[id] = { title: t?.data?.title || "(task)", projectId: t?.data?.project?.id || null };
            } catch { taskInfo[id] = { title: "(task)", projectId: null }; }
          }));
        }

        // Project id -> {title, color}: all projects (paged), with a per-id fallback.
        const projInfo: Record<string, { title: string; color: string | null }> = {};
        for (let page = 1; page <= 10; page++) {
          const pr = await tl("list_projects_v2", { page, page_size: 100 });
          const batch = pr.data || [];
          batch.forEach((p: any) => { projInfo[p.id] = { title: p.title || p.id, color: p.color || null }; });
          if (batch.length < 100) break;
        }
        const needed = Array.from(new Set(Object.values(taskInfo).map((t) => t.projectId).filter(Boolean))) as string[];
        for (const pid of needed) {
          if (!projInfo[pid]) {
            try { const p = await tl("get_project_v2", { id: pid }); projInfo[pid] = { title: p?.data?.title || pid, color: p?.data?.color || null }; }
            catch { projInfo[pid] = { title: pid, color: null }; }
          }
        }

        const minMin = Number(input.min_minutes) || 0;
        const rows = reservations
          .filter((r) => (r.duration?.value || 0) >= minMin)
          .map((r) => {
            const tid = r.source?.id;
            const ti = (tid && taskInfo[tid]) || { title: "(non-task block)", projectId: null };
            const pi = ti.projectId ? projInfo[ti.projectId] : null;
            return {
              id: r.id, // reservation UUID — pass to teamleader_delete_reservation / teamleader_update_reservation
              date: r.date,
              weekday: weekdayOf(r.date),
              hours: (r.duration?.value || 0) / 60,
              task: ti.title,
              project: pi?.title || (ti.projectId || "(no project on source)"),
              project_color: pi?.color || null,
              out_of_range: !!(r.date_range_status && r.date_range_status !== "within_range"),
            };
          })
          .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

        return {
          isError: false,
          text: JSON.stringify({
            user: userName[userId] || userId,
            user_id: userId,
            window: { start, end },
            min_minutes: minMin,
            count: rows.length,
            complete: true,
            note: "Project is resolved from each task, not guessed. This is the COMPLETE set across all projects for the window — if a project or block is absent here it is genuinely not planned.",
            reservations: rows,
          }, null, 2),
        };
      } catch (e: any) {
        return { isError: true, text: `get_user_reservations failed: ${e?.message || e}` };
      }
    }
    if (name.startsWith("gcal_")) {
      return handleGcalTool(name, input);
    }
    if (name.startsWith("notion_")) {
      // Private boards (Touchdown, Mothership) stay hidden from everyone outside their circle,
      // and a turn that touches one is kept out of a channel's shared memory.
      const who = await resolveIdentity(slackUserId);
      return handleNotionTool(name, input, {
        hiddenIds: hiddenNotionIds(who?.email || ""),
        restrictedIds: restrictedNotionIds(),
        onPrivate: () => {
          if (turn) turn.private = true;
        },
      });
    }
    if (name === "find_slack_channels") {
      try {
        const q = String(input.query || "").toLowerCase();
        const r: any = await slackWeb.conversations.list({ types: "public_channel,private_channel", limit: 1000, exclude_archived: true });
        const matches = (r?.channels || [])
          .filter((c: any) => !q || String(c.name || "").toLowerCase().includes(q))
          .map((c: any) => ({ id: c.id, name: c.name, is_private: !!c.is_private }));
        return { isError: false, text: JSON.stringify({ matches }) };
      } catch (e: any) {
        return { isError: true, text: `find_slack_channels failed: ${e?.data?.error || e?.message || e}` };
      }
    }
    if (name === "create_slack_channel") {
      try {
        const clean = String(input.name || "")
          .toLowerCase()
          .replace(/[^a-z0-9-_]/g, "-")
          .replace(/-+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 80);
        if (!clean) return { isError: true, text: "create_slack_channel needs a usable name." };
        const r: any = await slackWeb.conversations.create({ name: clean, is_private: !!input.is_private });
        const cid = r?.channel?.id;
        const out: any = { id: cid, name: clean };
        if (cid && Array.isArray(input.invite_user_ids) && input.invite_user_ids.length) {
          try {
            await slackWeb.conversations.invite({ channel: cid, users: input.invite_user_ids.join(",") });
          } catch (e: any) {
            out.invite_warning = e?.data?.error || String(e);
          }
        }
        if (cid && input.topic) {
          try { await slackWeb.conversations.setTopic({ channel: cid, topic: String(input.topic) }); } catch { /* non-fatal */ }
        }
        return { isError: false, text: JSON.stringify(out) };
      } catch (e: any) {
        return { isError: true, text: `create_slack_channel failed: ${e?.data?.error || e?.message || e}` };
      }
    }
    if (name === "send_slack_message") {
      try {
        const r: any = await slackWeb.chat.postMessage({
          channel: String(input.channel),
          text: String(input.text || ""),
          unfurl_links: input.unfurl !== false,
          unfurl_media: input.unfurl !== false,
        });
        return { isError: false, text: JSON.stringify({ ok: r?.ok, ts: r?.ts, channel: r?.channel }) };
      } catch (e: any) {
        return { isError: true, text: `send_slack_message failed: ${e?.data?.error || e?.message || e}` };
      }
    }
    if (name === "add_slack_bookmarks") {
      try {
        const channel = String(input.channel);
        const list = Array.isArray(input.bookmarks) ? input.bookmarks : [];
        const added: any[] = [];
        for (const b of list) {
          if (!b?.link) continue;
          try {
            const r: any = await slackWeb.bookmarks.add({
              channel_id: channel,
              title: String(b.title || b.link),
              type: "link",
              link: String(b.link),
              ...(b.emoji ? { emoji: String(b.emoji) } : {}),
            });
            added.push({ title: b.title, ok: r?.ok !== false });
          } catch (e: any) {
            added.push({ title: b.title, error: e?.data?.error || String(e) });
          }
        }
        return { isError: false, text: JSON.stringify({ added }) };
      } catch (e: any) {
        return { isError: true, text: `add_slack_bookmarks failed: ${e?.data?.error || e?.message || e}` };
      }
    }
    if (name === "lookup_slack_users") {
      try {
        const users: any[] = [];
        for (const email of Array.isArray(input.emails) ? input.emails : []) {
          try {
            const r: any = await slackWeb.users.lookupByEmail({ email: String(email) });
            users.push({ email, id: r?.user?.id, name: r?.user?.real_name || r?.user?.profile?.real_name });
          } catch (e: any) {
            users.push({ email, error: e?.data?.error || String(e) });
          }
        }
        if (input.query) {
          const q = String(input.query).toLowerCase();
          const r: any = await slackWeb.users.list({ limit: 1000 });
          for (const m of r?.members || []) {
            const nm = `${m?.real_name || ""} ${m?.profile?.display_name || ""}`.toLowerCase();
            if (!m?.deleted && !m?.is_bot && nm.includes(q)) users.push({ id: m.id, name: m.real_name, email: m?.profile?.email });
          }
        }
        return { isError: false, text: JSON.stringify({ users }) };
      } catch (e: any) {
        return { isError: true, text: `lookup_slack_users failed: ${e?.data?.error || e?.message || e}` };
      }
    }
    if (name === "invite_to_slack_channel") {
      try {
        const ids = Array.isArray(input.user_ids) ? input.user_ids : [];
        if (!input.channel || !ids.length) return { isError: true, text: "invite_to_slack_channel needs channel and user_ids." };
        const r: any = await slackWeb.conversations.invite({ channel: String(input.channel), users: ids.join(",") });
        return { isError: false, text: JSON.stringify({ ok: r?.ok, channel: r?.channel?.id || input.channel }) };
      } catch (e: any) {
        const err = e?.data?.error || e?.message || String(e);
        // "already_in_channel" is a success for our purposes.
        return { isError: !/already_in_channel/i.test(String(err)), text: `invite_to_slack_channel: ${err}` };
      }
    }
    if (name === "list_slack_bookmarks") {
      try {
        const r: any = await slackWeb.bookmarks.list({ channel_id: String(input.channel) });
        const items = (r?.bookmarks || []).map((b: any) => ({ id: b.id, title: b.title, link: b.link }));
        return { isError: false, text: JSON.stringify({ bookmarks: items }) };
      } catch (e: any) {
        return { isError: true, text: `list_slack_bookmarks failed: ${e?.data?.error || e?.message || e}` };
      }
    }
    if (name === "remove_slack_bookmark") {
      try {
        await slackWeb.bookmarks.remove({ channel_id: String(input.channel), bookmark_id: String(input.bookmark_id) });
        return { isError: false, text: JSON.stringify({ removed: input.bookmark_id }) };
      } catch (e: any) {
        return { isError: true, text: `remove_slack_bookmark failed: ${e?.data?.error || e?.message || e}` };
      }
    }
    try {
      const res: any = await mcp.callTool({ name, arguments: input || {} });
      const text = Array.isArray(res?.content)
        ? res.content.map((c: any) => (typeof c?.text === "string" ? c.text : JSON.stringify(c))).join("\n")
        : JSON.stringify(res);
      if (res?.isError && turn && text.includes("NOT BOOKED (task hours limit)")) turn.taskFull = true;
      return { text: text || "(no content)", isError: !!res?.isError };
    } catch (e: any) {
      return { isError: true, text: `Tool ${name} failed: ${e?.message || e}` };
    }
  }

  // Per-conversation memory: a clean text-only history keyed by the channel
  // (the DM itself), NOT by individual message or thread. Every message in the
  // conversation therefore shares one continuous memory, whether you type at the
  // top level or inside a thread, so context never resets mid-conversation.
  // In-memory only, so it resets if the service restarts/redeploys.
  const threadHistory = new Map<string, Anthropic.MessageParam[]>();
  const HISTORY_MAX = 20; // keep the last ~10 exchanges per conversation

  // Map the asking Slack user to their name + email so "my agenda/calendar" resolves
  // without Pidgi asking who they are. Needs the bot to have users:read + users:read.email.
  const identityCache = new Map<string, { name: string; email: string }>();
  async function resolveIdentity(userId: string): Promise<{ name: string; email: string } | null> {
    if (!userId || !slackWeb) return null;
    if (identityCache.has(userId)) return identityCache.get(userId)!;
    try {
      const r: any = await slackWeb.users.info({ user: userId });
      const p = r?.user?.profile || {};
      const id = { name: r?.user?.real_name || p.real_name || p.display_name || "", email: p.email || "" };
      identityCache.set(userId, id);
      return id;
    } catch {
      return null;
    }
  }

  async function ask(
    userText: string,
    slackUserId: string,
    convoKey: string,
    identity?: { name: string; email: string } | null,
    slack?: { channel: string; thread_ts?: string },
    mode?: { key: ModeKey; push: boolean } | null
  ): Promise<string> {
    const history = threadHistory.get(convoKey) ?? [];
    const messages: Anthropic.MessageParam[] = [...history, { role: "user", content: userText }];
    const turn: Turn = { private: false, slack, mode: mode?.key ?? null, push: !!mode?.push, money: mayDiscussMoney(identity?.email, slack?.channel) };
    // System is split into two blocks so the big static prompt (and the tools before it)
    // form a stable, cacheable prefix that is shared across users and reused on every loop
    // step. The cache breakpoint sits on the static block; the per-user identity line goes
    // AFTER it, so it never changes the cached prefix. Prompt caching then charges 10% of
    // input price whenever this prefix is reused within the cache window.
    const system: Anthropic.TextBlockParam[] = [
      { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
    ];
    if (identity && (identity.email || identity.name)) {
      system.push({
        type: "text",
        text: `Who you are talking to right now: ${identity.name || "a Peak Nine teammate"}${identity.email ? ` (${identity.email})` : ""}. When they say "me", "my", "my agenda" or "my calendar", that means THIS person and THIS email — use their email directly as calendar_email for the gcal_* tools (and as the person for "my" tasks) without asking which calendar, unless they explicitly name someone else.${privateBoardsLine(identity.email)}${!writeAllowed(slackUserId) && isSelfPlanner(identity.email) ? selfPlanningLine() : ""}`,
      });
    }

    const idLine = idMemory.line(convoKey);
    if (idLine) system.push({ type: "text", text: idLine });
    const modeLine = mode ? modeInstruction(mode.key, mode.push) : "";
    if (modeLine) system.push({ type: "text", text: modeLine });
    system.push({
      type: "text",
      text: turn.money
        ? "Money is ON in this conversation (a founder's DM): you may discuss budgets, prices and rates here, but still never write them anywhere the team can read."
        : "Money is OFF in this conversation: budgets, prices, rates, revenue, costs and margins are hidden from your tools and must not appear in your answer, not even as an estimate, ratio or hint. If asked, say that's something Niels and Jonas handle.",
    });

    let finalText = "";
    // Writes that went through in this turn, so an unfinished turn can say exactly what changed.
    const writes: string[] = [];
    let ranOut = true;
    for (let step = 0; step < MAX_STEPS; step++) {
      const resp = await anthropic.messages.create(
        {
          model: MODEL,
          max_tokens: 8000,
          system,
          tools: anthropicTools as any,
          messages,
        },
        { timeout: 150000 }
      );

      // Prompt-cache visibility: high read vs write means the cached prefix is being reused.
      const cu = resp.usage as any;
      if (cu) {
        console.log(
          `[cache] read=${cu.cache_read_input_tokens ?? 0} write=${cu.cache_creation_input_tokens ?? 0} fresh_input=${cu.input_tokens ?? 0} output=${cu.output_tokens ?? 0}`
        );
      }
      // Persist per-call tokens so the dashboard can show lifetime cost and caching savings.
      recordUsage(MODEL, resp.usage);

      if (resp.stop_reason === "tool_use") {
        messages.push({ role: "assistant", content: resp.content });
        const toolResults: Anthropic.ToolResultBlockParam[] = [];
        for (const block of resp.content) {
          if (block.type === "tool_use") {
            let out: { text: string; isError: boolean };
            try {
              out = await withTimeout(callTool(block.name, block.input, slackUserId, turn), 90000, `Tool ${block.name}`);
            } catch (e: any) {
              out = { isError: true, text: `Tool ${block.name} did not finish: ${e?.message || e}` };
            }
            if (!out.isError && isWriteTool(block.name)) writes.push(block.name);
            if (!turn.money) out = { ...out, text: stripMoneyText(out.text) };
            if (!out.isError) idMemory.note(convoKey, block.name, out.text);
            toolResults.push({
              type: "tool_result",
              tool_use_id: block.id,
              content: out.text.slice(0, 60000),
              is_error: out.isError,
            });
          }
        }
        messages.push({ role: "user", content: toolResults });
        continue;
      }

      // Accumulate this response's text.
      finalText += resp.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("");

      // If the model ran out of output room mid-answer, continue where it left off.
      if (resp.stop_reason === "max_tokens") {
        messages.push({ role: "assistant", content: resp.content });
        continue;
      }
      ranOut = false;
      break;
    }

    finalText = finalText.trim();
    if (ranOut) {
      // Out of steps: one last call WITHOUT tools, so the person gets what was found so far and
      // what is left, instead of losing the whole turn.
      console.warn(`[ask] ran out of ${MAX_STEPS} steps; writes this turn: ${writes.join(", ") || "none"}`);
      const note = `You have used all ${MAX_STEPS} steps for this message, so you cannot call tools now. In a few short lines tell the person: what you found, what is still left to do, and anything you need from them. Do not claim changes you did not make. End by saying they can reply "continue" and you'll pick up from here.`;
      const last = messages[messages.length - 1];
      if (last?.role === "user" && Array.isArray(last.content)) (last.content as any[]).push({ type: "text", text: note });
      else messages.push({ role: "user", content: note });
      let wrap = "";
      try {
        const resp = await anthropic.messages.create(
          { model: MODEL, max_tokens: 2000, system, tools: anthropicTools as any, tool_choice: { type: "none" } as any, messages },
          { timeout: 150000 }
        );
        recordUsage(MODEL, resp.usage);
        wrap = resp.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("").trim();
      } catch (e: any) {
        console.error("[ask] wrap-up after running out of steps failed:", e?.message || e);
      }
      finalText = [finalText, wrap].filter(Boolean).join("\n\n") || "I ran out of steps before I could finish, and couldn't summarise where I got to. Try splitting the request into smaller parts.";
      // Said by the code, not the model, so it can't be left out or misremembered.
      finalText += `\n\n_${changesLine(writes)}_`;
    }

    // A turn that touched a private board is only remembered in a DM: a channel's memory is
    // shared by everyone who talks to Pidgi there.
    if (turn.private && !isDirectMessage(convoKey)) return finalText;

    // Persist clean text-only history (drop the intra-turn tool calls).
    const updated: Anthropic.MessageParam[] = [
      ...history,
      { role: "user", content: userText },
      { role: "assistant", content: finalText },
    ];
    threadHistory.set(convoKey, updated.slice(-HISTORY_MAX));

    return finalText;
  }

  // Split a (possibly long) answer into Slack-sized pieces (~3000-char limit),
  // breaking on paragraph boundaries.
  function chunkText(text: string): string[] {
    const MAX = 2900;
    const chunks: string[] = [];
    let buf = "";
    for (const para of text.split(/\n{2,}/)) {
      const candidate = buf ? buf + "\n\n" + para : para;
      if (candidate.length <= MAX) {
        buf = candidate;
      } else {
        if (buf) { chunks.push(buf); buf = ""; }
        if (para.length > MAX) {
          for (let i = 0; i < para.length; i += MAX) chunks.push(para.slice(i, i + MAX));
        } else {
          buf = para;
        }
      }
    }
    if (buf) chunks.push(buf);
    return chunks;
  }

  // Deliver the answer by editing the "on it" placeholder into the first piece, then
  // posting any overflow as follow-up messages. Falls back to plain posting if there is
  // no placeholder or the edit fails.
  async function deliver(say: any, ack: any, text: string, threadTs?: string): Promise<void> {
    const chunks = chunkText(text);
    if (!chunks.length) chunks.push("Done.");
    let start = 0;
    if (ack?.ts && ack?.channel) {
      try {
        await slackWeb.chat.update({ channel: ack.channel, ts: ack.ts, text: chunks[0] });
        start = 1;
      } catch {
        /* placeholder edit failed — post everything below as new messages */
      }
    }
    for (let i = start; i < chunks.length; i++) {
      await say({ text: chunks[i], thread_ts: threadTs });
    }
  }

  // ── Slack wiring (Events API / HTTP) ──────────────────────────────────────
  const receiver = new ExpressReceiver({ signingSecret: slackSigningSecret });
  const app = new App({ token: slackBotToken, receiver });
  slackWeb = app.client; // used by create_slack_channel / send_slack_message
  registerLaunchActions(app, { mayWrite: writeAllowed, tl: tlCall });

  // Task capture: "@Pidgi turn this into a task for Laura" → draft card → ✅ → Notion board.
  let taskDeps: TaskDeps | null = null;
  if (taskCaptureEnabled()) {
    let botUserId: string | undefined;
    try {
      const who: any = await app.client.auth.test();
      botUserId = who?.user_id;
    } catch {
      /* only used to leave Pidgi's own messages out of the transcript */
    }
    taskDeps = {
      anthropic,
      model: process.env.TASK_MODEL || MODEL,
      botUserId,
      // The person who asked can confirm their own draft; otherwise the write allowlist applies.
      canConfirm: (userId: string, requesterId: string) => userId === requesterId || writeAllowed(userId),
    };
    registerTaskActions(app, taskDeps);
    registerGtdActions(app, taskDeps);
    console.log("Task capture enabled (draft card → ✅ → Notion board).");
  } else {
    console.log("Task capture disabled (needs NOTION_TOKEN).");
  }

  // Dashbird 🐦 — interactive live dashboard.
  // DASHBOARD_KEY: the team's key, planning only. DASHBOARD_FINANCE_KEY: founders, adds the money.
  const financeKey = (req: any) => !!process.env.DASHBOARD_FINANCE_KEY && req.query.key === process.env.DASHBOARD_FINANCE_KEY;
  function dashKeyOk(req: any, res: any): boolean {
    const key = process.env.DASHBOARD_KEY;
    if (!key) { res.status(404).send("Dashboard disabled (set DASHBOARD_KEY)."); return false; }
    if (req.query.key !== key && !financeKey(req)) { res.status(401).send("Unauthorized"); return false; }
    return true;
  }
  function financeKeyOk(req: any, res: any): boolean {
    if (!financeKey(req)) { res.status(403).send("Not available."); return false; }
    return true;
  }

  // The HTML shell (client fetches /dashboard/data for the live numbers).
  receiver.router.get("/dashboard", (req: any, res: any) => {
    if (!dashKeyOk(req, res)) return;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(renderShell(financeKey(req)));
  });

  // Live JSON for the selected window.
  receiver.router.get("/dashboard/data", async (req: any, res: any) => {
    if (!dashKeyOk(req, res)) return;
    try {
      const weeks = Number(req.query.weeks) || 6;
      const start = typeof req.query.start === "string" ? req.query.start : undefined;
      const data = await gatherDashboardData(mcp, start, weeks);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.json(financeKey(req) ? data : withoutMoney(data));
    } catch (e: any) {
      res.status(500).json({ error: e?.message || String(e) });
    }
  });

  // Per-project finance for the Project finance tab (loaded on demand).
  receiver.router.get("/dashboard/finance", async (req: any, res: any) => {
    if (!financeKeyOk(req, res)) return;
    try {
      const data = await gatherFinanceData(mcp);
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.json(data);
    } catch (e: any) {
      res.status(500).json({ error: e?.message || String(e) });
    }
  });

  // Pidgi API cost + prompt-caching savings (lifetime / day / week), for the finance tab.
  receiver.router.get("/dashboard/usage", (req: any, res: any) => {
    if (!financeKeyOk(req, res)) return;
    try {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.json(summarizeUsage());
    } catch (e: any) {
      res.status(500).json({ error: e?.message || String(e) });
    }
  });

  // Private static page (roadtrip itinerary), served from slackbot/roadtrip.html,
  // gated by the same key as the dashboard so it is not publicly listed or guessable.
  receiver.router.get("/roadtrip", (req: any, res: any) => {
    if (!dashKeyOk(req, res)) return;
    try {
      const html = readFileSync(path.join(__dirname, "roadtrip.html"), "utf8");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(html);
    } catch {
      res.status(404).send("Roadtrip page not found.");
    }
  });

  // Hosted fillable forms (e.g. the OpenTeleRehab WP1 doc). The page ships a window.storage
  // shim that reads/writes here, so the app's own saveState/loadState persist server-side.
  function readJsonBody(req: any, cap = 4_000_000): Promise<any> {
    return new Promise((resolve) => {
      if (req.body && typeof req.body === "object") { resolve(req.body); return; }
      let data = "";
      let tooBig = false;
      req.on("data", (c: any) => { data += c; if (data.length > cap) { tooBig = true; req.destroy(); } });
      req.on("end", () => { if (tooBig) return resolve(null); try { resolve(JSON.parse(data || "{}")); } catch { resolve(null); } });
      req.on("error", () => resolve(null));
    });
  }
  const formId = (req: any) => String(req.params.id || "").replace(/[^a-z0-9_-]/gi, "");

  receiver.router.get("/form/:id", (req: any, res: any) => {
    if (!dashKeyOk(req, res)) return;
    try {
      const html = readFileSync(path.join(__dirname, "forms", `${formId(req)}.html`), "utf8");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(html);
    } catch {
      res.status(404).send("Form not found.");
    }
  });

  receiver.router.get("/form/:id/data", (req: any, res: any) => {
    if (!dashKeyOk(req, res)) return;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.json(loadFormValue(formId(req)));
  });

  receiver.router.post("/form/:id/save", async (req: any, res: any) => {
    if (!dashKeyOk(req, res)) return;
    const body = await readJsonBody(req);
    if (!body || typeof body.value !== "string") {
      res.status(400).json({ error: "expected { value: string }" });
      return;
    }
    try {
      saveFormValue(formId(req), body.value);
      res.json({ ok: true, persistent: formsPersistent() });
    } catch (e: any) {
      res.status(500).json({ error: e?.message || String(e) });
    }
  });

  // Dedupe Slack retries (Slack resends an event if it doesn't get a fast 200).
  const seen = new Set<string>();
  function firstTime(id: string | undefined): boolean {
    if (!id) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    if (seen.size > 1000) seen.clear();
    return true;
  }

  // Channel threads Pidgi has joined (via an @mention). Once it is in a thread, it keeps
  // answering replies there without needing a fresh @mention on every message, so a
  // follow-up like "yes thanks" continues the conversation. Keyed by channel:threadRootTs.
  const activeThreads = new Set<string>();
  function joinThread(channel: string, rootTs: string) {
    activeThreads.add(`${channel}:${rootTs}`);
    if (activeThreads.size > 500) activeThreads.clear();
  }
  function inActiveThread(channel: string, threadTs?: string): boolean {
    return !!threadTs && activeThreads.has(`${channel}:${threadTs}`);
  }

  // convoKey      = where memory is filed (the channel/DM; one continuous memory).
  // replyThreadTs = where the reply is posted: undefined posts at the top level,
  //                 a thread ts posts inside that thread. Callers decide the rule:
  //                 @mentions reply in a thread, plain DMs reply top-level.
  // Keep task captures in the conversation memory, so a follow-up question in the same
  // channel knows what was drafted.
  function remember(convoKey: string, userText: string, answer: string) {
    const history = threadHistory.get(convoKey) ?? [];
    threadHistory.set(
      convoKey,
      [...history, { role: "user" as const, content: userText }, { role: "assistant" as const, content: answer }].slice(-HISTORY_MAX)
    );
  }

  /** Files on a message, when Slack left them off the event. */
  async function messageFiles(channel: string, ts: string): Promise<SlackFileRef[]> {
    try {
      const r: any = await slackWeb.conversations.replies({ channel, ts, limit: 1, inclusive: true });
      const msg = (r?.messages || []).find((m: any) => m?.ts === ts);
      return Array.isArray(msg?.files) ? msg.files : [];
    } catch {
      return [];
    }
  }

  /** The files of the most recent earlier message in this thread that has any. */
  async function threadFiles(channel: string, threadTs: string | undefined, beforeTs: string): Promise<SlackFileRef[]> {
    if (!threadTs) return [];
    try {
      const r: any = await slackWeb.conversations.replies({ channel, ts: threadTs, limit: 100 });
      const msgs = (r?.messages || []).filter((m: any) => Number(m?.ts) < Number(beforeTs) && Array.isArray(m?.files) && m.files.length);
      const last = msgs[msgs.length - 1];
      return last ? last.files : [];
    } catch {
      return [];
    }
  }

  /** Download and extract each file (PDF, Word, text). Failures become a note the model passes on. */
  async function readAttachments(files: SlackFileRef[]): Promise<string[]> {
    const out: string[] = [];
    for (const f of files.slice(0, ATTACH_MAX_FILES)) {
      let x: ExtractedFile;
      try {
        x = await extractText(f, await downloadSlackFile(f, slackBotToken));
      } catch (e: any) {
        x = { name: f.name || f.title || "attachment", ok: false, text: "", chars: 0, note: `download failed: ${e?.message || e}` };
      }
      if (x.ok) x.text = normalise(x.text);
      console.log(`[attach] ${x.name}: ${x.ok ? `${x.chars} chars` : x.note}`);
      out.push(attachmentBlock(x));
    }
    if (files.length > ATTACH_MAX_FILES) out.push(`[${files.length - ATTACH_MAX_FILES} more attachment(s) not read: I read at most ${ATTACH_MAX_FILES} per message]`);
    return out;
  }

  async function handle(text: string, slackUserId: string, say: any, convoKey: string, replyThreadTs?: string, ev?: any, files: SlackFileRef[] = []) {
    const cleaned = text.replace(/<@[A-Z0-9]+>/g, "").trim();
    if (!cleaned && files.length) {
      // Just a file, no words: read it and ask what to do with it.
      return handle("(no message, only the attached file: say what it is in one line and ask what I want done with it)", slackUserId, say, convoKey, replyThreadTs, ev, files);
    }
    if (!cleaned) {
      await say({ text: "Ask me about the team's planning, capacity, projects or reservations.", thread_ts: replyThreadTs });
      return;
    }
    if (doveTrigger(cleaned)) {
      const line = PIGEON_LINES[Math.floor(Math.random() * PIGEON_LINES.length)];
      // Whole sentence IS the link, so the raw URL is never shown. No unfurl.
      await say({
        text: `<${DOVE_GIF}|${line}>`,
        thread_ts: replyThreadTs,
        unfurl_links: false,
        unfurl_media: false,
      });
      return;
    }
    // ── Modes: a hashtag or emoji at the very start (see modes.ts). #plan and #coach stick to the thread.
    const parsed = parseMode(cleaned);
    const tkey = threadKey(ev?.channel || convoKey, replyThreadTs);
    const mayMothership = async () => boardsFor((await resolveIdentity(slackUserId))?.email || "", loadBoards()).some((b) => b.key === "mothership");
    if (parsed.mode === "help") {
      const me = await resolveIdentity(slackUserId);
      await say({ text: overviewText({ gtd: await mayMothership(), launch: writeAllowed(slackUserId) && isFinanceViewer(me?.email) }), thread_ts: replyThreadTs });
      return;
    }
    let mode: ModeKey | null = null;
    let body = cleaned;
    if (parsed.mode === "done") {
      const was = stickyMode(tkey);
      setSticky(tkey, null);
      if (!parsed.rest) {
        await say({ text: was ? `${modeDef(was).emoji} ${modeDef(was).name} mode is off. Back to normal questions.` : "No mode was on here. Ask away.", thread_ts: replyThreadTs });
        return;
      }
      body = parsed.rest;
    } else if (parsed.mode) {
      mode = parsed.mode;
      body = parsed.rest;
      setSticky(tkey, mode); // a non-sticky mode switches a sticky one off
    } else {
      mode = stickyMode(tkey);
      if (mode) touchSticky(tkey);
    }
    if (mode === "launch") {
      const me = await resolveIdentity(slackUserId);
      if (!writeAllowed(slackUserId) || !isFinanceViewer(me?.email)) {
        await say({ text: "🚀 Launching a project is for Niels and Jonas. Ask one of them.", thread_ts: replyThreadTs });
        return;
      }
      if (!isDirectMessage(ev?.channel || convoKey)) {
        await say({ text: "🚀 Let's do the launch in our DM: the card shows the money side, and that stays out of channels.", thread_ts: replyThreadTs });
        return;
      }
    }
    if (!body && !files.length && parsed.mode && parsed.mode !== "done") {
      const intro: Record<ModeKey, string> = {
        plan: "🗓️ Plan mode is on in this thread. Which project are we planning? I'll keep one draft here and write nothing until you say *push the plan*. `#done` ends it.",
        coach: "🧭 Coach mode is on in this thread. What's on your mind about your planning? I only look, I don't change anything. `#done` ends it.",
        task: "",
        gtd: "",
        launch: "🚀 Which deal? Attach the offer or name the client, and I'll prepare the launch card.",
      };
      if (intro[parsed.mode]) {
        await say({ text: intro[parsed.mode], thread_ts: replyThreadTs });
        return;
      }
    }
    if (mode === "task" && !body) body = "turn the conversation above into a task";
    if (mode === "launch" && !body) body = "make a Teamleader project based on the attached offer";

    // "GTD": Niels's meeting recordings → draft cards. Only for whoever may read Mothership
    // (where the recordings sit), and only in a DM, so the recordings stay between them and Pidgi.
    let gtd = mode === "gtd" ? parseGtd(`GTD ${body}`) : mode ? null : parseGtd(body);
    // A recording's Notion link pasted on its own in the DM also means GTD on that recording.
    const pasted = !gtd && !mode && ev && taskDeps && isDirectMessage(convoKey) ? bareNotionLink(body) : null;
    if (pasted) {
      const who = await resolveIdentity(slackUserId);
      const owner = boardsFor(who?.email || "", loadBoards()).some((b) => b.key === "mothership");
      if (owner && (await isRecordingPage(pasted))) gtd = { query: null, pageId: pasted };
    }
    if (gtd && ev && taskDeps) {
      const who = await resolveIdentity(slackUserId);
      if (!boardsFor(who?.email || "", loadBoards()).some((b) => b.key === "mothership")) {
        await say({ text: PRIVATE_REPLY, thread_ts: replyThreadTs });
        return;
      }
      if (!isDirectMessage(convoKey)) {
        await say({ text: "GTD only works in our DM, so your recordings stay between us.", thread_ts: replyThreadTs });
        return;
      }
      try {
        const r = await runGtd(slackWeb, taskDeps, { channel: ev.channel, ts: ev.ts, user: slackUserId, text: ev.text || text, channel_type: ev.channel_type, thread_ts: ev.thread_ts }, gtd, replyThreadTs);
        if (r.kind === "handled") remember(convoKey, cleaned, r.summary);
      } catch (e: any) {
        console.error("[gtd] failed:", e?.message || e);
        await say({ text: `GTD failed: ${e?.message || e}`, thread_ts: replyThreadTs });
      }
      return;
    }
    // Someone naming a private board they're not part of gets one neutral line, and the
    // question never reaches the model or the memory.
    // Touchdown is the exception: anyone may ask to ADD to it, which task capture handles (and
    // a question about it is refused there too).
    const asker = await resolveIdentity(slackUserId);
    const askerEmail = asker?.email || "";
    // Board cards only on an explicit ask (#task, or "add/put ... on the board"), never in plan or coach,
    // so "the tasks for this project" in a scoping chat no longer turns into Notion cards.
    const wantsCard = !!(ev && taskDeps) && (mode === "task" || (!mode && isExplicitTaskRequest(body)));
    if (
      mentionsHiddenBoard(body, askerEmail, undefined, { exceptAddable: true }) ||
      (mentionsHiddenBoard(body, askerEmail) && !wantsCard)
    ) {
      await say({ text: PRIVATE_REPLY, thread_ts: replyThreadTs });
      return;
    }
    // Immediate acknowledgement so the team knows Pidgi is working. This same message
    // is then edited into the final answer, so it never leaves clutter behind.
    let ack: any = null;

    // Task capture first when the message talks about tasks. If it turns out to be a
    // question ABOUT tasks, its placeholder is reused and the normal brain answers.
    if (wantsCard) {
      try {
        const r = await runTaskCapture(
          slackWeb,
          taskDeps!,
          { channel: ev.channel, ts: ev.ts, thread_ts: ev.thread_ts, user: slackUserId, text: mode === "task" ? body : ev.text || text, channel_type: ev.channel_type },
          replyThreadTs
        );
        if (r.kind === "handled") {
          if (!r.private || isDirectMessage(convoKey)) remember(convoKey, body, r.summary);
          return;
        }
        if (r.ack) {
          ack = r.ack;
          try {
            await slackWeb.chat.update({ channel: ack.channel, ts: ack.ts, text: `${mode ? modeDef(mode).emoji : "🕊️"} On it — give me a minute…` });
          } catch {
            /* the answer will still replace it */
          }
        }
      } catch (e: any) {
        console.error("[tasks] capture failed, falling back to the normal flow:", e?.message || e);
      }
    }

    if (!ack) {
      try {
        ack = await say({ text: `${mode ? modeDef(mode).emoji : "🕊️"} On it — give me a minute…`, thread_ts: replyThreadTs });
      } catch {
        /* if the ack can't be posted, we just deliver normally below */
      }
    }
    try {
      const identity = await resolveIdentity(slackUserId);
      // Files on the message, or (when the message points at one) the latest file earlier in the thread.
      let attached = files;
      if (!attached.length && ev && (REFERS_TO_FILE.test(body) || mode === "launch")) attached = await threadFiles(ev.channel, ev.thread_ts, ev.ts);
      const blocks = attached.length ? await readAttachments(attached) : [];
      const userText = blocks.length ? `${body}\n\n${blocks.join("\n\n")}` : body;
      const modeArg = mode === "plan" || mode === "coach" || mode === "launch" ? { key: mode, push: mode === "plan" && isPushPlan(body) } : null;
      let answer = await ask(userText, slackUserId, convoKey, identity, ev?.channel ? { channel: ev.channel, thread_ts: replyThreadTs } : undefined, modeArg);
      // Defensive: strip any stray legacy token that may linger in memory.
      answer = answer.split("<<DETAIL_FOLLOWUP>>").join("").trim();
      // Last line of defence: an answer that names a private board this person isn't part of.
      answer = scrubPrivate(answer, identity?.email || "");
      // And for money: outside a founder's DM, no amount leaves Pidgi, whatever the model wrote.
      if (!mayDiscussMoney(identity?.email, ev?.channel || convoKey)) answer = redactMoney(answer);
      await deliver(say, ack, answer, replyThreadTs);
    } catch (e: any) {
      const msg = `Something went wrong: ${e?.message || e}`;
      if (ack?.ts && ack?.channel) {
        try {
          await slackWeb.chat.update({ channel: ack.channel, ts: ack.ts, text: msg });
          return;
        } catch {
          /* fall through to posting a new message */
        }
      }
      await say({ text: msg, thread_ts: replyThreadTs });
    }
  }

  app.event("app_mention", async ({ event, say }) => {
    const e: any = event;
    if (!firstTime(`${e.channel}:${e.ts}`)) return;
    // @mention: reply in a thread (under the mention, or the existing thread) and remember
    // this thread so later replies in it continue without needing another @mention.
    const root = e.thread_ts || e.ts;
    joinThread(e.channel, root);
    const files: SlackFileRef[] = Array.isArray(e.files) && e.files.length ? e.files : await messageFiles(e.channel, e.ts);
    await handle(e.text || "", e.user, say, e.channel, root, e, files);
  });

  app.event("message", async ({ event, say }) => {
    const e: any = event;
    // A message with a file arrives with subtype "file_share"; every other subtype is ignored.
    if (e.bot_id || (e.subtype && e.subtype !== "file_share")) return;
    if (!firstTime(`${e.channel}:${e.ts}`)) return;
    const files: SlackFileRef[] = Array.isArray(e.files) ? e.files : [];
    if (e.channel_type === "im") {
      // Plain DM: full assistant, reply top-level (stay in a thread only if in one).
      await handle(e.text || "", e.user, say, e.channel, e.thread_ts, e, files);
      return;
    }
    // In a channel thread Pidgi has already joined, keep answering follow-ups (e.g. "yes
    // thanks") without a fresh @mention, and reply inside that same thread.
    if (inActiveThread(e.channel, e.thread_ts)) {
      await handle(e.text || "", e.user, say, e.channel, e.thread_ts, e, files);
      return;
    }
    // Otherwise Pidgi stays silent on normal channel chatter, EXCEPT a solo 🕊️ summon.
    const channelText = (e.text || "").replace(/<@[A-Z0-9]+>/g, "").trim();
    if (doveTrigger(channelText)) {
      await handle(e.text || "", e.user, say, e.channel, e.thread_ts);
    }
  });

  await app.start(PORT);
  console.log(`⚡ Peak Nine Teamleader Slack bot running on port ${PORT} (Events API).`);
  console.log(`   Slack Event Subscriptions Request URL: https://<your-host>/slack/events`);
  if (WRITE_ALLOWLIST.length === 0) {
    console.log("WARNING: SLACK_WRITE_ALLOWLIST is empty — every user can run write actions. Set it to lock writes down.");
  } else {
    console.log(`Write actions limited to ${WRITE_ALLOWLIST.length} allowlisted user(s).`);
  }
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
