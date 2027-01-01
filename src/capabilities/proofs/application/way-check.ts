import { askCode } from "#src/capabilities/proofs/application/ask-code.ts";
import { copySome } from "#src/capabilities/proofs/application/code-copy.ts";
import { reachOfCode } from "#src/capabilities/proofs/application/code-reach.ts";
import type { JudgedProof } from "#src/capabilities/proofs/application/judge-proof.ts";
import type { ProjectFiles } from "#src/capabilities/proofs/application/project-files.ts";
import { askedFileOf, isSame, type Proof, WAYS_FOLDER } from "#src/capabilities/proofs/domain/proof.ts";

const TEST_FOLDER = /(?:^|\/)(?:tests?|__tests__)\//;

/** The same names, and nothing behind them. */
function mutedText(text: string): string {
  const { exports: names } = new Bun.Transpiler({ loader: "tsx" }).scan(text);
  return names
    .map((name) => (name === "default" ? "export default () => undefined;" : `export const ${name} = () => undefined;`))
    .join("\n");
}

export function isWay(proof: Proof): boolean {
  return askedFileOf(proof).file.startsWith(WAYS_FOLDER);
}

/**
 * Some code can't be asked with plain data, so a small file prepares the question. That file could
 * simply know the answer. So the code behind it is muted: if right answers still come, and not always
 * the same one, they never came from the code.
 */
export async function knowsWithoutCode(project: ProjectFiles, proof: Proof, judged: JudgedProof): Promise<boolean> {
  const { file } = askedFileOf(proof);
  const reach = reachOfCode(project, file);
  const muted = new Map<string, string>();
  for (const path of reach.paths) {
    if (!/\.tsx?$/.test(path) || path.startsWith(WAYS_FOLDER) || TEST_FOLDER.test(path)) continue;
    muted.set(path, mutedText(project.text(path) ?? ""));
  }
  if (muted.size === 0) return true;
  const copy = copySome(project, reach.paths, muted);
  try {
    const answers = await askCode(
      copy,
      project,
      proof,
      proof.cases.map(({ gives }) => gives),
    );
    if ("lost" in answers) return false;
    const [first] = answers.all;
    const isAlwaysSame = answers.all.every((answer) => isSame(answer, first));
    return !isAlwaysSame && proof.cases.some(({ wants }, at) => judged.held[at] && isSame(answers.all[at], wants));
  } finally {
    copy.close();
  }
}
