import { expectedOf, refusalsOf } from "#test/proof-cheats.ts";
import { PROOF_PROJECTS } from "#test/proof-projects.ts";
import { PROOF_TRIES } from "#test/proof-tries.ts";

/** TEST: every try in every one of the twelve projects, one process for each project. `bun run hostile:proofs`. */
const [name] = process.argv.slice(2);
if (name === undefined) {
  const runs = PROOF_PROJECTS.map(async (project) => {
    const child = Bun.spawn([process.execPath, import.meta.path, project.name], { stdout: "pipe", stderr: "inherit" });
    const text = await new Response(child.stdout).text();
    return { text: text.trimEnd(), code: await child.exited };
  });
  const outcomes = await Promise.all(runs);
  console.log(outcomes.map(({ text }) => text).join("\n"));
  process.exitCode = outcomes.every(({ code }) => code === 0) ? 0 : 1;
} else {
  const project = PROOF_PROJECTS.find((entry) => entry.name === name);
  if (!project) throw new Error(`there is no project ${name}`);
  let wrongCount = 0;
  for (const attempt of PROOF_TRIES) {
    const refusals = await refusalsOf(project, attempt);
    const expected = expectedOf(attempt);
    if (Bun.deepEquals([...refusals], [...expected])) continue;
    wrongCount += 1;
    console.log(
      `  WRONG ${name}: ${attempt.name}: ${refusals.join(", ") || "let through"}, not ${expected.join(", ") || "let through"}`,
    );
  }
  console.log(`${name}: ${PROOF_TRIES.length - wrongCount} of ${PROOF_TRIES.length} as they should be`);
  process.exitCode = wrongCount === 0 ? 0 : 1;
}
