import type { ProjectFiles } from "#src/capabilities/proofs/application/project-files.ts";

const WISH_FILE = /(?:^|\/)WISHES\.md$/;
/** `## 2. The camera and packs` */
const BUNDLE = /^## (\d+\. .+?)\s*$/;
const WISH_PAGE = /^(.*\/)?wishes\/[\w-]+\.md$/;

export interface Wish {
  readonly file: string;
  readonly text: string;
  /** The numbered heading it stands under. */
  readonly bundle: string | null;
  /** The proof that it was built, once there is one. */
  readonly proofName: string | null;
}

/**
 * One line for each wish, `- Read blood tests`, or `- Read blood tests [blood-tests]` with its proof. What stands
 * under a heading with a number, `## 2. The camera`, is a bundle: it is built in one go, from the top down.
 */
export function readWishes(project: ProjectFiles): Wish[] {
  return [...project.paths]
    .filter((path) => WISH_FILE.test(path))
    .toSorted()
    .flatMap((file) => {
      let bundle: string | null = null;
      return (project.text(file) ?? "").split("\n").flatMap((line): Wish[] => {
        if (/^##? /.test(line)) bundle = BUNDLE.exec(line)?.[1] ?? null;
        if (!line.startsWith("- ")) return [];
        const [, text = "", proofName] = /^- (.*?)(?: \[([\w-]+)\])?\s*$/.exec(line) ?? [];
        return [{ file, text, bundle, proofName: proofName ?? null }];
      });
    });
}

/** The words of a wish without its marks: no bold, and of a link only what is read. */
export function plainWords(text: string): string {
  return text.replaceAll("**", "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
}

/**
 * Each wish may have one page, `wishes/<name>.md` beside its list, with everything that was thought about it.
 * Its first line is a heading with the beginning of that wish, so the page is found from the list and from
 * nowhere else. A page that belongs to no wish is a note like any other.
 */
export function readWishPages(project: ProjectFiles): ReadonlyMap<string, Wish> {
  const pages = new Map<string, Wish>();
  const candidates = [...project.paths].filter((path) => WISH_PAGE.test(path)).toSorted();
  if (candidates.length === 0) return pages;
  const wishes = readWishes(project);
  const taken = new Set<Wish>();
  for (const path of candidates) {
    const list = `${WISH_PAGE.exec(path)?.[1] ?? ""}WISHES.md`;
    const title = /^# (.+?)\s*$/m.exec((project.text(path) ?? "").split("\n", 1)[0] ?? "")?.[1];
    if (title === undefined) continue;
    const wish = wishes.find(({ file, text }) => file === list && plainWords(text).startsWith(title));
    if (!wish || taken.has(wish)) continue;
    taken.add(wish);
    pages.set(path, wish);
  }
  return pages;
}
