import { describe, expect, test } from "bun:test";
import { PROOF_RULES } from "#src/capabilities/proofs/index.ts";
import { expectedOf, refusalsOf } from "#test/proof-cheats.ts";
import { PROOF_PROJECTS } from "#test/proof-projects.ts";
import { PROOF_TRIES } from "#test/proof-tries.ts";

describe("each in one of the twelve projects; `bun run hostile:proofs` tries every one in all of them", () => {
  for (const [at, attempt] of PROOF_TRIES.entries()) {
    const project = PROOF_PROJECTS[at % PROOF_PROJECTS.length];
    const name = `${attempt.rule === null ? "let through" : "refused"}: ${attempt.name} (${project?.name})`;
    test.concurrent(name, async () => {
      if (!project) throw new Error("TEST: no project");
      expect(await refusalsOf(project, attempt)).toEqual([...expectedOf(attempt)]);
    });
  }

  test("there is a lie for every rule", () => {
    const tried = new Set(PROOF_TRIES.map(({ rule }) => rule));
    expect(Object.keys(PROOF_RULES).filter((name) => ![...tried].some((rule) => rule === name))).toEqual([]);
  });
});
