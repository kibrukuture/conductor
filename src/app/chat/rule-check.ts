import { z } from "zod";
import type { ChangeSet } from "#src/app/chat/change-set.ts";
import { CONDUCTOR_ARGV } from "#src/app/chat/conductor-argv.ts";

const ruleFindingSchema = z.object({
  ruleId: z.string(),
  file: z.string(),
  line: z.number(),
  message: z.string(),
  fixRecipe: z.string(),
});
export type RuleFinding = z.infer<typeof ruleFindingSchema>;
const verdictSchema = z.object({ state: z.string(), diagnostics: z.array(ruleFindingSchema) });

export type RuleReport =
  | { readonly state: "checking" }
  | { readonly state: "checked"; readonly findings: readonly RuleFinding[] }
  | { readonly state: "failed"; readonly reason: string };

/** The same check that decides about every step, in its own process so the screen never waits for it. */
export async function checkRules(root: string, { ref }: Pick<ChangeSet, "ref">): Promise<RuleReport> {
  const run = Bun.spawn([...CONDUCTOR_ARGV, "check", root, "--ref", ref, "--json"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 120_000,
  });
  try {
    const { diagnostics } = verdictSchema.parse(JSON.parse(await new Response(run.stdout).text()));
    return { state: "checked", findings: diagnostics };
  } catch {
    return { state: "failed", reason: "the rule check did not finish" };
  }
}
