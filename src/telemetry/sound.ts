export type SoundMode = "none" | "turn" | "plan";
export type SoundEvent = "turn" | "plan";

export interface SoundPlayer {
  play(event: SoundEvent): void;
}

export interface SoundOptions {
  platform?: string;
  write?: (text: string) => void;
  spawn?: (commandArgs: string[]) => void;
  soundFile?: string;
}

/**
 * `plan` sounds once when a plan reaches a terminal state, `turn` also sounds
 * when each run ends. The bell always goes to the terminal; on macOS a system
 * sound plays too when it can. It never throws.
 */
export function createSoundPlayer(mode: SoundMode, options: SoundOptions = {}): SoundPlayer {
  const platform = options.platform ?? process.platform;
  const write = options.write ?? ((text: string) => process.stderr.write(text));
  const spawn =
    options.spawn ??
    ((commandArgs: string[]) => {
      Bun.spawn(commandArgs, { stdout: "ignore", stderr: "ignore", stdin: "ignore" });
    });
  const soundFile = options.soundFile ?? "/System/Library/Sounds/Glass.aiff";
  let hasFailed = false;

  return {
    play(event: SoundEvent): void {
      if (mode === "none" || hasFailed) return;
      if (mode === "plan" && event !== "plan") return;
      try {
        write("\x07");
        if (platform === "darwin") spawn(["afplay", soundFile]);
      } catch {
        // Sound is never a reason to fail, and a machine without it is not asked again.
        hasFailed = true;
      }
    },
  };
}

export const silentSound: SoundPlayer = { play() {} };
