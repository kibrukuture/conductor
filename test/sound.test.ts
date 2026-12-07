import { describe, expect, test } from "bun:test";
import { createSoundPlayer, type SoundEvent } from "#src/telemetry/sound.ts";

function recorder(mode: "none" | "turn" | "plan", platform = "darwin") {
  const written: string[] = [];
  const spawned: string[][] = [];
  const player = createSoundPlayer(mode, {
    platform,
    write: (text) => written.push(text),
    spawn: (command) => spawned.push(command),
  });
  return { player, written, spawned };
}

describe("completion sound", () => {
  test("none plays nothing", () => {
    const { player, written, spawned } = recorder("none");
    player.play("turn");
    player.play("plan");
    expect(written).toEqual([]);
    expect(spawned).toEqual([]);
  });

  test("plan sounds only when the plan finishes", () => {
    const { player, written, spawned } = recorder("plan");
    player.play("turn");
    expect(written).toEqual([]);
    player.play("plan");
    expect(written).toEqual(["\x07"]);
    expect(spawned).toEqual([["afplay", "/System/Library/Sounds/Glass.aiff"]]);
  });

  test("turn sounds on both", () => {
    const events: SoundEvent[] = [];
    const { player, written } = recorder("turn");
    player.play("turn");
    player.play("plan");
    expect(written.length).toBe(2);
    expect(events).toEqual([]);
  });

  test("no audio command on non-mac hosts", () => {
    const { player, spawned, written } = recorder("plan", "linux");
    player.play("plan");
    expect(written).toEqual(["\x07"]);
    expect(spawned).toEqual([]);
  });

  test("a failing spawn or write never throws", () => {
    const player = createSoundPlayer("plan", {
      platform: "darwin",
      write: () => {
        throw new Error("closed pipe");
      },
      spawn: () => {
        throw new Error("no audio");
      },
    });
    expect(() => player.play("plan")).not.toThrow();
  });
});
