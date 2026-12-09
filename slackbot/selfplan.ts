/**
 * Self-service planning: people who are NOT on the write allowlist, but may change their OWN
 * Teamleader planning (book, move and delete reservations assigned to them), nothing else.
 *
 * Who: PLANNING_SELF_SERVICE (comma-separated emails), default sankhya@peaknine.studio.
 * Their Slack email is matched to a Teamleader user by email.
 *
 * Enforced in code, not left to the model:
 *   - create: the reservation must be assigned to that person (user, not a team)
 *   - update: the reservation must be theirs now, and may not be reassigned to someone else
 *   - delete: the reservation must be theirs
 * "Theirs" is checked by listing their own reservations (a year back to a year ahead) and finding
 * the id there, because Teamleader has no call that fetches one reservation by id.
 */

export const SELF_PLANNING_TOOLS = new Set([
  "teamleader_create_reservation",
  "teamleader_update_reservation",
  "teamleader_delete_reservation",
]);

export function selfPlanners(): string[] {
  const raw = process.env.PLANNING_SELF_SERVICE ?? "sankhya@peaknine.studio";
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isSelfPlanner(email: string | undefined | null): boolean {
  const e = String(email || "").trim().toLowerCase();
  return !!e && selfPlanners().includes(e);
}

/** Calls one Teamleader MCP tool (without the "teamleader_" prefix) and returns its parsed JSON. */
export type Tl = (tool: string, args: any) => Promise<any>;

const ONLY_OWN = "You can only change your own planning in Teamleader.";

/** The Teamleader user id for an email, or null. */
export async function teamleaderUserId(email: string, tl: Tl): Promise<string | null> {
  const want = email.trim().toLowerCase();
  for (let page = 1; page <= 5; page++) {
    const r = await tl("list_users", { page, page_size: 100 });
    const users: any[] = r?.data || [];
    const hit = users.find((u) => String(u?.email || "").trim().toLowerCase() === want);
    if (hit?.id) return String(hit.id);
    if (users.length < 100) break;
  }
  return null;
}

const isoDay = (offsetDays: number) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

/** Is reservation `id` assigned to this Teamleader user (searching a year back to a year ahead)? */
export async function ownsReservation(id: string, userId: string, tl: Tl): Promise<boolean> {
  for (let page = 1; page <= 30; page++) {
    const r = await tl("list_reservations", {
      assignees: [{ type: "user", id: userId }],
      start_date: isoDay(-365),
      end_date: isoDay(365),
      page,
      page_size: 100,
    });
    const batch: any[] = r?.data || [];
    if (batch.some((x) => String(x?.id) === id)) return true;
    if (batch.length < 100) break;
  }
  return false;
}

/**
 * May this self-planner run this tool with this input? null = yes, otherwise the reason (shown to
 * the model, which passes it on).
 */
export async function checkSelfPlanning(tool: string, input: any, email: string, tl: Tl): Promise<string | null> {
  if (!SELF_PLANNING_TOOLS.has(tool)) return `${ONLY_OWN} Anything else that changes Teamleader needs Niels or Jonas.`;
  let me: string | null;
  try {
    me = await teamleaderUserId(email, tl);
  } catch (e: any) {
    return `I couldn't check who you are in Teamleader (${e?.message || e}), so I didn't change anything.`;
  }
  if (!me) return `I can't find a Teamleader user with your email (${email}), so I can't tell which planning is yours. Ask Niels to check your Teamleader email.`;

  if (tool === "teamleader_create_reservation") {
    if (input?.assignee_type !== "user" || String(input?.assignee_id || "") !== me) {
      return `${ONLY_OWN} This block would be booked for someone else (or a team), so I didn't book it.`;
    }
    return null;
  }

  // Update or delete: the reservation must be theirs now.
  const id = String(input?.id || "");
  if (!id) return "Which reservation? I need its id.";
  if (tool === "teamleader_update_reservation" && (input?.assignee_id || input?.assignee_type)) {
    if (input?.assignee_type !== "user" || String(input?.assignee_id || "") !== me) {
      return `${ONLY_OWN} Moving a block to someone else needs Niels or Jonas.`;
    }
  }
  let mine = false;
  try {
    mine = await ownsReservation(id, me, tl);
  } catch (e: any) {
    return `I couldn't check whether that block is yours (${e?.message || e}), so I didn't change it.`;
  }
  if (!mine) return `${ONLY_OWN} That block isn't in your planning (I looked a year back and a year ahead), so I didn't change it.`;
  return null;
}

/** For the system prompt, so the model doesn't try what the code will refuse. */
export function selfPlanningLine(): string {
  return ` This person may change Teamleader planning ONLY for themselves: book, move or delete reservations assigned to them. They can't change anyone else's planning, reassign a block to someone else, or change deals, projects, quotations or other Teamleader records; say so instead of trying. Reading is open as usual. The usual rules still apply: show the plan and get their go before booking.`;
}
