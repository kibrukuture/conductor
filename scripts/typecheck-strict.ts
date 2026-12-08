import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const BASELINE = "tsconfig.strict-baseline.json";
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isBaseline(value: unknown): value is { keys: string[] } {
  if (!isRecord(value)) return false;
  const keys = value["keys"];
  return Array.isArray(keys) && keys.every((key) => typeof key === "string");
}

function readBaseline(): string[] | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(ROOT, BASELINE), "utf8"));
    return isBaseline(parsed) ? parsed.keys : null;
  } catch {
    return null;
  }
}

const { errors, crashed } = runTsc();
if (crashed) {
  console.error(`strict typecheck could not run:\n${crashed}`);
  process.exit(1);
}
const keys = [...new Set(errors.map((error) => error.key))].sort();

if (Bun.argv.includes("--write-baseline")) {
  writeFileSync(join(ROOT, BASELINE), `${JSON.stringify({ keys }, null, 2)}\n`);
  console.log(`strict baseline written with ${keys.length} keys from ${errors.length} errors`);
  process.exit(0);
}

const baseline = readBaseline();
if (!baseline) {
  console.error(`no baseline at ${BASELINE}; run: bun run typecheck:strict --write-baseline`);
  process.exit(1);
}
const known = new Set(baseline);
const added = errors.filter((error) => !known.has(error.key));
const fixed = baseline.filter((key) => !keys.includes(key));
console.log(`strict type errors: ${errors.length} (${keys.length} distinct, ${baseline.length} baseline keys)`);
if (fixed.length > 0) console.log(`ratchet can shrink by ${fixed.length} keys`);
if (added.length > 0) {
  console.error(`new strict type errors: ${added.length}`);
  for (const error of added.slice(0, 30)) console.error(`  ${error.file}: ${error.code} ${error.message}`);
  if (added.length > 30) console.error(`  ... and ${added.length - 30} more`);
  process.exit(1);
}
console.log("strict typecheck: no new errors");
