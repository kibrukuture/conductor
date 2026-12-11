import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const WORKFLOW = join(ROOT, ".github", "workflows", "ci.yml");
const GATE = "bun run gate:checks";
const SHARD = "bun test --shard=${{ matrix.shard }}/${{ strategy.job-total }}";

interface Finding {
  readonly ok: boolean;
  readonly detail: string;
}

function check(ok: boolean, detail: string): Finding {
  return { ok, detail };
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null;
}

function triggerNames(workflow: Record<string, unknown>): string[] {
  const triggers = workflow["on"];
  if (Array.isArray(triggers)) return triggers.filter((entry): entry is string => typeof entry === "string");
  if (isRecord(triggers)) return Object.keys(triggers);
  return [];
}

function gateSteps(gate: Record<string, unknown>): Record<string, unknown>[] {
  const steps = gate["steps"];
  if (!Array.isArray(steps)) return [];
  return steps.filter(isRecord);
}

function warningOnly(gate: Record<string, unknown>): boolean {
  if (gate["continue-on-error"] === true) return true;
  return gateSteps(gate).some((step) => step["continue-on-error"] === true || step["if"] === false);
}

function checkWorkflow(workflow: Record<string, unknown>): Finding[] {
  const findings: Finding[] = [];
  const names = triggerNames(workflow);
  findings.push(check(names.includes("pull_request"), "pull_request trigger"));
  findings.push(check(names.includes("merge_group"), "merge_group trigger"));

  const permissions = workflow["permissions"];
  findings.push(
    check(isRecord(permissions) && permissions["contents"] === "read", "contents: read permission"),
  );

  const jobs = workflow["jobs"];
  const shard = isRecord(jobs) ? jobs["shard"] : undefined;
  findings.push(check(isRecord(shard), "job shard exists"));
  if (!isRecord(shard)) return findings;
  findings.push(check(typeof shard["runs-on"] === "string", "shard has a runner"));
  findings.push(check(!warningOnly(shard), "shard has no continue-on-error or if: false"));
  const strategy = shard["strategy"];
  const matrix = isRecord(strategy) ? strategy["matrix"] : undefined;
  const shardList = isRecord(matrix) ? matrix["shard"] : undefined;
  findings.push(check(Array.isArray(shardList) && shardList.length > 1, "shard matrix has more than one job"));
  const shardSteps = gateSteps(shard);
  const shardRuns = shardSteps.map((step) => (typeof step["run"] === "string" ? step["run"] : ""));
  const shardUses = shardSteps.map((step) => (typeof step["uses"] === "string" ? step["uses"] : ""));
  findings.push(check(shardUses.some((use) => use.startsWith("oven-sh/setup-bun")), "shard setup-bun action"));
  findings.push(check(shardRuns.some((run) => run.includes("bun install")), "shard bun install runs"));
  findings.push(
    check(
      shardRuns.some((run) => run.includes("playwright install --with-deps chromium")),
      "shard installs Chromium and system dependencies",
    ),
  );
  findings.push(check(shardRuns.some((run) => run.includes("apt-get install -y ffmpeg")), "shard installs ffmpeg"));
  findings.push(check(shardRuns.some((run) => run.startsWith(SHARD)), "shard uses the native --shard command"));

  const checks = isRecord(jobs) ? jobs["checks"] : undefined;
  findings.push(check(isRecord(checks), "job checks exists"));
  if (!isRecord(checks)) return findings;
  findings.push(check(typeof checks["runs-on"] === "string", "checks has a runner"));
  findings.push(check(!warningOnly(checks), "checks has no continue-on-error or if: false"));
  const checkSteps = gateSteps(checks);
  const runs = checkSteps.map((step) => (typeof step["run"] === "string" ? step["run"] : ""));
  const uses = checkSteps.map((step) => (typeof step["uses"] === "string" ? step["uses"] : ""));
  findings.push(check(uses.some((use) => use.startsWith("oven-sh/setup-bun")), "setup-bun action"));
  findings.push(check(runs.some((run) => run.includes("bun install")), "bun install runs"));
  findings.push(check(runs.some((run) => run.includes("tools:install")), "type tools install runs"));
  findings.push(check(runs.includes(GATE), "exact gate:checks command runs"));

  const gate = isRecord(jobs) ? jobs["gate"] : undefined;
  findings.push(check(isRecord(gate), "job gate exists"));
  if (!isRecord(gate)) return findings;
  findings.push(check(gate["name"] === "gate", "job name is gate"));
  findings.push(check(typeof gate["runs-on"] === "string", "gate has a runner"));
  findings.push(check(!warningOnly(gate), "no continue-on-error or if: false"));
  const needs = gate["needs"];
  const needsList = Array.isArray(needs)
    ? needs.filter((entry): entry is string => typeof entry === "string")
    : typeof needs === "string"
      ? [needs]
      : [];
  findings.push(check(needsList.includes("shard"), "gate needs the shard job"));
  findings.push(check(needsList.includes("checks"), "gate needs the checks job"));
  findings.push(
    check(typeof gate["if"] === "string" && gate["if"].startsWith("always()"), "gate aggregates every job"),
  );
  findings.push(
    check(
      gateSteps(gate).some(
        (step) =>
          typeof step["if"] === "string" &&
          step["if"].includes("needs.shard.result") &&
          step["if"].includes("needs.checks.result") &&
          typeof step["run"] === "string" &&
          step["run"].includes("exit 1"),
      ),
      "gate fails when a shard or the checks fail",
    ),
  );
  return findings;
}

function parseWorkflow(): { workflow: Record<string, unknown> | null; findings: Finding[] } {
  if (!existsSync(WORKFLOW)) {
    return { workflow: null, findings: [check(false, `${WORKFLOW} does not exist`)] };
  }
  const parsed: unknown = Bun.YAML.parse(readFileSync(WORKFLOW, "utf8"));
  if (!isRecord(parsed)) {
    return { workflow: null, findings: [check(false, "the workflow is not a YAML mapping")] };
  }
  return { workflow: parsed, findings: [] };
}

function runGate(): boolean {
  const run = Bun.spawnSync(["/bin/sh", "-c", GATE], { cwd: ROOT, stdout: "inherit", stderr: "inherit" });
  return run.exitCode === 0;
}

const parsed = parseWorkflow();
for (const finding of parsed.findings) console.log(`${finding.ok ? "ok" : "FAIL"} ${finding.detail}`);
if (!parsed.workflow) process.exit(1);

const findings = checkWorkflow(parsed.workflow);
for (const finding of findings) console.log(`${finding.ok ? "ok" : "FAIL"} ${finding.detail}`);
if (findings.some((finding) => !finding.ok)) process.exit(1);


console.log(`ci-workflow: workflow structure is valid, running the gate: ${GATE}`);
if (!runGate()) {
  console.error("ci-workflow: the gate failed");
  process.exit(1);
}
console.log("ci-workflow: gate passed");
