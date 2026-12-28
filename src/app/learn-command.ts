import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Arguments } from "#src/app/arguments.ts";
import type { Output } from "#src/app/output.ts";
import { projectRoot } from "#src/app/project-root.ts";
import {
  findOwnRule,
  OWN_RULES_FILE,
  type OwnRule,
  ownRuleProblems,
  readOwnRules,
  readWorkFiles,
  withCompiler,
} from "#src/capabilities/enforcement/index.ts";
import { ConductorError } from "#src/shared/core.ts";

const EXAMPLE =
  'conduct learn --id OWN-NO-LOCAL-TIME --pattern "new Date()" --bad "const now = new Date();" --good "const now = clock.now();" --message "the time of this machine is not the time of the person" --fix "Ask the clock that was handed in."';

/**
 * `conduct learn`: a bug becomes a rule. The rule is tried on its own examples
 * and on the project first, and is only written down with `--yes`.
 */
export function runLearnCommand({ places, options }: Arguments, output: Output): number {
  const root = projectRoot(places[0] ?? ".");
  const { id, message, fix, pattern: patterns, bad, good, files } = options;
  if (!id || !message || !fix || !patterns || !bad || !good) {
    throw new ConductorError(
      "invalid_input",
      `a rule needs an id, a pattern, a bad and a good example, a message and a fix, such as:\n${EXAMPLE}`,
    );
  }
  const rule: OwnRule = { id, message, fix, patterns, ...(files === undefined ? {} : { files }), bad, good };
  const { known, breaches } = withCompiler(root, (compiler) => {
    const problems = ownRuleProblems(compiler, rule);
    if (problems.length > 0) {
      throw new ConductorError("invalid_input", `this rule does not hold what it promises:\n${problems.join("\n")}`);
    }
    const files = readWorkFiles(root)?.sourceFiles ?? [];
    const sources = new Map(
      files.map((file) => [file, compiler.parse(file, readFileSync(join(root, file), "utf8"))] as const),
    );
    return { known: readOwnRules(root, compiler), breaches: findOwnRule(compiler, rule, sources) };
  });
  if (known.rules.some((entry) => entry.id === id))
    throw new ConductorError("conflict", `there is a rule ${id} already`);
  output.line(`${id} catches its bad examples and leaves its good ones alone.`);
  output.line(
    breaches.length === 0
      ? "Nothing in this project breaks it today."
      : `It would catch ${breaches.length} places here today:`,
  );
  for (const breach of breaches.slice(0, 20)) output.line(`  ${breach.file}:${breach.line}`);
  if (!options.yes) {
    output.line(`Nothing is written yet. The same command with --yes adds it to ${OWN_RULES_FILE}.`);
    return 0;
  }
  const path = join(root, OWN_RULES_FILE);
  if (existsSync(path) && known.problems.length > 0) throw new ConductorError("conflict", known.problems.join("\n"));
  writeFileSync(path, `${JSON.stringify({ rules: [...known.rules, rule] }, null, 2)}\n`);
  output.line(`Added to ${OWN_RULES_FILE}. From now on every check knows it.`);
  return 0;
}
