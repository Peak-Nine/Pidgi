import { describe, it, expect, afterEach } from "vitest";
import {
  isFinanceViewer,
  mayDiscussMoney,
  containsMoney,
  redactMoney,
  isMoneyTool,
  stripMoneyFields,
  stripMoneyText,
  sharedWriteProblem,
} from "../slackbot/money.js";
import { withoutMoney } from "../slackbot/dashboard.js";

afterEach(() => {
  delete process.env.FINANCE_VIEWERS;
});

describe("who may see money", () => {
  it("Niels and Jonas, only in a DM", () => {
    expect(isFinanceViewer("niels@peaknine.studio")).toBe(true);
    expect(isFinanceViewer("Jonas@PeakNine.studio")).toBe(true);
    expect(isFinanceViewer("sankhya@peaknine.studio")).toBe(false);
    expect(mayDiscussMoney("niels@peaknine.studio", "D0AU3S51GAD")).toBe(true);
    expect(mayDiscussMoney("niels@peaknine.studio", "C123")).toBe(false);
    expect(mayDiscussMoney("laura@peaknine.studio", "D123")).toBe(false);
    expect(mayDiscussMoney(null, "D123")).toBe(false);
  });
  it("FINANCE_VIEWERS overrides the list", () => {
    process.env.FINANCE_VIEWERS = "a@x.be";
    expect(isFinanceViewer("niels@peaknine.studio")).toBe(false);
    expect(isFinanceViewer("a@x.be")).toBe(true);
  });
});

describe("spotting amounts", () => {
  it("finds money in its usual shapes", () => {
    for (const t of ["€950", "€ 1.500", "it's €10k", "8.475 EUR", "950 euro per day", "EUR 9975", "dagtarief 950", "the budget is 12000", "a margin of 40%", "40% marge", "hourly rate: 95"]) {
      expect(containsMoney(t), t).toBe(true);
    }
  });
  it("leaves planning numbers alone", () => {
    for (const t of ["40h on field research", "budget left for 3 days", "the pilot costs 2 weeks", "10,5 days", "Gate 1 starts 1 December", "80% booked next week", "rate of 3 tasks a day"]) {
      expect(containsMoney(t), t).toBe(false);
    }
  });
  it("redacts amounts and keeps the words", () => {
    expect(redactMoney("Recma signed for €8.475, start in December")).toBe("Recma signed for € (hidden), start in December");
    expect(redactMoney("their budget is 12000 so keep it lean")).not.toMatch(/12000/);
  });
});

describe("tools", () => {
  it("flags Teamleader money tools", () => {
    for (const n of ["teamleader_get_deal", "teamleader_list_deals", "teamleader_get_quotation", "teamleader_list_invoices", "teamleader_list_products"]) expect(isMoneyTool(n), n).toBe(true);
    for (const n of ["teamleader_get_project_v2", "teamleader_create_reservation", "teamleader_list_users", "notion_search"]) expect(isMoneyTool(n), n).toBe(false);
  });
  it("strips money fields from results and keeps planning", () => {
    const project = {
      id: "p1",
      title: "Recma",
      created_at: "2026-11-01",
      external_budget: { amount: 9975, currency: "EUR" },
      price: { amount: 8475, currency: "EUR" },
      margin_percentage: 40,
      estimated_duration: { value: 4200, unit: "min" },
      total_minutes: 600,
      groups: [{ title: "Gate 1", fixed_price: { amount: 5000, currency: "EUR" }, budget: 3000 }],
      notes: "client pays €950 a day",
    };
    const out = stripMoneyFields(project);
    expect(out).toEqual({
      id: "p1",
      title: "Recma",
      created_at: "2026-11-01",
      estimated_duration: { value: 4200, unit: "min" },
      total_minutes: 600,
      groups: [{ title: "Gate 1" }],
      notes: "client pays € (hidden) a day",
    });
    expect(stripMoneyText(JSON.stringify(project))).not.toMatch(/9975|8475|5000|950|margin/);
    expect(stripMoneyText("plain text with €950 in it")).toBe("plain text with € (hidden) in it");
  });
});

describe("shared writes", () => {
  it("refuses amounts in Notion, Slack, Calendar and Teamleader texts, for everyone", () => {
    expect(sharedWriteProblem("notion_create_page", { properties: { Name: "Recma kickoff" }, children: [{ text: "budget €9.975" }] })).toMatch(/amount/);
    expect(sharedWriteProblem("send_slack_message", { channel: "C1", text: "We closed Recma at 8.475 EUR!" })).toMatch(/amount/);
    expect(sharedWriteProblem("gcal_create_event", { summary: "Recma", description: "day rate 950" })).toMatch(/amount/);
    expect(sharedWriteProblem("teamleader_create_task", { title: "Pilot", description: "fixed price €5000" })).toMatch(/amount/);
  });
  it("lets clean writes and Teamleader budget fields through", () => {
    expect(sharedWriteProblem("notion_create_page", { properties: { Name: "Recma kickoff" }, children: [{ text: "40h field research" }] })).toBeNull();
    expect(sharedWriteProblem("teamleader_update_project", { id: "p1", external_budget: { amount: 9975, currency: "EUR" }, title: "Recma" })).toBeNull();
    expect(sharedWriteProblem("notion_search", { query: "€950" })).toBeNull();
  });
});

describe("dashboard", () => {
  it("drops money fields for the team key", () => {
    const data = { people: [{ id: "u" }], projects: [{ id: "p", title: "Recma", revenue: 9975, spent: 1, remaining: 2, marginPct: 40, color: "#000" }] };
    expect(withoutMoney(data)).toEqual({ people: [{ id: "u" }], projects: [{ id: "p", title: "Recma", color: "#000" }] });
  });
});
