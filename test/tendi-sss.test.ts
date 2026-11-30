/**
 * Scale & Sustain Stories, offline. The case below is a SYNTHETIC stand-in shaped like
 * the library's Village Enterprise case (WEB-2026-001): the step labels 2017,
 * 2018-2020, 2021, 2022 come from tendi/sss/prompts/copy-system.md; the texts are
 * placeholders. The live library is checked by `npm run tendi:sss-smoke`.
 */
import { mkdtempSync } from "fs";
import os from "os";
import path from "path";
import { describe, expect, it, beforeEach } from "vitest";

process.env.TENDI_DATA_DIR = mkdtempSync(path.join(os.tmpdir(), "sss-test-"));

import { isEligible, relativeYear, readableCase, parseLibraryHtml, guessOrgWebsite, type LibraryCase } from "../tendi/sss/library";
import { pickCase } from "../tendi/sss/pick-case";
import { validateCopy, captionProblems, fitPill } from "../tendi/sss/validate-copy";
import { textOps, logoOps, assetIdFrom, exportUrl, type LogoSlot } from "../tendi/sss/canva-build";
import { encodeNotes, decodeNotes, weekStartBrussels, isoDate, buildsThisWeek, brusselsDay } from "../tendi/sss/notion-log";
import { createScaleSustain, loadSssState, saveSssState } from "../tendi/sss/job";
import { weeklyDue } from "../tendi/sss/service";
import { buildPost, editingGeneration, toV1Op, collectElementIds, styleSafeReplace, v2Texts } from "../tendi/sss/canva-build";
import { INTRO_TEXT, postText } from "../tendi/sss/slack-messages";
import { sssAllowedUsers } from "../tendi/sss/config";
import { masterTemplateGuard } from "../tendi/canva";
import ve from "../tendi/sss/examples/village-enterprise.json";
import map from "../tendi/sss/template-map.json";

const veCase: LibraryCase = {
  id: "WEB-2026-001",
  org: "Village Enterprise",
  status: "success",
  evidence: "high",
  countryFull: "Kenya and Uganda",
  region: "East Africa",
  theme: "Livelihoods and jobs",
  routes: ["O"],
  summary: "placeholder with a number 241",
  evolution: [
    { label: "2017", text: "step 1" },
    { label: "2018-2020", text: "step 2" },
    { label: "2021", text: "step 3" },
    { label: "2022", text: "step 4" },
  ],
  sources: [{ title: "Village Enterprise", url: "https://villageenterprise.org/our-impact" }],
};
const other = (id: string, extra: Partial<LibraryCase> = {}): LibraryCase => ({ ...veCase, id, org: `Org ${id}`, routes: ["U"], theme: "Health", region: "South Asia", ...extra });

const reply = (o: any) => ({ text: JSON.stringify(o), isError: false });

function mocks() {
  const calls = { canva: [] as { name: string; args: any }[], notion: [] as { method: string; path: string; body: any }[], posts: [] as any[], uploads: 0 };
  const rows: any[] = [];
  const canva = {
    has: () => true,
    async call(name: string, args: any) {
      calls.canva.push({ name, args });
      if (name === "copy-design") return reply({ design: { id: "DAMOCK00001", urls: { edit_url: "https://www.canva.com/d/mock" } } });
      if (name === "read-design") return reply({ transaction: { transaction_id: "tx1" } });
      if (name === "create-upload-url") return reply({ upload_url: "mock://upload" });
      if (name === "edit-design") return reply({ edit_operation_results: [] });
      if (name === "export-design") return reply({ job: { status: "failed" } });
      throw new Error("unexpected " + name);
    },
  };
  const notion = {
    async request(method: string, p: string, body: any) {
      calls.notion.push({ method, path: p, body });
      if (p.endsWith("/query")) return { results: rows, has_more: false };
      if (method === "POST" && p === "pages") return { id: `page${calls.notion.length}`, url: "https://notion.so/x" };
      return {};
    },
  };
  let ts = 100;
  const slack = {
    chat: {
      async postMessage(m: any) {
        calls.posts.push(m);
        return { ts: `${ts++}.0` };
      },
      async getPermalink() {
        return { permalink: "https://slack/p" };
      },
    },
    files: {
      async uploadV2() {
        calls.uploads++;
        return {};
      },
    },
  };
  const anthropic: any = { messages: { create: async () => ({ content: [{ type: "text", text: JSON.stringify(ve.deck) }] }) } };
  return { calls, rows, canva, notion, slack, anthropic };
}

