/**
 * The margin chain: at least 40% of every project's revenue is margin, the rest (the internal budget)
 * is time, split per task. This file turns that into hours and checks it.
 *
 *   - Cost rates come from PIDGI_COST_RATES ("email=€ per hour,..."), never from the repo, so
 *     whoever reads the code doesn't see them.
 *   - At launch nobody is assigned yet, so the offer's hours are costed at the team average
 *     (everyone with a rate except the founders). Over the internal budget → a warning, not a block.
 *   - Once people are planned, each task's hours budget (its Teamleader estimate) is compared with
 *     planned and tracked hours, and, for the founders only, each gate's cost with its internal budget.
 */
import { financeViewers } from "./money.js";

export function costRates(env: Record<string, string | undefined> = process.env): Map<string, number> {
  const out = new Map<string, number>();
  for (const part of String(env.PIDGI_COST_RATES || "").split(/[,;\n]/)) {
    const m = /^\s*([^=:\s]+@[^=:\s]+)\s*[=:]\s*([\d.]+)\s*$/.exec(part);
    if (m && Number(m[2]) > 0) out.set(m[1].toLowerCase(), Number(m[2]));
  }
  return out;
}

export function rateFor(email: string | null | undefined, rates = costRates()): number | null {
  return (email && rates.get(email.toLowerCase())) || null;
}

/** Average €/h of the team (founders left out), or null when no rates are set. */
export function teamAverageRate(rates = costRates()): number | null {
  const founders = new Set(financeViewers());
  const team = [...rates].filter(([e]) => !founders.has(e)).map(([, r]) => r);
  return team.length ? team.reduce((s, r) => s + r, 0) / team.length : null;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (n: number) => Math.round(n * 100);

// ── At launch ────────────────────────────────────────────────────────────────

export interface GateForCheck {
  title: string;
  revenue: number;
  internalBudget: number;
  placeholder: boolean;
  hours: number; // offer hours, tasks without hours count as 0
  tasksWithoutHours: number;
}

/** Warnings for the launch card (founders' DM only). Warn, never block. */
export function launchMarginWarnings(gates: GateForCheck[], avg = teamAverageRate()): string[] {
  if (!avg) return ["No cost rates are set (PIDGI_COST_RATES), so I couldn't check the hours against the 40% margin."];
  const out: string[] = [];
  for (const g of gates) {
    if (g.placeholder || g.revenue <= 0) continue;
    const cost = g.hours * avg;
    const fits = g.internalBudget / avg;
    if (cost > g.internalBudget) {
      const margin = 1 - cost / g.revenue;
      out.push(
        `"${g.title}": the offer's ${round1(g.hours)}h cost about €${Math.round(cost)} at the team average (€${round1(avg)}/h), more than the internal budget. That leaves about ${pct(margin)}% margin instead of 40%. The budget covers about ${round1(fits)}h.`
      );
    }
    if (g.tasksWithoutHours) out.push(`"${g.title}": ${g.tasksWithoutHours} task(s) have no hours, so the margin check for this gate is incomplete.`);
  }
  return out;
}

// ── Once people are planned ──────────────────────────────────────────────────

export interface HoursInput {
  revenue: number;
  internalBudget: number;
  /** Tracked time on the whole project (Teamleader keeps it per project), in minutes. */
  trackedMin: number | null;
  tasks: { title: string; estimateMin: number | null; planned: { email: string | null; minutes: number }[] }[];
}

export interface TaskHours {
  title: string;
  budget_h: number | null;
  planned_h: number;
  left_h: number | null;
  over: boolean;
  planned_by: { who: string; hours: number }[];
}
export interface ProjectHours {
  budget_h: number;
  planned_h: number;
  tracked_h: number | null;
  tasks: TaskHours[];
  /** Founders only. */
  money?: { revenue: number; internal_budget: number; planned_cost: number; margin_pct: number | null; over_budget: boolean };
}

export function projectHours(input: HoursInput, opts: { money: boolean; rates?: Map<string, number>; names?: Map<string, string> }): { project: ProjectHours; warnings: string[] } {
  const rates = opts.rates || costRates();
  const name = (e: string | null) => (e && opts.names?.get(e.toLowerCase())) || e || "someone without an email";
  const warnings: string[] = [];
  const noRate = new Set<string>();
  let cost = 0;
  const tasks: TaskHours[] = input.tasks.map((t) => {
    const per = new Map<string | null, number>();
    for (const p of t.planned) per.set(p.email, (per.get(p.email) || 0) + p.minutes);
    let planned = 0;
    for (const [email, min] of per) {
      planned += min;
      const r = rateFor(email, rates);
      if (r) cost += (min / 60) * r;
      else if (min > 0) noRate.add(name(email));
    }
    const budget = t.estimateMin === null ? null : t.estimateMin / 60;
    const row: TaskHours = {
      title: t.title,
      budget_h: budget === null ? null : round1(budget),
      planned_h: round1(planned / 60),
      left_h: budget === null ? null : round1(budget - planned / 60),
      over: budget !== null && planned / 60 > budget + 0.01,
      planned_by: [...per].map(([e, m]) => ({ who: name(e), hours: round1(m / 60) })),
    };
    if (row.over) warnings.push(`"${row.title}" has ${row.planned_h}h planned against ${row.budget_h}h budgeted.`);
    if (budget === null && planned > 0) warnings.push(`"${row.title}" has no hours budget but ${row.planned_h}h planned.`);
    return row;
  });
  const project: ProjectHours = {
    budget_h: round1(tasks.reduce((s, t) => s + (t.budget_h || 0), 0)),
    planned_h: round1(tasks.reduce((s, t) => s + t.planned_h, 0)),
    tracked_h: input.trackedMin === null ? null : round1(input.trackedMin / 60),
    tasks,
  };
  if (project.tracked_h !== null && project.tracked_h > project.budget_h && project.budget_h > 0) {
    warnings.push(`${project.tracked_h}h is already tracked on the project, more than the ${project.budget_h}h budgeted across its tasks.`);
  }
  if (opts.money) {
    const c = Math.round(cost);
    const margin = input.revenue > 0 ? pct(1 - c / input.revenue) : null;
    project.money = { revenue: input.revenue, internal_budget: input.internalBudget, planned_cost: c, margin_pct: margin, over_budget: c > input.internalBudget };
    if (project.money.over_budget) warnings.push(`Planned cost €${c} is over the internal budget of €${Math.round(input.internalBudget)}: about ${margin}% margin instead of 40%.`);
    if (noRate.size) warnings.push(`No cost rate for ${[...noRate].join(", ")}, so their hours aren't in the cost.`);
  }
  return { project, warnings };
}
