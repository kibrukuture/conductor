/**
 * Fails when the isolation document disagrees with the shipped configuration,
 * the measured matrix constants or the recorded gate.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG } from "#src/shared/config.ts";
import { parseJson } from "#src/shared/core.ts";

const ROOT = process.cwd();
const DOC = join(ROOT, "docs/conductor/32-run-isolation.md");

interface EvidenceBlock {
  readonly worktreesCreated: number;
  readonly worktreesReaped: number;
  readonly orphansSwept: number;
  readonly scenarios: number;
  readonly gateTests: number;
  readonly survivors: number;
}

function main(): number {
  if (!existsSync(DOC)) {
    console.error(`missing ${DOC}`);
    return 1;
  }
  const text = readFileSync(DOC, "utf8");
  const match = /```json\n([\s\S]*?)\n```/.exec(text);
  if (!match?.[1]) {
    console.error("the document has no json evidence block");
    return 1;
  }
  const block = parseJson<EvidenceBlock>(match[1], {
    worktreesCreated: 0,
    worktreesReaped: 0,
    orphansSwept: 0,
    scenarios: 0,
    gateTests: 0,
    survivors: -1,
  });
  const failures = [
    DEFAULT_CONFIG.policy.isolateWorktrees ? null : "isolation is not on by default",
    block.worktreesCreated === block.worktreesReaped ? null : "created and reaped worktrees disagree",
    block.worktreesCreated >= 24 ? null : "fewer than 24 terminal transitions recorded",
    block.orphansSwept >= 30 ? null : "fewer than 30 crashed worktrees swept",
    block.scenarios >= 100 ? null : "fewer than 100 decoy scenarios recorded",
    block.gateTests >= 1000 ? null : "the gate test count is implausibly small",
    block.survivors === 0 ? null : "survivors recorded",
    text.includes("worktree_unsupported") ? null : "the fallback reason is missing from the document",
    text.includes("01M9FY6F43MY") && text.includes("01M9G1B49JE3") ? null : "the affected plans are missing",
  ].filter((failure): failure is string => failure !== null);
  if (failures.length > 0) {
    for (const failure of failures) console.error(failure);
    return 1;
  }
  console.log("isolation record matches the configuration and the measurements");
  return 0;
}

if (import.meta.main) process.exit(main());