const row = (o: { title: string; notes: string; status?: string; created: string }) => ({
  id: "p-" + o.title,
  url: "https://notion.so/" + encodeURIComponent(o.title),
  created_time: o.created,
  properties: {
    "Post title": { title: [{ plain_text: o.title }] },
    "Manual notes": { rich_text: [{ plain_text: o.notes }] },
    Status: { status: { name: o.status || "Feedback needed" } },
  },
});

describe("Scale & Sustain Stories: library and picking", () => {
  it("relative years and eligibility", () => {
    expect(relativeYear("2018-2020", 2017)).toBe("years 2-4");
    expect(relativeYear("2006-2007", 2006)).toBe("years 1-2");
    expect(isEligible(veCase)).toBe(true);
    expect(isEligible({ ...veCase, evolution: veCase.evolution!.slice(0, 3) })).toBe(false);
    expect(isEligible({ ...veCase, evolution: [...veCase.evolution!.slice(0, 3), { label: "later", text: "x" }] })).toBe(false);
    expect(guessOrgWebsite(veCase)).toBe("https://villageenterprise.org");
  });

  it("parses the library page data", () => {
    const html = `<html><script>const D = ${JSON.stringify({ cases: [veCase], cards: [{ id: "c1", plain: "Outcome payments" }] })};\n</script></html>`;
    const lib = parseLibraryHtml(html);
    expect(lib.cases[0].id).toBe("WEB-2026-001");
    expect(readableCase(lib.cases[0], lib.cards).timeline.map((t) => t.relative_year)).toEqual(["year 1", "years 2-4", "year 5", "year 6"]);
  });

  it("never picks a featured case and prefers a different payer route", () => {
    const cases = [veCase, other("A", { routes: ["O"] }), other("B", { routes: ["G"] })];
    const p = pickCase(cases, { featuredIds: new Set(["WEB-2026-001"]), recent: [{ routes: ["O"], theme: "Livelihoods and jobs" }] });
    expect(p?.id).toBe("B");
    expect(pickCase([veCase], { featuredIds: new Set(["WEB-2026-001"]) })).toBeNull();
  });
});

