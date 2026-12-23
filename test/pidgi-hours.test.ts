import { describe, it, expect } from "vitest";
import { costRates, rateFor, teamAverageRate, launchMarginWarnings, projectHours } from "../slackbot/hours.js";

const ENV = {
  PIDGI_COST_RATES:
    "laura@peaknine.studio=75, bertille@peaknine.studio=75, diego@peaknine.studio=81.25, sankhya@peaknine.studio=40, niels@peaknine.studio=125, jonas@peaknine.studio=125",
};
const rates = costRates(ENV);

describe("rates", () => {
  it("reads them from the environment", () => {
    expect(rateFor("Diego@peaknine.studio", rates)).toBe(81.25);
    expect(rateFor("someone@else.be", rates)).toBeNull();
    expect(costRates({}).size).toBe(0);
  });
  it("team average leaves the founders out", () => {
    expect(teamAverageRate(rates)).toBeCloseTo((75 + 75 + 81.25 + 40) / 4, 5);
    expect(teamAverageRate(new Map())).toBeNull();
  });
});

describe("launch check (warn only)", () => {
  const avg = teamAverageRate(rates)!; // ≈ 67.81
  it("warns when the offer's hours cost more than the internal budget", () => {
    // €10.000 revenue → €6.000 internal budget → ≈ 88.5h fits at the average
    const w = launchMarginWarnings([{ title: "Gate 1", revenue: 10000, internalBudget: 6000, placeholder: false, hours: 100, tasksWithoutHours: 0 }], avg);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/Gate 1/);
    expect(w[0]).toMatch(/32% margin/); // 1 - 6781/10000
    expect(w[0]).toMatch(/88.5h/);
  });
  it("stays quiet when it fits, and skips placeholders", () => {
    expect(launchMarginWarnings([{ title: "Gate 1", revenue: 10000, internalBudget: 6000, placeholder: false, hours: 80, tasksWithoutHours: 0 }], avg)).toEqual([]);
    expect(launchMarginWarnings([{ title: "Gate 3", revenue: 0, internalBudget: 0, placeholder: true, hours: 0, tasksWithoutHours: 1 }], avg)).toEqual([]);
  });
  it("says so when rates are missing or hours are", () => {
    expect(launchMarginWarnings([], null)[0]).toMatch(/No cost rates/);
    const w = launchMarginWarnings([{ title: "Gate 2", revenue: 5000, internalBudget: 3000, placeholder: false, hours: 10, tasksWithoutHours: 2 }], avg);
    expect(w[0]).toMatch(/2 task\(s\) have no hours/);
  });
});

describe("project hours", () => {
  const input = {
    revenue: 10000,
    internalBudget: 6000,
    trackedMin: 30 * 60,
    tasks: [
      { title: "Field research", estimateMin: 40 * 60, planned: [{ email: "laura@peaknine.studio", minutes: 24 * 60 }, { email: "diego@peaknine.studio", minutes: 24 * 60 }] },
      { title: "Synthesis", estimateMin: 16 * 60, planned: [{ email: "sankhya@peaknine.studio", minutes: 8 * 60 }] },
      { title: "Extra", estimateMin: null, planned: [{ email: "niels@peaknine.studio", minutes: 8 * 60 }] },
    ],
  };
  it("gives hours per task and flags overruns, without money for the team", () => {
    const r = projectHours(input, { money: false, rates });
    expect(r.project.money).toBeUndefined();
    expect(r.project.budget_h).toBe(56);
    expect(r.project.planned_h).toBe(64);
    expect(r.project.tracked_h).toBe(30);
    expect(r.project.tasks[0]).toMatchObject({ title: "Field research", budget_h: 40, planned_h: 48, left_h: -8, over: true });
    expect(r.project.tasks[1]).toMatchObject({ left_h: 8, over: false });
    expect(r.warnings.join(" ")).toMatch(/Field research.*48h planned against 40h/);
    expect(r.warnings.join(" ")).toMatch(/Extra.*no hours budget/);
    expect(JSON.stringify(r)).not.toMatch(/€|cost|margin|budget of/i);
  });
  it("adds cost and margin for the founders", () => {
    const r = projectHours(input, { money: true, rates });
    // 24×75 + 24×81.25 + 8×40 + 8×125 = 1800 + 1950 + 320 + 1000 = 5070
    expect(r.project.money).toEqual({ revenue: 10000, internal_budget: 6000, planned_cost: 5070, margin_pct: 49, over_budget: false });
    const over = projectHours({ ...input, internalBudget: 5000 }, { money: true, rates });
    expect(over.project.money!.over_budget).toBe(true);
    expect(over.warnings.join(" ")).toMatch(/over the internal budget/);
  });
  it("names people without a rate", () => {
    const r = projectHours({ ...input, tasks: [{ title: "X", estimateMin: 60, planned: [{ email: "new@peaknine.studio", minutes: 60 }] }] }, { money: true, rates });
    expect(r.warnings.join(" ")).toMatch(/No cost rate for new@peaknine.studio/);
  });
});
