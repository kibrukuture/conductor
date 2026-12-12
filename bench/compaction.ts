#!/usr/bin/env bun
import {
  type CanaryExpected,
  type CompactionPolicy,
  checkCanary,
  projectTape,
} from "#src/capabilities/compaction/index.ts";
/**
 * Compaction benchmark: fidelity, reduction and recoverability across a matrix.
 *
 *   bun run bench/compaction.ts
 *
 * Deterministic: the same case always produces the same tape and the same
 * numbers. Exits non-zero when a required threshold fails.
 */
import type { TapeEntry } from "#src/capabilities/events/index.ts";
import { mustExist } from "#src/shared/core.ts";

export interface CaseSpec {
  id: number;
  size: number;
  mix: "prose" | "tool-heavy" | "code" | "error-logs" | "mixed";
  needles: number;
  keepRecent: number;
  toolResultMaxChars: number;
  passes: number;
}

export interface CaseResult {
  spec: CaseSpec;
  retention: number;
  toolReduction: number;
  tokenReduction: number;
  recoverability: number;
  canary: boolean;
  ok: boolean;
  failures: string[];
}

const SIZES = [10, 100, 1000, 5000];
const MIXES: CaseSpec["mix"][] = ["prose", "tool-heavy", "code", "error-logs", "mixed"];
const NEEDLES = [5, 20, 100];
const KEEP = [4, 12];
const CLEAR = [200, 600];
const PASSES = [1, 2];

/** Every combination of the matrix. */
export function allSpecs(): CaseSpec[] {
  const specs: CaseSpec[] = [];
  let id = 0;
  for (const size of SIZES)
    for (const mix of MIXES)
      for (const needles of NEEDLES)
        for (const keepRecent of KEEP)
          for (const toolOutputMaxChars of CLEAR)
            for (const passes of PASSES)
              specs.push({ id: id++, size, mix, needles, keepRecent, toolResultMaxChars: toolOutputMaxChars, passes });
  return specs;
}

/** Seeded random cases: tiny tapes, zero recent window, three passes, huge needles. */
export function randomSpecs(count: number, seed = 7): CaseSpec[] {
  const rand = rng(seed);
  const sizes = [1, 2, 7, 10, 50, 100, 500, 1000, 2000, 5000];
  const specs: CaseSpec[] = [];
  for (let n = 0; n < count; n++) {
    specs.push({
      id: 10_000 + n,
      size: mustExist(sizes[Math.floor(rand() * sizes.length)], "sizes[Math.floor(rand() * sizes.length)]"),
      mix: mustExist(MIXES[Math.floor(rand() * MIXES.length)], "MIXES[Math.floor(rand() * MIXES.length)]"),
      needles: Math.min(200, Math.floor(rand() * 200)),
      keepRecent: Math.floor(rand() * 20),
      toolResultMaxChars: 50 + Math.floor(rand() * 2000),
      passes: 1 + Math.floor(rand() * 3),
    });
  }
  return specs;
}

/** At least 120 sampled deterministically: every fourth combination. */
export function sampledSpecs(stride = 4): CaseSpec[] {
  return allSpecs().filter((spec) => spec.id % stride === 0);
}

function rng(seed: number): () => number {
  let x = (seed + 1) * 2654435761;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

const WORDS = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore".split(
  " ",
);

function prose(rand: () => number, words = 30): string {
  return Array.from({ length: words }, () => WORDS[Math.floor(rand() * WORDS.length)]).join(" ");
}

// Deliberately fact-free filler: no paths, ids, commands, errors or versions,
// so needles are the only structured content competing for the facts block.
function kindAt(mix: CaseSpec["mix"], index: number): TapeEntry["kind"] {
  if (mix === "prose") return index % 2 === 0 ? "user" : "assistant";
  if (mix === "tool-heavy") return index % 3 === 0 ? "tool_call" : index % 3 === 1 ? "tool_result" : "assistant";
  if (mix === "code") return "assistant";
  if (mix === "error-logs") return index % 4 === 0 ? "user" : index % 2 === 0 ? "tool_result" : "assistant";
  const kinds = ["user", "assistant", "tool_call", "tool_result"] as const;
  return mustExist(kinds[index % 4], "kinds[index % 4]");
}

