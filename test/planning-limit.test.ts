import { describe, expect, it } from "vitest";
import { registerPlanningTools } from "../src/tools/planning.js";

const min = (value: number) => ({ unit: "minutes", value });

/** A small Teamleader: one task, its blocks, and the real tools on top. */
function setup(o: { total?: any; blocks?: number[]; planned?: number; failOn?: string; project?: string } = {}) {
  const blocks = (o.blocks ?? []).map((m, i) => ({ id: `r${i}`, plannable_item: { id: "item" }, duration: min(m) }));
  const writes: any[] = [];
  const client: any = {
    request: async ({ endpoint, body }: any) => {
      await new Promise((r) => setTimeout(r, 1));
      if (endpoint === o.failOn) throw new Error("500 from Teamleader");
      if (endpoint === "plannableItems.info") {
        return { data: { source: { type: "task", id: "todo" }, total_duration: "total" in o ? o.total : min(1440), planned_duration: min(o.planned ?? blocks.reduce((a, b) => a + b.duration.value, 0)) } };
      }
      if (endpoint === "tasks.info") return { data: { project: { id: "p", type: "nextgenProject" } } };
      if (endpoint === "projects-v2/projects.info") return { data: { title: o.project ?? "27: The Good Wave" } };
      if (endpoint === "reservations.list") {
        const { number, size } = body.page;
        return { data: blocks.slice((number - 1) * size, number * size) };
      }
      writes.push({ endpoint, body });
      if (endpoint === "reservations.create") {
        blocks.push({ id: `n${writes.length}`, plannable_item: { id: "item" }, duration: body.duration });
        return { data: { id: "new", type: "reservation" } };
      }
      return {};
    },
  };
  const tools: Record<string, (p: any) => Promise<any>> = {};
  registerPlanningTools({ tool: (n: string, _d: string, _s: any, h: any) => { tools[n] = h; } } as any, client);
  const create = (m: number) => tools.teamleader_create_reservation({ plannable_item_id: "item", date: "2027-02-18", duration_minutes: m, assignee_type: "user", assignee_id: "u" });
  const update = (p: any) => tools.teamleader_update_reservation(p);
  return { create, update, writes };
}

describe("task hours limit", () => {
  it("books up to exactly the estimate and refuses one block more", async () => {
    const t = setup({ blocks: [480, 480, 240] });
    await t.create(240);
    await expect(t.create(240)).rejects.toThrow(/24h estimated and 24h already planned, so 0h left/);
    expect(t.writes).toHaveLength(1);
  });
  it("refuses the Good Wave case: 24h estimated, asked for 32h", async () => {
    const t = setup();
    const done = await Promise.allSettled(Array.from({ length: 8 }, () => t.create(240)));
    expect(done.filter((d) => d.status === "fulfilled")).toHaveLength(6);
    expect(t.writes).toHaveLength(6);
  });
  it("refuses without an estimate, with a zero block, or when a read fails", async () => {
    for (const o of [{ total: null }, { total: min(0) }, { total: { unit: "hours", value: 24 } }, { failOn: "reservations.list" }, { failOn: "plannableItems.info" }]) {
      const t = setup(o);
      await expect(t.create(60)).rejects.toThrow();
      expect(t.writes).toHaveLength(0);
    }
    await expect(setup().create(0)).rejects.toThrow(/above zero/);
  });
  it("uses the stricter total and counts blocks past the first page", async () => {
    await expect(setup({ blocks: [60], planned: 1440 }).create(60)).rejects.toThrow(/0h left/);
    await expect(setup({ total: min(1500), blocks: Array(150).fill(10), planned: 0 }).create(10)).rejects.toThrow(/0h left/);
  });
  it("lets a block move or shrink on an overbooked task, but not grow", async () => {
    const t = setup({ blocks: [960, 960] });
    await t.update({ id: "r0", date: "2027-02-19" });
    await t.update({ id: "r0", duration_minutes: 480 });
    await expect(t.update({ id: "r0", duration_minutes: 1000 })).rejects.toThrow(/NOT BOOKED/);
    await expect(t.update({ id: "gone", duration_minutes: 60 })).rejects.toThrow(/could not be found/);
    expect(t.writes).toHaveLength(2);
  });
  it("lets internal work and holidays through, with or without an estimate", async () => {
    for (const project of ["PEAK NINE - Internal Work", "PEAK NINE - Holidays / OOO"]) {
      const t = setup({ project, total: min(0), blocks: [4800] });
      await t.create(480);
      await t.update({ id: "r0", duration_minutes: 5000 });
      expect(t.writes).toHaveLength(2);
    }
  });
  it("keeps the limit for look-alike names and when the project can't be read", async () => {
    for (const o of [{ project: "Peak Nine - Internal Work for KBS" }, { project: "PEAK NINE" }, { project: "PEAK NINE - Internal Work", failOn: "projects-v2/projects.info" }, { project: "PEAK NINE - Internal Work", failOn: "tasks.info" }]) {
      const t = setup({ ...o, total: min(0) });
      await expect(t.create(60)).rejects.toThrow(/no time estimate/);
      expect(t.writes).toHaveLength(0);
    }
  });
  it("keeps working after a refusal", async () => {
    const t = setup();
    await expect(t.create(9999)).rejects.toThrow();
    await t.create(60);
    expect(t.writes).toHaveLength(1);
  });
});
