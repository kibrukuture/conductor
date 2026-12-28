import { posix } from "node:path";
import type { ProjectApp } from "#src/capabilities/enforcement/application/project-apps.ts";
import type { CheckScope } from "#src/capabilities/enforcement/domain/verdict.ts";

/** Files that hold code or a page, by the language a person knows them as. Conductor has no rules for these. */
const OTHER_LANGUAGES: Readonly<Record<string, string>> = {
  py: "Python",
  swift: "Swift",
  kt: "Kotlin",
  kts: "Kotlin",
  java: "Java",
  go: "Go",
  rs: "Rust",
  rb: "Ruby",
  php: "PHP",
  c: "C",
  h: "C",
  cc: "C++",
  cpp: "C++",
  hpp: "C++",
  m: "Objective-C",
  mm: "Objective-C",
  cs: "C#",
  dart: "Dart",
  lua: "Lua",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ps1: "PowerShell",
  sql: "SQL",
  html: "HTML",
  css: "CSS",
  scss: "CSS",
  vue: "Vue",
  svelte: "Svelte",
  astro: "Astro",
};

/** What a verdict is about, and what it says nothing about. */
export function readScope(apps: readonly ProjectApp[], files: readonly string[]): CheckScope {
  const counts = new Map<string, number>();
  for (const file of files) {
    const language = OTHER_LANGUAGES[posix.extname(file).slice(1).toLowerCase()];
    if (language) counts.set(language, (counts.get(language) ?? 0) + 1);
  }
  return {
    apps: apps.map(({ folder, kind, sourceFiles }) => ({
      folder: folder || ".",
      kind,
      fileCount: sourceFiles.length,
    })),
    notChecked: [...counts]
      .toSorted(([a, countA], [b, countB]) => countB - countA || (a < b ? -1 : 1))
      .map(([language, fileCount]) => ({ language, fileCount })),
  };
}
