import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { nativeCompilerPath } from "#src/capabilities/enforcement/application/program-files.ts";
import { ConductorError } from "#src/shared/core.ts";

/** One error as the compiler prints it. */
export interface CompilerError {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly code: number;
  readonly text: string;
}

const ERROR_LINE = /^(.+?)\((\d+),(\d+)\): error TS(\d+): (.*)$/;
const GLOBAL_LINE = /^error TS(\d+): (.*)$/;
const TIMEOUT_MS = 10 * 60_000;

/** The compiler's printed errors. An indented line goes on with the one before it. */
export function readCompilerOutput(root: string, output: string): CompilerError[] {
  const errors: CompilerError[] = [];
  for (const line of output.split("\n")) {
    const match = ERROR_LINE.exec(line);
    const globalMatch = GLOBAL_LINE.exec(line);
    if (match) {
      const [, path = "", lineText = "1", columnText = "1", code = "0", text = ""] = match;
      const file = isAbsolute(path) ? relative(root, path) : path;
      errors.push({
        file: file.split(sep).join("/"),
        line: Number(lineText),
        column: Number(columnText),
        code: Number(code),
        text,
      });
    } else if (globalMatch) {
      errors.push({
        file: "package.json",
        line: 1,
        column: 1,
        code: Number(globalMatch[1]),
        text: globalMatch[2] ?? "",
      });
    } else {
      const last = errors.pop();
      if (last) errors.push(line.trim() ? { ...last, text: `${last.text} ${line.trim()}` } : last);
    }
  }
  return errors;
}

/**
 * Every type error, found by the newest TypeScript, which is a program of its
 * own and about twenty times as fast as the one that runs inside Conductor.
 * Its settings lie in a folder of Conductor's, so no project file is read for them.
 */
export function findTypeErrors(
  root: string,
  sourceFiles: readonly string[],
  options: Readonly<Record<string, unknown>>,
): CompilerError[] {
  const settingsDir = mkdtempSync(join(tmpdir(), "conductor-types-"));
  try {
    const settingsPath = join(settingsDir, "tsconfig.json");
    const files = sourceFiles.map((file) => join(root, file));
    writeFileSync(settingsPath, JSON.stringify({ compilerOptions: options, files }));
    const run = Bun.spawnSync([nativeCompilerPath(), "--project", settingsPath, "--pretty", "false"], {
      cwd: root,
      env: { PATH: "/usr/bin:/bin" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: TIMEOUT_MS,
      maxBuffer: 512 * 1024 * 1024,
    });
    const errors = readCompilerOutput(root, run.stdout.toString());
    // Exit 0 is clean, 1 and 2 are errors in the code. Anything else, or errors it did not print, is no answer.
    const isAnswer = run.exitCode === 0 || ((run.exitCode === 1 || run.exitCode === 2) && errors.length > 0);
    if (isAnswer) return errors;
    const detail = `${run.stderr.toString()}${run.stdout.toString()}`.trim().slice(0, 500);
    throw new ConductorError("internal", `the type check did not finish (exit ${run.exitCode}): ${detail}`);
  } finally {
    rmSync(settingsDir, { recursive: true, force: true });
  }
}