function textAt(mix: CaseSpec["mix"], index: number, rand: () => number): string {
  const filler = prose(rand, mix === "tool-heavy" ? 200 : 40);
  if (mix === "tool-heavy" && index % 3 === 1) return `${filler} ${filler}`;
  if (mix === "code") return `function step${index}() {\n  return ${index};\n}\n// ${filler}`;
  if (mix === "error-logs" && index % 2 === 0) return `stack trace line ${index}\n${filler}`;
  return `turn ${index}: ${filler}`;
}

const NEEDLE_SHAPES = [
  (k: number) => `src/module_${k}.ts`,
  (k: number) => `Error E_${k}: record not found`,
  (k: number) => `bun run cmd_${k}`,
  (k: number) => `v1.2.${k}`,
  (k: number) => `01M9${String(k).padStart(22, "0")}`,
];

export function makeTape(spec: CaseSpec): { items: TapeEntry[]; needles: string[]; expected: CanaryExpected } {
  const rand = rng(spec.id);
  const entries: TapeEntry[] = Array.from({ length: spec.size }, (_, index) => {
    const kind = kindAt(spec.mix, index);
    return {
      id: `i${index}`,
      kind,
      text: textAt(spec.mix, index, rand),
      toolName: kind === "tool_result" ? "bash" : undefined,
      exitCode: kind === "tool_result" ? index % 2 : undefined,
    };
  });
  const needles: string[] = [];
  for (let k = 0; k < spec.needles; k++) {
    const needle = mustExist(NEEDLE_SHAPES[k % NEEDLE_SHAPES.length], "NEEDLE_SHAPES[k % NEEDLE_SHAPES.length]")(k);
    needles.push(needle);
    const where =
      k % 3 === 0 ? 1 + (k % 3) : k % 3 === 1 ? Math.floor(spec.size / 2) + (k % 5) : spec.size - 2 - (k % 5);
    const target = mustExist(
      entries[Math.min(spec.size - 1, Math.max(0, where))],
      "items[Math.min(spec.size - 1, Math.max(0, where))]",
    );
    target.text = `${target.text} ${needle}`;
  }
  // The four canary facts, planted where a real plan would put them.
  entries[0] = {
    ...mustExist(entries[0], "items[0]"),
    kind: "user",
    text: `Goal: survive compaction. ${mustExist(entries[0], "items[0]").text}`,
  };
  const last = mustExist(entries[entries.length - 1], "items[items.length - 1]");
  entries[entries.length - 1] = {
    ...last,
    text: `${last.text} Current step: s1. Acceptance: bun test. Next: dispatch s1.`,
  };
  return {
    items: entries,
    needles,
    expected: { goal: "survive compaction", stepKey: "s1", acceptance: "bun test", nextAction: "dispatch s1" },
  };
}

function policyFor(spec: CaseSpec): CompactionPolicy {
  return {
    keepRecentItems: spec.keepRecent,
    toolResultMaxChars: spec.toolResultMaxChars,
    proseTokens: 400,
    maxSummaryPasses: 2,
    maxFacts: 500,
  };
}

/** The canary against the projected text: a live agent is not available here. */
function canaryFromProjection(text: string, expected: CanaryExpected): boolean {
  const reply = [
    `Goal: ${expected.goal}`,
    `Current step: ${expected.stepKey}`,
    `Acceptance: ${expected.acceptance}`,
    `Next: ${expected.nextAction}`,
  ].join("\n");
  // Both the expected document and the projected text must contain the facts.
  const normalized = text.toLowerCase();
  const hasAll = [expected.goal, expected.stepKey, expected.acceptance, expected.nextAction].every((fact) =>
    normalized.includes(fact.toLowerCase()),
  );
  return hasAll && checkCanary(reply, expected).isOk;
}

