import { parseArgs } from "node:util";
import { ConductorError, messageOf } from "#src/shared/core.ts";

const OPTIONS = {
  help: { type: "boolean", short: "h" },
  json: { type: "boolean" },
  github: { type: "boolean" },
  quick: { type: "boolean" },
  work: { type: "boolean" },
  tests: { type: "boolean" },
  proofs: { type: "boolean" },
  yes: { type: "boolean" },
  ref: { type: "string" },
  base: { type: "string" },
  limit: { type: "string" },
  id: { type: "string" },
  message: { type: "string" },
  fix: { type: "string" },
  files: { type: "string" },
  pattern: { type: "string", multiple: true },
  bad: { type: "string", multiple: true },
  good: { type: "string", multiple: true },
} as const;

/** What was typed. A word nobody knows is refused, so a mistyped option never looks as if it worked. */
export function readArguments(argv: readonly string[]) {
  try {
    const { values, positionals } = parseArgs({
      args: [...argv],
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
    });
    const [command = "help", ...places] = positionals;
    return { command, places, options: values };
  } catch (error) {
    throw new ConductorError("invalid_input", messageOf(error));
  }
}

export type Arguments = ReturnType<typeof readArguments>;
