import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "fs";
import os from "os";
import path from "path";
import {
  parseMode,
  isExplicitTaskRequest,
  isPushPlan,
  overviewText,
  modeInstruction,
  threadKey,
  stickyMode,
  setSticky,
  MODE_TTL_MS,
} from "../slackbot/modes.js";

beforeAll(() => {
  process.env.PIDGI_DATA_DIR = mkdtempSync(path.join(os.tmpdir(), "pidgi-modes-"));
});

describe("parseMode", () => {
  it("reads a hashtag at the start, after the mention", () => {
    expect(parseMode("<@U123> #plan Recma rollout")).toEqual({ mode: "plan", rest: "Recma rollout" });
    expect(parseMode("#COACH how's my week")).toEqual({ mode: "coach", rest: "how's my week" });
    expect(parseMode("<@U1> - #task call Céline back")).toEqual({ mode: "task", rest: "call Céline back" });
  });
  it("reads the emoji, typed or as a Slack shortcode", () => {
    expect(parseMode("🗓️ Recma")).toEqual({ mode: "plan", rest: "Recma" });
    expect(parseMode("🗓 Recma").mode).toBe("plan");
    expect(parseMode(":compass: hi").mode).toBe("coach");
    expect(parseMode(":rocket: Recma offer").mode).toBe("launch");
    expect(parseMode(":pushpin: x").mode).toBe("task");
    expect(parseMode(":studio_microphone:").mode).toBe("gtd");
  });
  it("reads a hashtag Slack turned into a channel link", () => {
    expect(parseMode("<#C0123|plan> Recma")).toEqual({ mode: "plan", rest: "Recma" });
  });
  it("ignores tags and emoji halfway a sentence", () => {
    expect(parseMode("this is going great 🚀").mode).toBeNull();
    expect(parseMode("can we #plan later").mode).toBeNull();
    expect(parseMode("#planning is hard").mode).toBeNull();
  });
  it("knows help and done", () => {
    expect(parseMode("#help").mode).toBe("help");
    expect(parseMode("❓").mode).toBe("help");
    expect(parseMode("what can you do?").mode).toBe("help");
    expect(parseMode("help").mode).toBe("help");
    expect(parseMode("help me plan Recma").mode).toBeNull();
    expect(parseMode("#done").mode).toBe("done");
    expect(parseMode("#done thanks, what's on my calendar").rest).toBe("thanks, what's on my calendar");
  });
});

describe("isExplicitTaskRequest", () => {
  it("only fires on an explicit ask for a card", () => {
    expect(isExplicitTaskRequest("add this to the touchdown agenda")).toBe(true);
    expect(isExplicitTaskRequest("put it on the events list")).toBe(true);
    expect(isExplicitTaskRequest("task for Laura: send the deck")).toBe(true);
    expect(isExplicitTaskRequest("zet dit op het bord")).toBe(true);
  });
  it("leaves scoping talk alone", () => {
    expect(isExplicitTaskRequest("what are the tasks for this project?")).toBe(false);
    expect(isExplicitTaskRequest("let's break the Recma tasks down into hours")).toBe(false);
    expect(isExplicitTaskRequest("what's on the agenda for my 1-on-1")).toBe(false);
    expect(isExplicitTaskRequest("add the tasks in Teamleader")).toBe(false);
  });
});

describe("push the plan", () => {
  it("recognises the phrase", () => {
    expect(isPushPlan("ok push the plan")).toBe(true);
    expect(isPushPlan("zet de planning door")).toBe(true);
    expect(isPushPlan("zet het plan")).toBe(true);
    expect(isPushPlan("looks good, push it")).toBe(true);
    expect(isPushPlan("what's the plan")).toBe(false);
  });
});

describe("overview", () => {
  it("shows only the modes a person can use", () => {
    const team = overviewText({ gtd: false, launch: false });
    expect(team).toContain("#plan");
    expect(team).toContain("#coach");
    expect(team).toContain("#task");
    expect(team).not.toContain("#gtd");
    expect(team).not.toContain("#launch");
    const niels = overviewText({ gtd: true, launch: true });
    expect(niels).toContain("#gtd");
    expect(niels).toContain("#launch");
  });
  it("never mentions budgets, margins or percentages", () => {
    const all = [overviewText({ gtd: true, launch: true }), modeInstruction("plan", false), modeInstruction("plan", true), modeInstruction("coach", false), modeInstruction("launch", false)].join("\n");
    expect(all).not.toMatch(/margin|%|percent|budget/i);
  });
});

describe("sticky modes", () => {
  it("plan and coach stick, others don't, and they expire", () => {
    const k = threadKey("C1", "111.1");
    setSticky(k, "plan", 1000);
    expect(stickyMode(k, 2000)).toBe("plan");
    expect(stickyMode(k, 1000 + MODE_TTL_MS + 1)).toBeNull();
    setSticky(k, "coach", 5000);
    setSticky(k, "task", 6000); // another mode switches it off
    expect(stickyMode(k, 7000)).toBeNull();
    const dm = threadKey("D1");
    setSticky(dm, "coach", 1000);
    expect(stickyMode(dm, 2000)).toBe("coach");
    setSticky(dm, null, 3000);
    expect(stickyMode(dm, 4000)).toBeNull();
  });
});
