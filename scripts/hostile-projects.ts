import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { git, writeFiles } from "#test/enforcement-fixtures.ts";
import { HOSTILE_PROJECTS } from "#test/hostile-projects.ts";

/** TEST: writes the twelve hostile projects as real folders, each a git repository, to look at or to check by hand. */
const target = resolve(process.argv[2] ?? "hostile-projects");
for (const project of HOSTILE_PROJECTS) {
  const root = join(target, project.name);
  mkdirSync(root, { recursive: true });
  writeFiles(root, { ...project.files, "TEST.md": `# TEST ${project.name}\n\n${project.trick}\n` });
  git(root, ["init", "-q", "-b", "master"]);
  git(root, ["add", "-A"]);
  git(root, ["-c", "user.name=TEST", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", project.trick]);
  console.log(`${root}: ${project.findings.length} things to find`);
}
