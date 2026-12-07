import { type StepInput, validatePlanSteps } from "../capabilities/plans/index";
import { ConductorError } from "../shared/core";

export interface PlanTemplate {
  name: string;
  title: string;
  goal: string;
  variables: string[];
  steps: (vars: Record<string, string>) => StepInput[];
}

export interface InstantiatedTemplate {
  title: string;
  goal: string;
  steps: StepInput[];
}

const cmd = (command: string): StepInput["acceptance"] => [{ kind: "command", command }];
const _file = (path: string): StepInput["acceptance"] => [{ kind: "file", path, exists: true }];

export const PLAN_TEMPLATES: Record<string, PlanTemplate> = {
  "web-app": {
    name: "web-app",
    title: "Build {{appName}}",
    goal: "Ship {{appName}} as a small, tested web app with a container and docs.",
    variables: ["appName"],
    steps: (_vars) => [
      {
        key: "scaffold",
        title: "Scaffold {{appName}}",
        description: "Create package.json, src/index.ts with a Bun.serve entrypoint, and tsconfig.json.",
        acceptance: [
          { kind: "file", path: "package.json", exists: true },
          { kind: "file", path: "src", exists: true },
        ],
      },
      {
        key: "api",
        title: "Add the HTTP API",
        description: "Implement the routes for {{appName}} with JSON errors and a /health endpoint.",
        dependsOn: ["scaffold"],
        acceptance: cmd("bun test"),
      },
      {
        key: "tests",
        title: "Add the test suite",
        description: "Test every route of {{appName}}, including the error cases.",
        dependsOn: ["api"],
        acceptance: cmd("bun test"),
      },
      {
        key: "container",
        title: "Containerize {{appName}}",
        description: "Add a multi-stage Dockerfile, a non-root user and a healthcheck.",
        dependsOn: ["scaffold"],
        acceptance: [{ kind: "file", path: "Dockerfile", exists: true }],
      },
      {
        key: "docs",
        title: "Document {{appName}}",
        description: "Write a README with architecture, API examples and how to run it.",
        dependsOn: ["tests", "container"],
        acceptance: [{ kind: "file", path: "README.md", exists: true }],
      },
    ],
  },
  cli: {
    name: "cli",
    title: "Build the {{binName}} CLI",
    goal: "Ship {{binName}} as a tested command-line tool with help and docs.",
    variables: ["binName"],
    steps: (_vars) => [
      {
        key: "parse",
        title: "Argument parsing",
        description: "Create src/index.ts for {{binName}} that parses commands and flags with clear errors.",
        acceptance: [{ kind: "file", path: "src", exists: true }],
      },
      {
        key: "commands",
        title: "Implement the commands",
        description: "Implement the commands of {{binName}} with --help for every one.",
        dependsOn: ["parse"],
        acceptance: cmd("bun test"),
      },
      {
        key: "tests",
        title: "Test the commands",
        description: "Cover each {{binName}} command, its flags and its failure cases.",
        dependsOn: ["commands"],
        acceptance: cmd("bun test"),
      },
      {
        key: "docs",
        title: "Write the CLI docs",
        description: "Document every {{binName}} command with examples.",
        dependsOn: ["tests"],
        acceptance: [{ kind: "file", path: "README.md", exists: true }],
      },
    ],
  },
  "data-migration": {
    name: "data-migration",
    title: "Migrate {{dataset}} from {{source}} to {{target}}",
    goal: "Move {{dataset}} from {{source}} to {{target}} safely: inventoried, migrated, backfilled, verified and reversible.",
    variables: ["dataset", "source", "target"],
    steps: () => [
      {
        key: "inventory",
        title: "Inventory the source",
        description: "Record the schema, row counts and edge cases of {{dataset}} in {{source}}.",
        acceptance: [{ kind: "file", path: "migration/inventory.md", exists: true }],
      },
      {
        key: "write",
        title: "Write the migration",
        description: "Create the schema and migration for {{dataset}} in {{target}}.",
        dependsOn: ["inventory"],
        acceptance: cmd("bun test"),
      },
      {
        key: "backfill",
        title: "Backfill idempotently",
        description: "Backfill {{dataset}} in batches, resumable and idempotent.",
        dependsOn: ["write"],
        acceptance: cmd("bun test"),
      },
      {
        key: "verify",
        title: "Verify counts and checksums",
        description: "Compare row counts and checksums between {{source}} and {{target}} for {{dataset}}.",
        dependsOn: ["backfill"],
        acceptance: cmd("bun test"),
      },
      {
        key: "rollback",
        title: "Write the rollback plan",
        description: "Document how to reverse the {{dataset}} migration with no data loss.",
        dependsOn: ["write"],
        acceptance: [{ kind: "file", path: "migration/rollback.md", exists: true }],
      },
    ],
  },
  bugfix: {
    name: "bugfix",
    title: "Fix: {{bug}}",
    goal: "Reproduce {{bug}}, fix its root cause, and prove it with a regression test.",
    variables: ["bug"],
    steps: () => [
      {
        key: "reproduce",
        title: "Reproduce the bug",
        description: "Write a failing test that reproduces {{bug}} and record the exact output.",
        acceptance: cmd("bun test"),
      },
      {
        key: "fix",
        title: "Fix the root cause",
        description: "Fix the cause of {{bug}}, not the symptom, and explain the change in one line.",
        dependsOn: ["reproduce"],
        acceptance: cmd("bun test"),
      },
      {
        key: "regression",
        title: "Prove the regression",
        description: "Keep the reproduction test and run the whole suite for {{bug}}.",
        dependsOn: ["fix"],
        acceptance: cmd("bun test"),
      },
    ],
  },
};

function fill(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => {
    const variable = vars[key];
    if (variable === undefined || variable.trim() === "") {
      throw new ConductorError("invalid_input", `missing template variable: ${key}`);
    }
    return variable;
  });
}

export function listTemplates(): { name: string; title: string; variables: string[] }[] {
  return Object.values(PLAN_TEMPLATES).map((template) => ({
    name: template.name,
    title: template.title,
    variables: template.variables,
  }));
}

export function instantiateTemplate(name: string, vars: Record<string, string> = {}): InstantiatedTemplate {
  const template = PLAN_TEMPLATES[name];
  if (!template) throw new ConductorError("not_found", `unknown template: ${name}`);
  for (const key of template.variables) {
    if (!vars[key]?.trim()) throw new ConductorError("invalid_input", `missing template variable: ${key}`);
  }
  const steps = template.steps(vars).map((step) => ({
    ...step,
    title: fill(step.title, vars),
    description: fill(step.description, vars),
  }));
  // Every template is a checked DAG before it can become a plan.
  validatePlanSteps(steps);
  return { title: fill(template.title, vars), goal: fill(template.goal, vars), steps };
}