describe("Scale & Sustain Stories: copy checks and Canva operations", () => {
  it("the approved Village Enterprise copy passes with the right pills", () => {
    const v = validateCopy(ve.deck, veCase);
    expect(v.problems).toEqual([]);
    expect(v.deck.timeline.map((t) => t.pill)).toEqual(["year 1", "years 2-4", "year 5", "year 6"]);
  });

  it("puts timeline items in the case's order itself (30 Nov 2026: five failed attempts on order alone)", () => {
    const shuffled = JSON.parse(JSON.stringify(ve.deck));
    shuffled.timeline = [shuffled.timeline[2], shuffled.timeline[0], shuffled.timeline[3], shuffled.timeline[1]];
    const v = validateCopy(shuffled, veCase);
    expect(v.problems).toEqual([]);
    expect(v.deck.timeline.map((t) => t.step_index)).toEqual(ve.deck.timeline.map((t: any) => t.step_index));
    const twice = JSON.parse(JSON.stringify(ve.deck));
    twice.timeline[2].step_index = twice.timeline[1].step_index;
    expect(validateCopy(twice, veCase).problems.join(" ")).toMatch(/same case step twice/);
  });

  it("pills always fit the 9-character pill (30 Nov 2026: \"years 17-18\" is too long)", () => {
    expect(fitPill("years 17-18", 9)).toBe("yrs 17-18");
    expect(fitPill("years 2-4", 9)).toBe("years 2-4");
    expect(fitPill("year 14", 9)).toBe("year 14");
    expect(fitPill("years 101-120", 9)).toBe("year 101");
  });

  it("caption: the code adds the fixed ending with the link to this exact case", () => {
    const v = validateCopy(ve.deck, veCase);
    expect(v.deck.caption.startsWith("What if proving your impact unlocked $4.28 million?")).toBe(true);
    expect(v.deck.caption).toContain("About this series: at Peak Nine │ Impact Innovation Studio");
    expect(v.deck.caption).toContain("Read the full Village Enterprise case:\nhttps://library.peaknine.studio/#view=cases&case=WEB-2026-001");
    expect(v.deck.caption.endsWith("#BeyondTheGrant #ImpactBonds #PovertyAlleviation #ResultsBasedFinancing")).toBe(true);
    expect([...v.deck.caption].length).toBeLessThanOrEqual(1300);
  });

  it("caption: the agreed structure is enforced", () => {
    const old = "What does it take to get paid only for results?\n\nVillage Enterprise ran a bond.\n\nThe lesson? Agree up front.";
    const p = captionProblems(old);
    expect(p.some((x) => x.includes('"What if"'))).toBe(true);
    expect(p.some((x) => x.includes("👇"))).toBe(true);
    expect(p.some((x) => x.includes("Here is what actually worked:"))).toBe(true);
    expect(p.some((x) => x.includes("closing question"))).toBe(true);
    const twoBullets = (ve.deck.caption as string).replace(/\n• Let an outsider check[^\n]*/, "");
    expect(captionProblems(twoBullets).some((x) => x.includes("exactly 3 bullets"))).toBe(true);
    expect(captionProblems(ve.deck.caption + "\n\n#Extra").some((x) => x.includes("hashtags"))).toBe(true);
  });

  it("cover: subheadline may not start with How", () => {
    const d = JSON.parse(JSON.stringify(ve.deck));
    d.cover.subheadline = "How Village Enterprise ran a bond in Kenya and Uganda.";
    expect(validateCopy(d, veCase).problems.some((p) => p.includes("cover.subheadline"))).toBe(true);
  });

  it("paragraphs may run a few characters over; headlines may not", () => {
    const d = JSON.parse(JSON.stringify(ve.deck));
    d.how.paragraph = "x".repeat(191);
    expect(validateCopy(d, veCase).problems.some((p) => p.startsWith("how.paragraph"))).toBe(false);
    d.how.paragraph = "x".repeat(197);
    expect(validateCopy(d, veCase).problems.some((p) => p.startsWith("how.paragraph"))).toBe(true);
    d.how.paragraph = ve.deck.how.paragraph;
    d.cover.headline = "x".repeat(65);
    expect(validateCopy(d, veCase).problems.some((p) => p.startsWith("cover.headline"))).toBe(true);
  });

  it("broken copy is caught", () => {
    const bad = JSON.parse(JSON.stringify(ve.deck));
    bad.cover.headline = "A very long headline that goes on and on beyond the fifty-five character limit";
    bad.timeline[0].text = "Launched in autumn 2017 \u2014 with outcome payers";
    bad.takeaways.pop();
    const b = validateCopy(bad, veCase);
    expect(b.problems.some((p) => p.includes("cover.headline"))).toBe(true);
    expect(b.problems.some((p) => p.includes("calendar year"))).toBe(true);
    expect(b.problems.some((p) => p.includes("long dash"))).toBe(true);
    expect(b.problems.some((p) => p.includes("takeaways has 3"))).toBe(true);
  });

  it("text and logo operations, and the page 2 photo is never touched", () => {
    const v = validateCopy(ve.deck, veCase);
    const ops = textOps(v.deck, { title: "t" });
    expect(ops[4]).toHaveLength(12);
    expect(ops[4][0].replace_text).toBe("year 1");
    expect(JSON.stringify(ops)).not.toContain(map.heroImage.id);
    const lo = logoOps(map.logos[1] as LogoSlot, "MEDIA", 3.36);
    expect(lo[0].type).toBe("delete_element");
    expect(Math.abs(lo[1].width - 129.39)).toBeLessThan(0.1);
    expect(logoOps(map.logos[1] as LogoSlot, "MEDIA", 12)[1].width).toBe(330);
    expect(logoOps(map.logos[1] as LogoSlot, null, 1)).toHaveLength(1); // no logo: old one removed, nothing inserted
  });

  it("reads Canva's answers", () => {
    expect(assetIdFrom('{"asset":{"id":"MAF1"}}')).toBe("MAF1");
    expect(assetIdFrom('{"mediaId":"M2"}')).toBe("M2");
    expect(exportUrl({ job: { status: "success", urls: ["https://export-download.canva.com/a.pdf"] } })).toBe("https://export-download.canva.com/a.pdf");
  });

  it("the master design is protected", () => {
    expect(masterTemplateGuard("canva_read-design", { design_id: "DAHZT4MaY2s", open_transaction: true })).toMatch(/master template/);
    expect(masterTemplateGuard("canva_copy-design", { design_id: "DAHZT4MaY2s" })).toBeNull();
  });
});

