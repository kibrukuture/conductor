import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadSkills, parseSkill, renderSkills, type Skill, scoreSkill, selectSkills } from "#src/agent/skills.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

const skillText = (name: string, description: string, body: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

function writeSkill(root: string, name: string, description: string, body: string): void {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, "SKILL.md"), skillText(name, description, body));
}

describe("skills", () => {
  test("the repository's own skills all load", () => {
    const loaded = loadSkills(join(process.cwd(), "skills"));
    const names = loaded.map((s) => s.name);
    for (const name of [
      "typescript-strict",
      "sqlite-migrations",
      "repo-structure",
      "conductor-plan",
      "campaign-operations",
      "compaction",
      "visual-proof",
      "research-first",
    ]) {
      expect(names).toContain(name);
    }
    expect(loaded.length).toBe(8);
  });

  test("AGENTS.md stays short enough to be read every turn", () => {
    const lines = readFileSync(join(process.cwd(), "AGENTS.md"), "utf8").split("\n").length;
    expect(lines).toBeLessThan(50);
  });

  test("parses frontmatter and body", () => {
    const skill = mustExist(
      parseSkill(skillText("a", "does a", "body line")),
      "parseSkill(skillText( a ,  does a ,  body line ))",
    );
    expect(skill.name).toBe("a");
    expect(skill.description).toBe("does a");
    expect(skill.body).toBe("body line");
  });

  test("rejects a file without name or description", () => {
    expect(parseSkill("no frontmatter")).toBeNull();
    expect(parseSkill("---\nname: x\n---\nbody")).toBeNull();
  });

  test("loads every skill directory and ignores files", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-skills-"));
    writeSkill(dir, "one", "first", "body one");
    writeSkill(dir, "two", "second", "body two");
    writeFileSync(join(dir, "not-a-skill.md"), "x");
    const loaded = loadSkills(dir);
    expect(loaded.map((s) => s.name)).toEqual(["one", "two"]);
    expect(loadSkills(join(dir, "missing"))).toEqual([]);
  });

  const skill = (name: string, description: string, body: string): Skill => ({ name, description, body, path: "" });

  test("scores by shared words and strongly by an explicit name", () => {
    const migration = skill("sqlite-migrations", "Changing the database schema", "x");
    expect(scoreSkill(migration, "add a database table")).toBeGreaterThan(0);
    expect(scoreSkill(migration, "sqlite-migrations please")).toBeGreaterThan(scoreSkill(migration, "database"));
    expect(scoreSkill(migration, "unrelated words")).toBe(0);
  });

  test("selects the strongest matches under a count limit", () => {
    const skills = [
      skill("typescript-strict", "Writing TypeScript types", "a"),
      skill("sqlite-migrations", "Changing the database schema", "b"),
      skill("repo-structure", "Organizing files and folders", "c"),
    ];
    const selected = selectSkills(skills, { text: "database migration", limit: 1 });
    expect(selected.map((s) => s.name)).toEqual(["sqlite-migrations"]);
  });

  test("skips a skill that does not fit the token budget", () => {
    const big = skill("big", "database", "x".repeat(10_000));
    const small = skill("small", "database", "tiny");
    const selected = selectSkills([big, small], { text: "database", maxTokens: 50 });
    expect(selected.map((s) => s.name)).toEqual(["small"]);
  });

  test("renders nothing for no skills and a headed block otherwise", () => {
    expect(renderSkills([])).toBe("");
    expect(renderSkills([skill("a", "d", "body")])).toBe("### Skill: a\nbody");
  });

  test("a dispatched step carries the matching skill into its prompt", async () => {
    const db = openDatabase(":memory:");
    const clock = new FixedClock(1_700_000_000_000);
    const root = mkdtempSync(join(tmpdir(), "conductor-skill-wire-"));
    writeSkill(
      join(root, "skills"),
      "sqlite-migrations",
      "Changing the database schema",
      "NEVER EDIT AN APPLIED MIGRATION",
    );
    const prompts: string[] = [];
    const runtime = new FakeRuntime({ now: () => clock.now(), onPrompt: (_s, prompt) => prompts.push(prompt) });
    runtime.addSession("rt-1", "ws");
    const conductor = new Conductor({
      db,
      clock,
      runtime,
      ownerId: "daemon-a",
      workspaceRoot: root,
      config: {
        ...(await import("#src/shared/config.ts")).DEFAULT_CONFIG,
        skills: { dir: "skills", limit: 2, maxTokens: 800 },
      },
    });
    const workspace = mustExist(
      conductor.registerWorkspace({ name: "s", rootPath: root }),
      "conductor.registerWorkspace({ name:  s , rootPath:",
    );
    const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
    conductor.attachSession(session.id, "tester");
    const plan = conductor.createPlan({
      sessionId: session.id,
      title: "p",
      goal: "Change the database schema safely",
      steps: [
        { key: "s1", title: "add a migration", description: "database migration for a new table", acceptance: [] },
      ],
    });
    const submitted = conductor.submitPlan(plan.id);
    await conductor.decide(mustExist(submitted.approval, "submitted.approval").id, "approved", "tester");
    await conductor.tick();
    expect(prompts[0]).toContain("Skills (apply these):");
    expect(prompts[0]).toContain("NEVER EDIT AN APPLIED MIGRATION");
  });
});
