import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxSkipReason, startComputerSession } from "#src/capabilities/computer/index.ts";
import { assertNonBlank, assertRegions } from "#src/capabilities/visual/index.ts";
import { browserProofSkipReason } from "#test/browser-proof-gate.ts";

const skipReason = browserProofSkipReason() ?? sandboxSkipReason();
const caseName = "starts, runs a command, screenshots, clicks, types and stops";
const labelled = skipReason ? `${caseName} (skipped: ${skipReason})` : caseName;
const sandboxTest = skipReason ? test.skip : test;

const WINDOW = [
  "export DISPLAY=:1",
  "setsid -f xfce4-terminal --title=conductor-sandbox --geometry=60x20+100+100 --color-bg=#d32f2f --color-text=#ffffff " +
    '-x sh -c \'read line; printf "%s" "$line" > /tmp/conductor-typed.txt; sleep 60\'',
  "for i in $(seq 1 100); do xdotool search --onlyvisible --name conductor-sandbox >/dev/null 2>&1 && exit 0; sleep 0.2; done",
  "exit 1",
].join("; ");

describe("computer sandbox", () => {
  sandboxTest(
    labelled,
    async () => {
      const session = await startComputerSession({
        outputDir: mkdtempSync(join(tmpdir(), "computer-sandbox-")),
        timeoutMs: 600_000,
      });
      try {
        const command = await session.run("printf 'conductor-sandbox\\n'");
        expect(command.exitCode).toBe(0);
        expect(command.stdout).toContain("conductor-sandbox");

        const opened = await session.run(WINDOW, 120_000);
        expect(opened.exitCode).toBe(0);

        const capture = await session.screenshot("window");
        expect(existsSync(capture.path)).toBe(true);
        expect(capture.bytes).toBeGreaterThan(2_000);
        const digest = new Bun.CryptoHasher("sha256").update(readFileSync(capture.path)).digest("hex");
        expect(digest).toBe(capture.sha256);
        await assertNonBlank(capture.path);
        await assertRegions(capture.path, [
          { name: "terminal", x: 250, y: 190, width: 100, height: 30, color: "#d32f2f", tolerance: 20, minShare: 0.9 },
        ]);

        await session.click(300, 200);
        await session.type("hello\n");
        const typed = await session.run(
          "for i in $(seq 1 50); do test -s /tmp/conductor-typed.txt && { cat /tmp/conductor-typed.txt; exit 0; }; sleep 0.2; done; exit 1",
          20_000,
        );
        expect(typed.exitCode).toBe(0);
        expect(typed.stdout).toBe("hello");
      } finally {
        await session.stop();
        await session.stop();
      }
    },
    900_000,
  );
});
