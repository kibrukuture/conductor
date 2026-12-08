import { join } from "node:path";

const ROOT = process.cwd();
const CONFIG = "tsconfig.strict.json";

interface StrictError {
  readonly key: string;
  readonly file: string;
  readonly code: string;
  readonly message: string;
}

function runTsc(): { errors: StrictError[]; crashed: string | null } {
  const bin = join(ROOT, "node_modules", ".bin", "tsc");
  const result = Bun.spawnSync([bin, "-p", CONFIG, "--noEmit", "--pretty", "false"], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = `${result.stdout.toString()}\n${result.stderr.toString()}`;
  const errors: StrictError[] = [];
  for (const line of output.split("\n")) {
    const match = /^(.+?)\(\d+,\d+\): error (TS\d+): (.+)$/.exec(line);
    if (!match) continue;
    const file = match[1] ?? "";
    const code = match[2] ?? "";
    const message = (match[3] ?? "").trim();
    errors.push({ key: `${file}|${code}|${message}`, file, code, message });
  }
  if (result.exitCode !== 0 && errors.length === 0) {
    return { errors, crashed: output.trim().slice(0, 1200) || `tsc exited ${result.exitCode}` };
  }
  return { errors, crashed: null };
}

const { errors, crashed } = runTsc();
if (crashed) {
  console.error(`strict typecheck could not run:\n${crashed}`);
  process.exit(1);
}
const keys = [...new Set(errors.map((error) => error.key))].sort();
console.log(`strict type errors: ${errors.length} (${keys.length} distinct)`);
if (errors.length > 0) {
  console.error(`strict type errors: ${errors.length}`);
  for (const error of errors.slice(0, 30)) console.error(`  ${error.file}: ${error.code} ${error.message}`);
  if (errors.length > 30) console.error(`  ... and ${errors.length - 30} more`);
  process.exit(1);
}
console.log("strict typecheck: clean");
