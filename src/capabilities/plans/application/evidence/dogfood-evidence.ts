import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StepInput } from "#src/capabilities/plans/domain/plan.ts";
import { isRecord, parseJson } from "#src/shared/core.ts";

/** The surfaces a user can reach. A change to one of these must be exercised. */
export const DOGFOOD_MARKERS = ["cli", "http", "mcp", "ui", "error"] as const;

export type DogfoodSurface = (typeof DOGFOOD_MARKERS)[number];

const SURFACE_PATTERNS: readonly (readonly [DogfoodSurface, RegExp])[] = [
  ["cli", /\bcli\b/i],
  ["http", /\bhttp\b|\broute\b|\bendpoint\b|\bserver\b/i],
  ["mcp", /\bmcp\b|tools\/call/i],
  ["ui", /\bui\b|\bdesktop\b|\bweb\b|\.(tsx|jsx|html|css)\b/i],
  ["error", /error path|failure path|\brejection\b|invalid input|bad input|unauthori[sz]ed/i],
];

export const DOGFOOD_DIR = ".conductor/dogfood";

/** The surfaces named by a step's own text, in a stable order. */
export function dogfoodSurfaces(step: { title: string; description: string; acceptance?: unknown }): DogfoodSurface[] {
  const text = `${step.title} ${step.description} ${JSON.stringify(step.acceptance ?? [])}`;
  const markers: DogfoodSurface[] = [];
  for (const [surface, pattern] of SURFACE_PATTERNS) {
    if (pattern.test(text)) markers.push(surface);
  }
  return markers;
}

export function dogfoodArtifactPath(key: string): string {
  const name = key.trim().replace(/[^a-zA-Z0-9._-]+/g, "-") || "step";
  return `${DOGFOOD_DIR}/${name}.json`;
}

interface ArtifactCriterion {
  kind: "artifact";
  path: string;
  mediaType?: string;
  minBytes?: number;
  mustChange?: boolean;
}

function isArtifact(candidate: unknown): candidate is ArtifactCriterion {
  return isRecord(candidate) && candidate["kind"] === "artifact";
}

function isDogfoodArtifact(criterion: ArtifactCriterion): boolean {
  return criterion.path.startsWith(`${DOGFOOD_DIR}/`);
}

/**
 * A triggered step carries the record as an artifact criterion, so the engine
 * fails the step when the file is absent instead of trusting a claim.
 */
export function ensureDogfoodEvidence(steps: readonly StepInput[], isEnabled: boolean): StepInput[] {
  if (!isEnabled) return steps.map((step) => ({ ...step }));
  return steps.map((step) => {
    if (dogfoodSurfaces(step).length === 0) return step;
    const artifacts = (step.acceptance ?? []).filter(isArtifact);
    if (artifacts.some(isDogfoodArtifact)) return step;
    return {
      ...step,
      acceptance: [
        ...(step.acceptance ?? []),
        { kind: "artifact", path: dogfoodArtifactPath(step.key), mediaType: "application/json", minBytes: 64 },
      ],
    };
  });
}

export interface DogfoodRecord {
  readonly step?: string;
  readonly surfaces: Partial<Record<DogfoodSurface, { call: string; observed: string }>>;
}

/** The instruction a dispatched step carries, naming every surface to exercise. */
export function dogfoodInstruction(stepKey: string, surfaces: readonly DogfoodSurface[], path: string): string {
  return [
    "## Dogfood",
    `This step touches: ${surfaces.join(", ")}. Exercise each one with the real process or wire, not the imported handler.`,
    `Write ${path}:`,
    `{"step":"${stepKey}","surfaces":{${surfaces.map((surface) => `"${surface}":{"call":"<exact command or request>","observed":"<what happened>"}`).join(",")}}}`,
    "A green unit test that calls the same function is not dogfood.",
  ].join("\n");
}

/**
 * Reads the record and returns the surfaces that were claimed but not
 * exercised. A missing or unreadable file is a failure with a clear reason.
 */
export function dogfoodGap(
  step: { key: string; title: string; description: string; acceptance_json: string },
  root: string,
): string | null {
  const acceptance = parseJson<unknown[]>(step.acceptance_json, []);
  const artifact = acceptance.filter(isArtifact).find(isDogfoodArtifact);
  if (!artifact) return null;
  const expected = dogfoodSurfaces({ title: step.title, description: step.description, acceptance });
  const path = join(root, artifact.path);
  if (!existsSync(path)) return `dogfood record is missing: ${artifact.path}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return `dogfood record is not JSON: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!isRecord(parsed)) return "dogfood record is not an object";
  const record = parsed["surfaces"];
  if (!isRecord(record)) return "dogfood record has no surfaces object";
  const missing = expected.filter((surface) => {
    const entry = record[surface];
    return (
      !isRecord(entry) ||
      typeof entry["call"] !== "string" ||
      !entry["call"].trim() ||
      typeof entry["observed"] !== "string" ||
      !entry["observed"].trim()
    );
  });
  return missing.length > 0 ? `dogfood record does not cover: ${missing.join(", ")}` : null;
}
