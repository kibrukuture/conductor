/**
 * Files whose change can alter what a proof means, so an earlier step is
 * re-checked against today's gate. This is deliberately short: it holds the
 * gate implementations, their thresholds and the schema, not derived evidence.
 * File size is computed from the file itself, so it has no proof or baseline.
 */
export const PROTECTED_GATE_FILES = [
  ".github/workflows/ci.yml",
  "conductor.json",
  "package.json",
  "scripts/ci-workflow.ts",
  "scripts/gate-checks.ts",
  "src/capabilities/enforcement/application/name-rules.ts",
  "src/capabilities/enforcement/application/project-scan.ts",
  "src/capabilities/enforcement/application/project-setup.ts",
  "src/capabilities/enforcement/application/run-check.ts",
  "src/capabilities/enforcement/application/syntax-scan.ts",
  "src/capabilities/enforcement/application/target-tree.ts",
  "src/capabilities/enforcement/application/test-run.ts",
  "src/capabilities/enforcement/application/trap-rules.ts",
  "src/capabilities/enforcement/application/type-check.ts",
  "src/capabilities/enforcement/application/typed-traps.ts",
  "src/capabilities/enforcement/domain/compiler-options.ts",
  "src/capabilities/enforcement/domain/project-rules.ts",
  "src/capabilities/enforcement/domain/rule-catalog.ts",
  "src/capabilities/enforcement/domain/verdict.ts",
  "src/shared/db.ts",
  "src/shared/truth-migrations.ts",
] as const;

const GATE_SET: ReadonlySet<string> = new Set(PROTECTED_GATE_FILES);

/**
 * What judges any project from outside the code: the checks its host runs, who
 * must agree, the hooks of git, and the note of which Conductor is used. They
 * are known by where they lie, because every project names its checks itself.
 */
const PROJECT_GATE_PATHS: readonly RegExp[] = [
  /^\.(?:github|gitea|forgejo)\/(?:workflows|actions)\//,
  /^\.gitlab-ci\.ya?ml$|^\.gitlab\/ci\//,
  /^\.(?:circleci|buildkite|woodpecker|drone|husky)\//,
  /^(?:\.woodpecker|\.drone|\.travis|azure-pipelines|bitbucket-pipelines|cloudbuild|lefthook|\.lefthook|\.pre-commit-config)\.ya?ml$/,
  /^Jenkinsfile$/,
  /^(?:\.github\/|\.gitlab\/|docs\/)?CODEOWNERS$/,
  /^conductor\.lock$/,
];

/** Protected in every project, whatever it is called there. */
export function isProjectGate(path: string): boolean {
  return PROJECT_GATE_PATHS.some((pattern) => pattern.test(path));
}

export function isGateFile(path: string): boolean {
  return GATE_SET.has(path) || isProjectGate(path);
}
