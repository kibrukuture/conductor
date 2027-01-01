import type { ProjectFiles } from "#src/capabilities/proofs/application/project-files.ts";

const WISH_FILE = /(?:^|\/)WISHES\.md$/;

export interface Wish {
  readonly file: string;
  readonly text: string;
  /** The proof that it was built, once there is one. */
  readonly proofName: string | null;
}

/** One line for each wish, `- Read blood tests`, or `- Read blood tests [blood-tests]` with its proof. */
export function readWishes(project: ProjectFiles): Wish[] {
  return [...project.paths]
    .filter((path) => WISH_FILE.test(path))
    .toSorted()
    .flatMap((file) => {
      const lines = (project.text(file) ?? "").split("\n").filter((line) => line.startsWith("- "));
      return lines.map((line) => {
        const [, text = "", proofName] = /^- (.*?)(?: \[([\w-]+)\])?\s*$/.exec(line) ?? [];
        return { file, text, proofName: proofName ?? null };
      });
    });
}
