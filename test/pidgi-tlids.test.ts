import { describe, expect, it, vi } from "vitest";
import { IdMemory, idsIn, projectIdProblem } from "../slackbot/tlids";

const P = "019e4562-bcb8-7000-8000-000000000001";
const T = "019e4562-bcb8-7000-8000-000000000002";

describe("projectIdProblem", () => {
  it("passes an existing project and asks Teamleader only once", async () => {
    const tl = vi.fn(async () => ({ data: { id: P } }));
    const known = new Set<string>();
    expect(await projectIdProblem("get_project_reservations", { project_id: P }, tl, known)).toBeNull();
    expect(await projectIdProblem("teamleader_list_plannable_items", { project_ids: [P] }, tl, known)).toBeNull();
    expect(tl).toHaveBeenCalledTimes(1);
  });
  it("turns a wrong ID into an error with Teamleader's own answer, not an empty project", async () => {
    const tl = async () => { throw new Error("404 Not Found"); };
    const known = new Set<string>();
    const r = await projectIdProblem("teamleader_list_plannable_items", { project_ids: [P] }, tl, known);
    expect(r).toContain("404 Not Found");
    expect(r).toContain("by name");
    expect(known.size).toBe(0);
  });
  it("refuses an ID that isn't one, and an empty answer", async () => {
    const tl = vi.fn(async () => ({}));
    expect(await projectIdProblem("get_project_hours", { project_id: "1895 Offsite" }, tl, new Set())).toContain("not a Teamleader ID");
    expect(tl).not.toHaveBeenCalled();
    expect(await projectIdProblem("get_project_hours", { project_id: P }, tl, new Set())).toContain("no project");
  });
  it("leaves other tools and unfiltered lists alone", async () => {
    const tl = vi.fn(async () => ({}));
    expect(await projectIdProblem("teamleader_list_users", { project_id: "x" }, tl, new Set())).toBeNull();
    expect(await projectIdProblem("teamleader_list_plannable_items", { term: "x" }, tl, new Set())).toBeNull();
    expect(tl).not.toHaveBeenCalled();
  });
});

describe("IdMemory", () => {
  it("remembers project and task IDs per conversation", () => {
    const m = new IdMemory();
    m.note("D1", "teamleader_list_projects_v2", JSON.stringify({ data: [{ id: P, title: "1895 Offsite" }] }));
    m.note("D1", "teamleader_list_project_tasks_v2", JSON.stringify({ data: [{ line: { type: "nextgenTask", id: T }, title: "De offsite" }] }));
    expect(m.line("D1")).toContain(`project "1895 Offsite": ${P}`);
    expect(m.line("D1")).toContain(`project task "De offsite": ${T}`);
    expect(m.line("D2")).toBe("");
  });
  it("skips other tools, text answers and long lists", () => {
    expect(idsIn("notion_search", JSON.stringify({ data: [{ id: P, title: "x" }] }))).toEqual([]);
    expect(idsIn("teamleader_list_projects_v2", "updated.")).toEqual([]);
    const many = Array.from({ length: 30 }, () => ({ id: P, title: "x" }));
    expect(idsIn("teamleader_list_projects_v2", JSON.stringify({ data: many }))).toEqual([]);
  });
});
