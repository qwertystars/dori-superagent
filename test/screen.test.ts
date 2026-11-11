import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { flushInbox, send } from "../src/harness.ts";
import { omoScreenIdle, omoScreenSteerable } from "../src/herdr.ts";
import { World } from "./fake.ts";

// Real omo screens captured with `herdr pane read --source recent`, sanitized (titles, costs, ids, paths replaced).
const screen = (name: string) => Bun.file(join(import.meta.dir, "fixtures", "screens", `${name}.txt`)).text();

describe("omoScreenIdle (#62: herdr reports an omo with live monitors as working)", () => {
  test("idle input rule between turns, monitors still live: idle", async () => {
    expect(omoScreenIdle(await screen("omo-idle-live-monitors"))).toBe(true);
  });

  test("a real turn shows esc to interrupt: not idle", async () => {
    expect(omoScreenIdle(await screen("omo-turn"))).toBe(false);
  });

  test("doubt keeps it working: dialog, draft in the input, no box, unknown layout, empty read", async () => {
    expect(omoScreenIdle(await screen("omo-dialog"))).toBe(false);
    expect(omoScreenIdle(await screen("omo-draft"))).toBe(false);
    expect(omoScreenIdle("$ ls\nREADME.md\n$ ")).toBe(false);
    expect(omoScreenIdle("──────────\n❯\nsomething else\n")).toBe(false);
    expect(omoScreenIdle("")).toBe(false);
  });

  test("an idle box with esc to interrupt anywhere on the screen is not idle", async () => {
    expect(omoScreenIdle("── • Working (9s • esc to interrupt) ──\n" + (await screen("omo-idle-live-monitors")))).toBe(false);
  });

  test("an idle box scrolled up above other output is not the bottom of the screen: not idle", async () => {
    const idle = await screen("omo-idle-live-monitors");
    expect(omoScreenIdle(idle + "\n".repeat(2) + ["more", "output", "below", "the", "box"].join("\n"))).toBe(false);
  });
});

// A turn that showed an async question (waitForAnswer false): the widget sits above the input box.
const withQuestion = (turn: string) =>
  turn.replace("── • Running eval", "? Question pending (1 unanswered)\n   Scope - Which part first?\n   enter to answer · /answer · or just type your reply\n── • Running eval");

describe("omoScreenSteerable (a working lead reads messages as steers)", () => {
  test("a running turn with an empty input: steerable, and never idle", async () => {
    const turn = await screen("omo-turn");
    expect(omoScreenSteerable(turn)).toBe(true);
    expect(omoScreenIdle(turn)).toBe(false);
  });

  test("doubt keeps it queued: idle input, draft, dialog, pending question, scrolled box, empty read", async () => {
    expect(omoScreenSteerable(await screen("omo-idle-live-monitors"))).toBe(false);
    expect(omoScreenSteerable((await screen("omo-turn")).replace(/^❯$/m, "❯ half typed note"))).toBe(false);
    expect(omoScreenSteerable(await screen("omo-dialog"))).toBe(false);
    expect(omoScreenSteerable(withQuestion(await screen("omo-turn")))).toBe(false);
    expect(omoScreenSteerable((await screen("omo-turn")) + "\n" + ["more", "output", "below", "the", "box"].join("\n"))).toBe(false);
    expect(omoScreenSteerable("")).toBe(false);
  });
});

describe("delivery to a pane herdr calls working", () => {
  function setup(screenText?: string, steerLead?: boolean) {
    const w = new World();
    const d = { ...w.deps(), ...(steerLead === undefined ? {} : { steerLead }) };
    const lead = w.addPane("w1:p1", "working");
    lead.screen = screenText;
    d.store.setRole("lead", "w1:p1");
    return { w, d, lead };
  }

  test("live monitors and an idle screen: the message is delivered", async () => {
    const { d, lead } = setup(await screen("omo-idle-live-monitors"));
    expect(await send(d, "lead", "hello", "cli")).toBe("DELIVERED");
    expect(lead.received).toEqual(["hello"]);
  });

  test("the lead in a real turn: the message is typed now, as a steer, with Enter and never Escape", async () => {
    const { w, d, lead } = setup(await screen("omo-turn"));
    w.promptFails.set("w1:p1", '{"error":{"code":"agent_not_ready"}}');
    expect(await send(d, "lead", "stop, wrong file", "omo-bot")).toBe("DELIVERED");
    expect(lead.received).toEqual(["stop, wrong file"]);
    expect(d.store.queued("w1:p1")).toEqual([]);
    const keys = w.calls.filter((c) => c.argv[1] === "send-keys").map((c) => c.argv[3]);
    expect(keys).toEqual(["enter"]);
  });

  test("DORI_STEER_LEAD off, a pending question, or a lane in a turn: queued and nothing is typed", async () => {
    const turn = await screen("omo-turn");
    for (const [screenText, steer] of [[turn, false], [withQuestion(turn), true]] as const) {
      const { w, d, lead } = setup(screenText, steer);
      expect(await send(d, "lead", "hello", "cli")).toBe("QUEUED");
      expect(lead.received).toEqual([]);
      expect(w.calls.some((c) => c.argv[1] === "send-text" || c.argv[0] === "agent")).toBe(false);
    }
    const { w, d } = setup(turn);
    const lane = w.addPane("w1:p5", "working");
    lane.screen = turn;
    expect(await send(d, "w1:p5", "hello", "lead")).toBe("QUEUED");
    expect(lane.received).toEqual([]);
  });

  test("a steer whose Enter failed is only re-submitted, never re-typed, on the next pass", async () => {
    const { w, d, lead } = setup(await screen("omo-turn"));
    w.promptFails.set("w1:p1", '{"error":{"code":"agent_not_ready"}}');
    w.keyFails = 3;
    expect(await send(d, "lead", "steer me", "omo-bot")).toBe("QUEUED");
    expect(d.store.queued("w1:p1")[0]?.attempt?.state).toBe("typed");
    expect(await flushInbox(d, "w1:p1")).toBe("delivered");
    expect(lead.received).toEqual(["steer me"]);
    expect(d.store.queued("w1:p1")).toEqual([]);
  });

  test("a failed screen read keeps the message queued", async () => {
    const { d, lead } = setup(undefined);
    expect(await send(d, "lead", "hello", "cli")).toBe("QUEUED");
    expect(lead.received).toEqual([]);
  });

  test("blocked is never read as idle, whatever the screen shows", async () => {
    const { w, d, lead } = setup(await screen("omo-idle-live-monitors"));
    lead.status = "blocked";
    expect(await send(d, "lead", "hello", "cli")).toBe("QUEUED");
    expect(w.calls.some((c) => c.argv[1] === "read")).toBe(false);
  });
});
