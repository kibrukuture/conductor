import type { Arguments } from "#src/app/arguments.ts";
import { mainBranchOf } from "#src/app/main-branch.ts";
import type { Output } from "#src/app/output.ts";
import { projectRoot } from "#src/app/project-root.ts";
import { openAnswerMemory, openingKey, type Standing, whereItStands } from "#src/capabilities/proofs/index.ts";

const KIND_WIDTH = 11;
const WHICH_PAGE = "In brackets is the page of a wish. Read the one you are asked to build, whole, and no other.";
const HOW_TO_AGREE =
  'No job is agreed on. When you agree on one that takes a while: `conduct job "<what, what comes next, what must not happen>"`, and `conduct job done` at its end.';

export function standingText({ lines, proofCount, holdingCount, looseNoteCount, isSealShut }: Standing): string {
  const shown = lines.map(({ kind, text }) => `${kind.toUpperCase().padEnd(KIND_WIDTH)}${text}`);
  const head =
    proofCount === 0
      ? "Conductor: nothing here can be proven yet, because the project has no proofs (`conduct rules`, CTS-PROOF)."
      : `Conductor asked the code just now: ${holdingCount} of ${proofCount} proofs hold.`;
  const notes =
    looseNoteCount > 0
      ? [`${looseNoteCount} old notes lie around. What they say is done or open is not known to be true: ask the code.`]
      : [];
  const seal = isSealShut ? ["The sealed cases were not asked: the key that opens them is not on this computer."] : [];
  const isNothingLeft = shown.length === 0 && proofCount > 0;
  return [
    head,
    ...shown,
    ...(isNothingLeft ? ["Nothing is broken, unsaved or wished for."] : []),
    ...seal,
    ...(lines.some(({ kind, text }) => kind === "wished" && text.includes("wishes/")) ? [WHICH_PAGE] : []),
    ...notes,
    ...(lines.some(({ kind }) => kind === "agreed") ? [] : [HOW_TO_AGREE]),
  ].join("\n");
}

export async function standingOf(root: string): Promise<Standing> {
  const memory = openAnswerMemory();
  try {
    return await whereItStands({ root, main: mainBranchOf(root), sealKey: openingKey(root), memory });
  } finally {
    memory.close();
  }
}

/** `conduct next`: where the project stands, for whoever takes over. */
export async function runNextCommand({ places, options }: Arguments, output: Output): Promise<number> {
  const standing = await standingOf(projectRoot(places[0] ?? "."));
  output.line(options.json ? JSON.stringify(standing, null, 2) : standingText(standing));
  return 0;
}