describe("Scale & Sustain Stories: Notion notes, weeks and schedule", () => {
  it("notes round-trip and Brussels weeks", () => {
    const n = decodeNotes(encodeNotes({ caseId: "X-1", designId: "DABC", slackTs: "1.2", threadTs: "1.0", routes: ["O", "C"], theme: "Health" }));
    expect([n.caseId, n.designId, n.slackTs, n.threadTs, n.routes.join(","), n.theme]).toEqual(["X-1", "DABC", "1.2", "1.0", "O,C", "Health"]);
    expect(isoDate(weekStartBrussels(new Date("2026-11-09T07:30:00Z")))).toBe("2026-11-09");
    expect(isoDate(weekStartBrussels(new Date("2026-11-15T22:30:00Z")))).toBe("2026-11-09");
    // Sunday 23:30 UTC is already Monday in Brussels
    expect(brusselsDay("2026-11-08T23:30:00Z")).toBe("2026-11-09");
  });

  it("Monday 08:30 Brussels in winter and in summer time", () => {
    expect(weeklyDue(new Date("2026-11-09T07:30:00Z"), undefined)).toBe(true); // 08:30 CET
    expect(weeklyDue(new Date("2026-11-09T07:25:00Z"), undefined)).toBe(false); // 08:25
    expect(weeklyDue(new Date("2027-04-05T06:30:00Z"), undefined)).toBe(true); // 08:30 CEST
    expect(weeklyDue(new Date("2027-04-05T06:25:00Z"), undefined)).toBe(false);
    // Tuesday: catch up only when Monday was missed or a new deploy follows failed attempts
    expect(weeklyDue(new Date("2026-11-10T07:30:00Z"), undefined)).toBe(true);
    expect(weeklyDue(new Date("2026-11-24T09:00:00Z"), { monday: "2026-11-23", attempts: 2, done: false, deploy: "old" }, "new")).toBe(true);
    expect(weeklyDue(new Date("2026-11-24T09:00:00Z"), { monday: "2026-11-23", attempts: 2, done: false, deploy: "same" }, "same")).toBe(false);
    expect(weeklyDue(new Date("2026-11-24T09:00:00Z"), { monday: "2026-11-23", attempts: 1, done: true, deploy: "old" }, "new")).toBe(false);
    expect(weeklyDue(new Date("2026-11-28T09:00:00Z"), undefined)).toBe(false); // Saturday
    expect(weeklyDue(new Date("2026-11-09T09:00:00Z"), { monday: "2026-11-09", attempts: 1, done: true })).toBe(false);
    expect(weeklyDue(new Date("2026-11-09T09:00:00Z"), { monday: "2026-11-09", attempts: 2, done: false, deploy: "same" }, "same")).toBe(false);
    // a week written by the old code (no deploy marker), like 9 Nov 2026: the new deploy retries it
    expect(weeklyDue(new Date("2026-11-09T09:00:00Z"), { monday: "2026-11-09", attempts: 2, done: false }, "new")).toBe(true);
    expect(weeklyDue(new Date("2026-11-09T09:00:00Z"), { monday: "2026-11-02", attempts: 2, done: true })).toBe(true);
    // a new deploy gets fresh attempts for a failed week, never for a done one
    expect(weeklyDue(new Date("2026-11-09T09:00:00Z"), { monday: "2026-11-09", attempts: 2, done: false, deploy: "aaa" }, "bbb")).toBe(true);
    expect(weeklyDue(new Date("2026-11-09T09:00:00Z"), { monday: "2026-11-09", attempts: 2, done: false, deploy: "aaa" }, "aaa")).toBe(false);
    expect(weeklyDue(new Date("2026-11-09T09:00:00Z"), { monday: "2026-11-09", attempts: 1, done: true, deploy: "aaa" }, "bbb")).toBe(false);
    expect(weeklyDue(new Date("2026-11-09T09:00:00Z"), { monday: "2026-11-09", attempts: 2, done: false, deploy: "aaa", resets: 3 }, "bbb")).toBe(false);
  });

  it("counts builds per week", () => {
    const e = (created: string) => ({ created }) as any;
    expect(buildsThisWeek([e("2026-11-09T08:00:00Z"), e("2026-11-10T08:00:00Z"), e("2026-11-07T08:00:00Z")], new Date("2026-11-11T10:00:00Z"))).toBe(2);
  });

  it("🔁 allowlist falls back to Tendi's writer allowlist, and is empty (nobody) when neither is set", () => {
    expect(sssAllowedUsers({ TENDI_WRITE_ALLOWLIST: "U1, U2" } as any)).toEqual(["U1", "U2"]);
    expect(sssAllowedUsers({ SSS_ALLOWED_SLACK_USER_IDS: "U9", TENDI_WRITE_ALLOWLIST: "U1" } as any)).toEqual(["U9"]);
    expect(sssAllowedUsers({} as any)).toEqual([]);
  });
});

