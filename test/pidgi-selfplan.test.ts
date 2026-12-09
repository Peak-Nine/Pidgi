/**
 * Self-service planning: Sankhya may book, move and delete HER OWN reservations, nothing else.
 * With a fake Teamleader.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { checkSelfPlanning, isSelfPlanner, selfPlanners } from "../slackbot/selfplan.js";

const ME = "tl-sankhya";
const OTHER = "tl-laura";
const MINE = Array.from({ length: 130 }, (_, i) => ({ id: `res-${i}`, assignee: { type: "user", id: ME } }));

function fakeTl(users = [{ id: ME, email: "Sankhya@peaknine.studio" }, { id: OTHER, email: "laura@peaknine.studio" }]) {
  const calls: any[] = [];
  const tl = async (tool: string, args: any) => {
    calls.push({ tool, args });
    if (tool === "list_users") return { data: users };
    if (tool === "list_reservations") {
      const who = args.assignees?.[0]?.id;
      const all = who === ME ? MINE : [{ id: "res-laura", assignee: { type: "user", id: OTHER } }];
      const page = args.page || 1;
      return { data: all.slice((page - 1) * 100, page * 100) };
    }
    throw new Error("unexpected " + tool);
  };
  return { tl, calls };
}
const SANKHYA = "sankhya@peaknine.studio";

describe("who may self-plan", () => {
  beforeEach(() => delete process.env.PLANNING_SELF_SERVICE);
  it("defaults to Sankhya, case-insensitive", () => {
    expect(selfPlanners()).toEqual(["sankhya@peaknine.studio"]);
    expect(isSelfPlanner("Sankhya@PeakNine.studio")).toBe(true);
    expect(isSelfPlanner("laura@peaknine.studio")).toBe(false);
    expect(isSelfPlanner("")).toBe(false);
  });
  it("can be changed with PLANNING_SELF_SERVICE", () => {
    process.env.PLANNING_SELF_SERVICE = "laura@peaknine.studio, x@y.z";
    expect(isSelfPlanner(SANKHYA)).toBe(false);
    expect(isSelfPlanner("x@y.z")).toBe(true);
  });
});

describe("checkSelfPlanning", () => {
  it("books a block for herself", async () => {
    const { tl } = fakeTl();
    expect(await checkSelfPlanning("teamleader_create_reservation", { plannable_item_id: "p", date: "2026-12-14", duration_minutes: 240, assignee_type: "user", assignee_id: ME }, SANKHYA, tl)).toBeNull();
  });
  it("refuses a block for someone else or for a team", async () => {
    const { tl } = fakeTl();
    expect(await checkSelfPlanning("teamleader_create_reservation", { assignee_type: "user", assignee_id: OTHER }, SANKHYA, tl)).toMatch(/only change your own planning.*someone else/);
    expect(await checkSelfPlanning("teamleader_create_reservation", { assignee_type: "team", assignee_id: ME }, SANKHYA, tl)).toMatch(/someone else \(or a team\)/);
  });
  it("moves and deletes her own blocks, also beyond the first page", async () => {
    const { tl } = fakeTl();
    expect(await checkSelfPlanning("teamleader_update_reservation", { id: "res-3", date: "2026-12-15" }, SANKHYA, tl)).toBeNull();
    expect(await checkSelfPlanning("teamleader_delete_reservation", { id: "res-120" }, SANKHYA, tl)).toBeNull();
  });
  it("won't touch someone else's block", async () => {
    const { tl } = fakeTl();
    expect(await checkSelfPlanning("teamleader_delete_reservation", { id: "res-laura" }, SANKHYA, tl)).toMatch(/isn't in your planning/);
    expect(await checkSelfPlanning("teamleader_update_reservation", { id: "res-laura", date: "2026-12-15" }, SANKHYA, tl)).toMatch(/isn't in your planning/);
  });
  it("won't hand her own block to someone else", async () => {
    const { tl, calls } = fakeTl();
    expect(await checkSelfPlanning("teamleader_update_reservation", { id: "res-3", assignee_type: "user", assignee_id: OTHER }, SANKHYA, tl)).toMatch(/Moving a block to someone else/);
    expect(calls.some((c) => c.tool === "list_reservations")).toBe(false);
  });
  it("refuses any other write", async () => {
    const { tl } = fakeTl();
    expect(await checkSelfPlanning("teamleader_create_project_v2", { title: "x" }, SANKHYA, tl)).toMatch(/needs Niels or Jonas/);
  });
  it("says so when her email isn't a Teamleader user, and changes nothing", async () => {
    const { tl } = fakeTl([{ id: OTHER, email: "laura@peaknine.studio" }]);
    expect(await checkSelfPlanning("teamleader_create_reservation", { assignee_type: "user", assignee_id: ME }, SANKHYA, tl)).toMatch(/can't find a Teamleader user with your email/);
  });
  it("fails closed when Teamleader errors", async () => {
    const tl = async () => {
      throw new Error("503");
    };
    expect(await checkSelfPlanning("teamleader_delete_reservation", { id: "res-1" }, SANKHYA, tl)).toMatch(/couldn't check who you are.*didn't change anything/);
  });
});