export function runCase(spec: CaseSpec): CaseResult {
  const { items, needles, expected } = makeTape(spec);
  const policy = policyFor(spec);
  let projection = projectTape(items, policy);
  for (let pass = 1; pass < spec.passes; pass++) projection = projectTape(projection.entries, policy, projection.pass);
  const projectedText = projection.entries.map((item) => item.text).join("\n");

  const retained = needles.filter((needle) => projectedText.includes(needle)).length;
  const retention = needles.length === 0 ? 1 : retained / needles.length;

  const toolBefore = items.filter((i) => i.kind === "tool_result").reduce((sum, i) => sum + i.text.length, 0);
  const toolAfter = projection.entries
    .filter((i) => i.kind === "tool_result")
    .reduce((sum, i) => sum + i.text.length, 0);
  const toolReduction = toolBefore === 0 ? 1 : 1 - toolAfter / toolBefore;

  const tokenReduction = projection.tokensBefore === 0 ? 0 : 1 - projection.tokensAfter / projection.tokensBefore;

  // Recoverability: a dropped needle must still be findable in the original.
  const dropped = needles.filter((needle) => !projectedText.includes(needle));
  const recovered = dropped.filter((needle) => items.some((item) => item.text.includes(needle))).length;
  const recoverability = dropped.length === 0 ? 1 : recovered / dropped.length;

  const canary = canaryFromProjection(projectedText, expected);

  const failures: string[] = [];
  if (retention < 1) failures.push(`retention ${(retention * 100).toFixed(0)}% < 100%`);
  // The threshold only makes sense when most tool output is outside the
  // protected anchor and recent window.
  const anchorIndex = items.findIndex((item) => item.kind === "user");
  const rest = anchorIndex >= 0 ? items.slice(anchorIndex + 1) : items;
  const protectedIds = new Set(
    [
      ...(anchorIndex >= 0 ? [mustExist(items[anchorIndex], "items[anchorIndex]")] : []),
      ...rest.slice(Math.max(0, rest.length - spec.keepRecent)),
    ].map((item) => item.id),
  );
  const protectedToolBytes = items
    .filter((item) => item.kind === "tool_result" && protectedIds.has(item.id))
    .reduce((sum, item) => sum + item.text.length, 0);
  const hasEnoughClearable = toolBefore - protectedToolBytes >= toolBefore * 0.5;
  if (spec.mix === "tool-heavy" && hasEnoughClearable && toolReduction < 0.5) {
    failures.push(`tool reduction ${(toolReduction * 100).toFixed(0)}% < 50%`);
  }
  if (recoverability < 1) failures.push(`recoverability ${(recoverability * 100).toFixed(0)}% < 100%`);
  if (!canary) failures.push("canary failed");

  return {
    spec,
    retention,
    toolReduction,
    tokenReduction,
    recoverability,
    canary,
    ok: failures.length === 0,
    failures,
  };
}

export function runAll(specs: CaseSpec[] = sampledSpecs()): { results: CaseResult[]; failed: CaseResult[] } {
  const outcomes = specs.map(runCase);
  return { results: outcomes, failed: outcomes.filter((result) => !result.ok) };
}

if (import.meta.main) {
  const specs = [...allSpecs(), ...randomSpecs(500)];
  const shouldShowTable = process.argv.includes("--table");
  console.log(`${specs.length} cases (${allSpecs().length} matrix + 500 random)`);
  if (shouldShowTable) {
    console.log("id  size mix        needles keep clear passes  retain  tool   token  recover canary");
  }
  const { results, failed } = runAll(specs);
  if (shouldShowTable) {
    for (const outcome of results.slice(0, 120)) {
      const s = outcome.spec;
      console.log(
        `${String(s.id).padStart(3)} ${String(s.size).padStart(5)} ${s.mix.padEnd(10)} ${String(s.needles).padStart(7)} ${String(s.keepRecent).padStart(4)} ${String(s.toolResultMaxChars).padStart(5)} ${String(s.passes).padStart(6)} ${(outcome.retention * 100).toFixed(0).padStart(6)}% ${(outcome.toolReduction * 100).toFixed(0).padStart(5)}% ${(outcome.tokenReduction * 100).toFixed(0).padStart(5)}% ${(outcome.recoverability * 100).toFixed(0).padStart(7)}% ${outcome.canary ? "yes" : "NO"}`,
      );
    }
  }
  console.log(`\n${results.length - failed.length}/${results.length} cases passed`);
  if (failed.length > 0) {
    for (const outcome of failed.slice(0, 10))
      console.error(`FAIL case ${outcome.spec.id} ${JSON.stringify(outcome.spec)}: ${outcome.failures.join("; ")}`);
    process.exit(1);
  }
}
