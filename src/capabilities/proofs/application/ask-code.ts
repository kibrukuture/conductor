import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CodeCopy } from "#src/capabilities/proofs/application/code-copy.ts";
import type { ProjectFiles } from "#src/capabilities/proofs/application/project-files.ts";
import { askedFileOf, type Proof } from "#src/capabilities/proofs/domain/proof.ts";
import { openProjectCommand } from "#src/shared/closed-box/project-command.ts";
import { asRecord, parseJson } from "#src/shared/core.ts";

const ANSWER_TIMEOUT_MS = 15_000;
/** A question that is asked and not answered: what the code did instead. */
interface NoAnswer {
  readonly lost: string;
}
type Answers = { readonly all: readonly unknown[] } | NoAnswer;

/**
 * Runs in the closed box, in the place of the program's own first file. What it needs it
 * takes before the code is loaded, so code that bends `JSON` or `process` bends
 * nothing here; and only a line with a word the code never hears counts as an answer.
 */
const ASKING_PROGRAM = `const { stringify, parse } = JSON;
const clone = structuredClone;
const write = process.stdout.write.bind(process.stdout);
const exit = process.exit.bind(process);
const { file, name, questions, word } = parse(await Bun.stdin.text());
const say = (what) => write("\\n" + word + stringify(what) + "\\n", () => exit(0));
try {
  const ask = (await import(process.cwd() + "/" + file))[name];
  if (typeof ask !== "function") say({ lost: "there is no function " + name + " in " + file });
  else {
    const all = [];
    for (const gives of questions) {
      try {
        const is = await ask(...clone(gives));
        all.push(is === undefined ? {} : { is });
      } catch {
        all.push({ is: { throws: true } });
      }
    }
    say({ all });
  }
} catch (error) {
  say({ lost: "it can't be loaded: " + String(error).split("\\n")[0].slice(0, 200) });
}
`;

const answerSchema = z.union([
  z.object({ all: z.array(z.object({ is: z.unknown() }).partial()) }),
  z.object({ lost: z.string() }),
]);

/** Where the program itself begins, by its package.json. The code is asked from there, as if it ran for real. */
function firstFileOf(project: ProjectFiles): string {
  const scripts = asRecord(asRecord(parseJson(project.text("package.json") ?? ""))?.["scripts"]);
  const commands = [scripts?.["start"], scripts?.["dev"]].filter((command) => typeof command === "string");
  const words = commands.flatMap((command) => command.split(/\s+/));
  return words.map((word) => word.replace(/^\.\//, "")).find((word) => project.paths.has(word)) ?? "src/main.ts";
}

export async function askCode(
  copy: CodeCopy,
  project: ProjectFiles,
  proof: Proof,
  questions: readonly (readonly unknown[])[],
): Promise<Answers> {
  const { file, name } = askedFileOf(proof);
  const firstFile = firstFileOf(project);
  const program = firstFile === file ? "src/conductor-asks.ts" : firstFile;
  mkdirSync(dirname(join(copy.folder, program)), { recursive: true });
  writeFileSync(join(copy.folder, program), ASKING_PROGRAM);
  const word = crypto.randomUUID();
  const command = openProjectCommand({
    // Without the flag Bun would fetch a package that is missing, whatever version that is.
    args: [process.execPath, "--no-install", program],
    rootPath: copy.folder,
    packagesOf: project.root,
    readPaths: copy.packageFolders,
  });
  try {
    const child = Bun.spawn(command.args, {
      cwd: copy.folder,
      env: command.env,
      stdin: new TextEncoder().encode(JSON.stringify({ file, name, questions, word })),
      stdout: "pipe",
      stderr: "ignore",
      timeout: ANSWER_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const output = await new Response(child.stdout).text();
    await child.exited;
    const lines = output.split("\n").filter((line) => line.startsWith(word));
    const [line] = lines;
    if (line === undefined || lines.length > 1) {
      return { lost: child.signalCode === "SIGKILL" ? "it never came back" : "the program ended while it was asked" };
    }
    const said = answerSchema.parse(parseJson(line.slice(word.length)));
    return "lost" in said ? said : { all: said.all.map(({ is }) => is) };
  } finally {
    command.close();
  }
}
