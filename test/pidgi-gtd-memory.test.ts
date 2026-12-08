/**
 * After GTD, the DM's memory holds the recording itself (title, link, Notion's summary, the
 * suggested follow-ups), so "make an update on this for the team" has something to work from.
 */
import { describe, it, expect } from "vitest";
import { gtdMemory, GTD_MEMORY_CHARS } from "../slackbot/gtd.js";

const task = (title: string, board: string, deadline: string | null = null) =>
  ({ id: title, board, title, context: "", evidence: "", deadline, deadlineQuote: null, project: null, responsible: null, duplicateOf: null }) as any;

describe("gtdMemory", () => {
  it("keeps title, link, summary and the suggestions with their board and deadline", () => {
    const m = gtdMemory({
      title: "WWF and PeakNine North Sea restoration financing sync",
      url: "https://www.notion.so/abc",
      recordedOn: "2026-12-08",
      text: "Sarah is building a finance memo for the North Sea Alliance.",
      tasks: [task("Send Sarah the UK initiative", "mothership"), task("Post on LinkedIn to nudge Sarah", "mothership", "2027-01-15")],
    });
    expect(m).toContain('"WWF and PeakNine North Sea restoration financing sync" (https://www.notion.so/abc), recorded on 2026-12-08: 2 suggestion(s)');
    expect(m).toContain("Sarah is building a finance memo");
    expect(m).toMatch(/- Send Sarah the UK initiative → .+/);
    expect(m).toMatch(/- Post on LinkedIn to nudge Sarah → .+, by 2027-01-15/);
    expect(m).toContain("not added to any board until");
  });

  it("caps a long summary and says the rest is one tool call away", () => {
    const m = gtdMemory({ title: "T", url: "u", recordedOn: "d", text: "x".repeat(GTD_MEMORY_CHARS + 500), tasks: [] });
    expect(m).toContain(`first ${GTD_MEMORY_CHARS} characters; read_recording has the rest`);
    expect(m.length).toBeLessThan(GTD_MEMORY_CHARS + 400);
  });

  it("says so when Notion gave no summary", () => {
    expect(gtdMemory({ title: "T", url: "u", recordedOn: "d", text: "  ", tasks: [] })).toMatch(/no summary or notes.*read_recording/);
  });
});