describe("Scale & Sustain Stories: Canva's older editing tools (Tendi's connection on 9 Nov 2026)", () => {
  const v1Canva = (opts: { schemaOps?: string[]; hasUpload?: boolean } = {}) => {
    const calls: { name: string; args: any }[] = [];
    const tools = new Set(["copy-design", "export-design", "start-editing-transaction", "perform-editing-operations", "commit-editing-transaction", "cancel-editing-transaction", ...(opts.hasUpload ? ["create-upload-url"] : [])]);
    return {
      calls,
      canva: {
        has: (t: string) => tools.has(t),
        schema: (t: string) => (t === "perform-editing-operations" && opts.schemaOps ? { properties: { operations: { items: { anyOf: opts.schemaOps.map((o) => ({ properties: { type: { const: o } } })) } } } } : undefined),
        async call(name: string, args: any) {
          calls.push({ name, args });
          if (name === "copy-design") return reply({ design: { id: "DACOPY00001" } });
          if (name === "start-editing-transaction")
            return reply({ transaction_id: "tx9", pages: [{ page_id: "PBpWZD1bPbqmRHnr", page_number: 1 }], richtexts: [{ element_id: "PBpWZD1bPbqmRHnr-LB0nxnMtBmyk436g", page_index: 1, regions: [{ text: "x" }] }], fills: [{ element_id: "PBpWZD1bPbqmRHnr-LBqYB4zNRjjd5JMw", page_index: 1 }] });
          if (name === "perform-editing-operations") return reply({ edit_operation_results: [] });
          if (name === "commit-editing-transaction") return reply({ ok: true });
          if (name === "export-design") return reply({ job: { status: "failed" } });
          throw new Error("unexpected " + name);
        },
      },
    };
  };

  it("a tool that vanished on Canva's side: re-list and continue with the newer tools (23 Nov 2026)", async () => {
    let tools = new Set(["copy-design", "export-design", "start-editing-transaction", "perform-editing-operations", "commit-editing-transaction"]);
    const calls: string[] = [];
    let refreshed = 0;
    const canva = {
      has: (t: string) => tools.has(t),
      refresh: async () => {
        refreshed++;
        if (refreshed >= 2) tools = new Set(["copy-design", "export-design", "read-design", "edit-design"]);
      },
      async call(name: string, _args: any) {
        calls.push(name);
        if (name === "copy-design") return reply({ design: { id: "DACOPY00002", urls: { edit_url: "https://x" } } });
        if (name === "start-editing-transaction") return { isError: true, text: "MCP error -32602: Tool start-editing-transaction not found" };
        if (name === "read-design") return reply({ transaction: { transaction_id: "tx2" } });
        if (name === "edit-design") return reply({ edit_operation_results: [] });
        if (name === "export-design") return reply({ job: { status: "failed" } });
        throw new Error("unexpected " + name);
      },
    };
    const v = validateCopy(ve.deck, veCase);
    const built = await buildPost({ canva, deck: v.deck, issueNo: 3, org: "X", logo: null });
    expect(built.designId).toBe("DACOPY00002");
    // The team link, never Canva's temporary canva.com/d/ link that only opens for Niels.
    expect(built.editUrl).toBe("https://www.canva.com/design/DACOPY00002/edit");
    expect(calls).toContain("start-editing-transaction");
    expect(calls).toContain("edit-design");
    expect(calls.filter((c) => c === "edit-design").length).toBeGreaterThan(3);
  });

  it("detects the generation and maps operations to element_id", () => {
    expect(editingGeneration(v1Canva().canva)).toBe("v1");
    const ids = collectElementIds({ richtexts: [{ element_id: "PBa-LBx" }], fills: [{ element_id: "LBy" }] });
    const resolve = (el: string) => ids.find((x) => x === el || x.endsWith(`-${el}`)) || el;
    expect(toV1Op({ type: "replace_text", locator_id: "PBa-LBx", text: "t" }, resolve, () => "PBa", 1)).toEqual({ type: "replace_text", element_id: "PBa-LBx", text: "t" });
    expect(toV1Op({ type: "delete_element", locator_id: "PBa-LBy" }, resolve, () => "PBa", 1)).toEqual({ type: "delete_element", element_id: "LBy" });
  });

  it("reads current texts from a read-design answer (boxes and pill shapes)", () => {
    const t = v2Texts({ design_content: { pages: [{ elements: [{ locator_id: "P-L1", textRegions: [{ characters: "Shared funding" }] }, { locator_id: "P-L2", textContents: [{ textRegions: [{ characters: "year 1" }] }] }, { locator_id: "P-L3", type: "rect" }] }] } });
    expect(t).toEqual({ "P-L1": ["Shared funding"], "P-L2": ["year 1"] });
  });

  it("style-safe replace: find_and_replace on the current text, extra runs emptied", () => {
    expect(styleSafeReplace({ type: "replace_text", element_id: "E", text: "new" }, ["old\n"])).toEqual([{ type: "find_and_replace_text", element_id: "E", find_text: "old", replace_text: "new" }]);
    expect(styleSafeReplace({ type: "replace_text", element_id: "E", text: "new" }, ["a", " ", "b"])).toEqual([
      { type: "find_and_replace_text", element_id: "E", find_text: "a", replace_text: "new" },
      { type: "find_and_replace_text", element_id: "E", find_text: "b", replace_text: "" },
    ]);
    expect(styleSafeReplace({ type: "replace_text", element_id: "E", text: "new" }, undefined)).toEqual([{ type: "replace_text", element_id: "E", text: "new" }]);
  });

  it("builds with the older tools; skips what the schema does not offer; no logo upload without the tools", async () => {
    const { canva, calls } = v1Canva({ schemaOps: ["replace_text", "find_and_replace_text", "delete_element", "update_title"] });
    const v = validateCopy(ve.deck, veCase);
    const logo = { original: Buffer.from(""), black: Buffer.from("b"), white: Buffer.from("w"), width: 10, height: 3, aspect: 3.3 };
    const built = await buildPost({ canva, deck: v.deck, issueNo: 2, org: "X", logo });
    expect(built.designId).toBe("DACOPY00001");
    expect(built.logoPlaced).toBe(false);
    const ops = calls.filter((c) => c.name === "perform-editing-operations").flatMap((c) => c.args.operations);
    expect(ops.every((o: any) => !("locator_id" in o))).toBe(true);
    // the cover headline had text in the session, so it is replaced with find_and_replace (keeps the 96px style)
    expect(ops.find((o: any) => o.element_id === "PBpWZD1bPbqmRHnr-LB0nxnMtBmyk436g")).toMatchObject({ type: "find_and_replace_text", find_text: "x" });
    expect(ops.some((o: any) => o.type === "insert_fill" || o.type === "format_text" || o.type === "position_element")).toBe(false);
    expect(ops.filter((o: any) => o.type === "delete_element")).toHaveLength(8); // old logos always removed
    expect(calls.some((c) => c.name === "commit-editing-transaction")).toBe(true);
    expect(built.notes.join(" ")).toMatch(/cannot upload or place images/);
  });
});

