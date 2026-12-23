/**
 * Hard limit: never plan more time on a task than its estimate.
 *
 * This sits in the booking tools themselves, not in a prompt, so it holds for everyone and
 * every client of this server. If the numbers can't be read, or the task has no estimate,
 * nothing is booked.
 *
 * One exception: Peak Nine's own internal work and holidays (INTERNAL_PROJECTS). Those tasks have
 * no sold hours to protect.
 */

import type { TeamleaderClient } from "./api/client.js";

type Client = Pick<TeamleaderClient, "request">;
type Duration = { unit?: string; value?: number } | null | undefined;
type Reservation = { id: string; plannable_item?: { id?: string }; duration?: Duration };

/** Exact project titles in Teamleader. A renamed or similar-looking project falls under the limit. */
const INTERNAL_PROJECTS = new Set(["peak nine - internal work", "peak nine - holidays / ooo"]);

const PAGE = 100;
const MAX_PAGES = 100;

/** Start of every refusal, so callers can recognise it. */
export const OVER_LIMIT = "NOT BOOKED (task hours limit)";

function minutesOf(d: Duration): number | null {
  return d && typeof d.value === "number" && (d.unit ?? "minutes") === "minutes" ? d.value : null;
}

const hours = (min: number): string => `${Math.round((min / 60) * 100) / 100}h`;

function refuse(why: string): Error {
  return new Error(
    `${OVER_LIMIT}: ${why} This limit holds for everyone on client work. Don't raise the estimate, use another task or split the block to get around it: tell the person how many hours are left and let them decide.`
  );
}

async function allReservations(client: Client, filter: Record<string, unknown>): Promise<Reservation[]> {
  const out: Reservation[] = [];
  for (let number = 1; number <= MAX_PAGES; number++) {
    const r = await client.request<{ data?: Reservation[] }>({
      endpoint: "reservations.list",
      body: { filter, page: { number, size: PAGE } },
    });
    if (!Array.isArray(r?.data)) throw refuse("Teamleader's planned blocks could not be read.");
    out.push(...r.data);
    if (r.data.length < PAGE) return out;
  }
  throw refuse("there are too many planned blocks to check them all.");
}

// One booking at a time: two at once could each see the same free hours.
let queue: Promise<unknown> = Promise.resolve();
export function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

/** Is this task in one of our internal projects? Any doubt or failed read counts as no. */
async function isInternal(client: Client, taskId: string | undefined): Promise<boolean> {
  if (!taskId) return false;
  try {
    const task = await client.request<{ data?: { project?: { id?: string } | null } }>({ endpoint: "tasks.info", body: { id: taskId } });
    const id = task?.data?.project?.id;
    if (!id) return false;
    const project = await client.request<{ data?: { title?: string } }>({ endpoint: "projects-v2/projects.info", body: { id } });
    return INTERNAL_PROJECTS.has(String(project?.data?.title ?? "").trim().replace(/\s+/g, " ").toLowerCase());
  } catch {
    return false;
  }
}

/** Throws when adding `added` minutes would put the task over its estimate. */
async function assertRoom(client: Client, itemId: string, added: number): Promise<void> {
  const info = await client.request<{ data?: { source?: { type?: string; id?: string }; total_duration?: Duration; planned_duration?: Duration } }>({
    endpoint: "plannableItems.info",
    body: { id: itemId },
  });
  const source = info?.data?.source;
  if (source?.type === "task" && (await isInternal(client, source.id))) return;
  const total = minutesOf(info?.data?.total_duration);
  if (!total || total <= 0) throw refuse("this task has no time estimate in Teamleader, so there are no hours to book against.");
  const listed = await allReservations(client, { plannable_item_ids: [itemId] });
  let sum = 0;
  for (const r of listed) {
    const m = minutesOf(r.duration);
    if (m === null) throw refuse("the length of a planned block could not be read.");
    sum += m;
  }
  // The stricter of Teamleader's own total and the sum of the blocks.
  const planned = Math.max(minutesOf(info?.data?.planned_duration) ?? 0, sum);
  if (planned + added > total) {
    throw refuse(`the task has ${hours(total)} estimated and ${hours(planned)} already planned, so ${hours(Math.max(0, total - planned))} left. This would add ${hours(added)}.`);
  }
}

export async function assertCanCreate(client: Client, itemId: string, minutes: number): Promise<void> {
  if (!Number.isFinite(minutes) || minutes <= 0) throw refuse("a block needs a length above zero.");
  await assertRoom(client, itemId, minutes);
}

/** Only a longer block needs room: moving, reassigning or shortening adds no hours. */
export async function assertCanResize(client: Client, reservationId: string, minutes: number, now = new Date()): Promise<void> {
  if (!Number.isFinite(minutes) || minutes <= 0) throw refuse("a block needs a length above zero.");
  // Teamleader has no call that fetches one reservation by id, so look for it two years either way.
  const day = (years: number) => new Date(now.getTime() + years * 365 * 86400000).toISOString().slice(0, 10);
  const all = await allReservations(client, { start_date: day(-2), end_date: day(2), source_types: ["task"] });
  const current = all.find((r) => r.id === reservationId);
  const old = minutesOf(current?.duration);
  const itemId = current?.plannable_item?.id;
  if (old === null || !itemId) throw refuse("the existing block could not be found, so its task can't be checked.");
  if (minutes > old) await assertRoom(client, itemId, minutes - old);
}