describe("Scale & Sustain Stories: the job with mocks", () => {
  beforeEach(() => saveSssState({ awaitingLogo: {} }));
  const lib = async () => ({ cases: [veCase, other("B", { routes: ["G"] })], cards: {} });

  it("weekly run: builds, logs, posts, and asks for the logo when there is none", async () => {
    const m = mocks();
    const sss = createScaleSustain({ ...m, model: "x", slackToken: "x", channel: "CTEST", allowedUserIds: ["UN"], library: lib, logoLookup: async () => { throw new Error("blocked"); }, log: { info() {}, warn() {}, error() {} } });
    const r: any = await sss.runWeekly(new Date("2026-11-09T07:30:00Z"));
    expect(r.issueNo).toBe(1);
    expect(m.calls.canva[0]).toMatchObject({ name: "copy-design", args: { design_id: "DAHZT4MaY2s" } });
    expect(m.calls.canva.some((c) => c.name === "edit-design" && c.args.finalize === "commit")).toBe(true);
    const created = m.calls.notion.find((c) => c.method === "POST" && c.path === "pages")!;
    expect(created.body.properties.Status.status.name).toBe("Feedback needed");
    expect(created.body.properties["Post title"].title[0].text.content).toMatch(/^Scale & Sustain Stories #01: /);
    expect(m.calls.posts[0].channel).toBe("CTEST");
    expect(m.calls.posts.some((p) => /logo/.test(p.text) && p.thread_ts)).toBe(true);
    expect(Object.keys(loadSssState().awaitingLogo)).toEqual(["DAMOCK00001"]);
  });

  it("skips a week that already has a live post", async () => {
    const m = mocks();
    m.rows.push(row({ title: "Scale & Sustain Stories #01: Village Enterprise", notes: encodeNotes({ caseId: "WEB-2026-001", slackTs: "1.0" }), created: "2026-11-09T07:31:00Z" }));
    const sss = createScaleSustain({ ...m, model: "x", slackToken: "x", channel: "CTEST", allowedUserIds: ["UN"], library: lib, log: { info() {}, warn() {}, error() {} } });
    expect(await sss.runWeekly(new Date("2026-11-09T10:00:00Z"))).toEqual({ skipped: true });
  });

  it("🔁: refuses others, rebuilds for Niels, stops at three builds", async () => {
    const m = mocks();
    m.rows.push(row({ title: "Scale & Sustain Stories #01: Village Enterprise", notes: encodeNotes({ caseId: "WEB-2026-001", slackTs: "5.0" }), created: new Date().toISOString() }));
    const sss = createScaleSustain({ ...m, model: "x", slackToken: "x", channel: "CTEST", allowedUserIds: ["UN"], library: lib, logoLookup: async () => { throw new Error("no"); }, log: { info() {}, warn() {}, error() {} } });
    expect(await sss.handleRepeat({ userId: "USOMEONE", messageTs: "5.0" })).toEqual({ refused: true });
    expect(m.calls.posts.at(-1).text).toMatch(/Only Niels and Jonas/);
    const r: any = await sss.handleRepeat({ userId: "UN", userName: "Niels", messageTs: "5.0" });
    expect(r.issueNo).toBe(2);
    expect(m.calls.notion.some((c) => c.method === "PATCH" && c.body?.properties?.Status?.status?.name === "Review if still relevant")).toBe(true);
    expect(m.calls.posts.find((p) => p.reply_broadcast)?.thread_ts).toBe("5.0");
    m.rows.push(row({ title: "Scale & Sustain Stories #02: B", notes: encodeNotes({ caseId: "B", slackTs: "6.0", threadTs: "5.0" }), created: new Date().toISOString() }));
    m.rows.push(row({ title: "Scale & Sustain Stories #03: C", notes: encodeNotes({ caseId: "C", slackTs: "7.0", threadTs: "5.0" }), created: new Date().toISOString() }));
    expect(await sss.handleRepeat({ userId: "UN", messageTs: "7.0" })).toEqual({ limited: true });
  });

  it("ignores reactions on messages that are not posts", async () => {
    const m = mocks();
    const sss = createScaleSustain({ ...m, model: "x", slackToken: "x", channel: "CTEST", allowedUserIds: ["UN"], library: lib, log: { info() {}, warn() {}, error() {} } });
    expect(await sss.handleRepeat({ userId: "UN", messageTs: "999.0" })).toEqual({ ignored: true });
    expect(sss.isRepeatSignal({ type: "reaction_added", reaction: "repeat" })).toBe(true);
    expect(sss.isRepeatSignal({ type: "message", text: "another one :repeat:" })).toBe(true);
    expect(sss.isRepeatSignal({ type: "reaction_added", reaction: "thumbsup" })).toBe(false);
  });

  it("a logo reply only acts on a thread that waits for a logo", async () => {
    const m = mocks();
    const sss = createScaleSustain({ ...m, model: "x", slackToken: "x", channel: "CTEST", library: lib, log: { info() {}, warn() {}, error() {} } });
    expect(await sss.handleLogoReply({ threadTs: "1.0", files: [], text: "https://x.org/logo.png" })).toEqual({ ignored: true });
  });

  it("intro: posts the intro and #01, finds the existing entry, runs once per channel", async () => {
    const m = mocks();
    m.rows.push(row({ title: "Scale & Sustain Stories #01: Village Enterprise", notes: encodeNotes({ caseId: "WEB-2026-001", designId: "DAHaON1C8Z4" }), created: "2026-11-07T10:00:00Z" }));
    const sss = createScaleSustain({ ...m, model: "x", slackToken: "x", channel: "CTEST", library: lib, log: { info() {}, warn() {}, error() {} } });
    const r: any = await sss.postIntro();
    expect(r.posted).toBe(true);
    expect(m.calls.posts[0].text).toBe(INTRO_TEXT);
    expect(m.calls.posts[1].text).toMatch(/Scale & Sustain Stories #01: Village Enterprise/);
    expect(m.calls.notion.some((c) => c.method === "POST" && c.path === "pages")).toBe(false);
    const patch = m.calls.notion.find((c) => c.method === "PATCH" && c.path === "pages/p-Scale & Sustain Stories #01: Village Enterprise")!;
    expect(patch.body.properties["Manual notes"].rich_text[0].text.content).toContain("slack:101.0");
    expect(m.calls.canva.every((c) => c.name === "export-design" && c.args.design_id === "DAHaON1C8Z4")).toBe(true);
    expect((await sss.postIntro()).skipped).toBe(true);
  });

  it("auto intro guard: pending only while #01 has no Slack message, and never twice", async () => {
    const m = mocks();
    const sss = createScaleSustain({ ...m, model: "x", slackToken: "x", channel: "CTEST", library: lib, log: { info() {}, warn() {}, error() {} } });
    expect(await sss.introPending()).toBe(false); // no #01 entry: do nothing
    m.rows.push(row({ title: "Scale & Sustain Stories #01: Village Enterprise", notes: "case:WEB-2026-001; design:DAHaON1C8Z4; slack:; thread:; routes:O; theme:Livelihoods and jobs; built with Claude on 7 Nov 2026, Tendi takes over from here", created: "2026-11-07T10:23:47Z" }));
    expect(await sss.introPending()).toBe(true);
    await sss.postIntro();
    expect(await sss.introPending()).toBe(false);
    m.rows[0] = row({ title: "Scale & Sustain Stories #01: Village Enterprise", notes: encodeNotes({ caseId: "WEB-2026-001", slackTs: "101.0" }), created: "2026-11-07T10:23:47Z" });
    saveSssState({ awaitingLogo: {} }); // even with the disk wiped, Notion says it is done
    expect(await sss.introPending()).toBe(false);
  });

  it("house style: no long dashes in what Tendi posts", () => {
    const t = postText({ issueNo: 1, org: "X", why: "w", canvaUrl: "u", notionUrl: "n", caseLink: "l", tags: ["X"], hasLogo: false, notesForTeam: "n", exportNote: "e" });
    expect(/[—–]/.test(INTRO_TEXT + t)).toBe(false);
  });
});
