import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { loadConfig, persistBudgetLimits, readOwnerSettings } from "#src/shared/config.ts";
import { asRecord } from "#src/shared/core.ts";
import { FIXED_BEHAVIOUR } from "#src/shared/fixed-behaviour.ts";
import { ownerSettingsSchema } from "#src/shared/owner-settings.ts";

/** Every name in a JSON schema that an owner can write, as `models.roles.plan`. */
function settingNames(schema: unknown, place: string): string[] {
  const properties = asRecord(asRecord(schema)?.["properties"]);
  if (!properties) return [place];
  return Object.entries(properties).flatMap(([name, entry]) => settingNames(entry, place ? `${place}.${name}` : name));
}

/**
 * All an owner can set. A new line here is a new choice for the owner: it must
 * be something Conductor cannot know, and never something that makes a check
 * weaker.
 */
const ALL_SETTINGS = [
  "workspaceRoot",
  "databasePath",
  "databases",
  "runtime.id",
  "runtime.opencode.bin",
  "runtime.opencode.model",
  "runtime.opencode.provider.id",
  "runtime.opencode.provider.package",
  "runtime.opencode.provider.baseUrl",
  "runtime.opencode.provider.contextLimit",
  "runtime.opencode.provider.outputLimit",
  "runtime.opencode.provider.images",
  "runtime.opencode.otherProviders",
  "models.roles.plan",
  "models.roles.execute",
  "models.roles.review",
  "models.prices",
  "budgets.workspace.maxTokens",
  "budgets.workspace.maxMinutes",
  "budgets.workspace.maxAttempts",
  "budgets.workspace.maxConcurrent",
  "budgets.plan.maxTokens",
  "budgets.plan.maxMinutes",
  "budgets.plan.maxAttempts",
  "budgets.plan.maxConcurrent",
  "budgets.day.maxTokens",
  "budgets.day.maxMinutes",
  "budgets.day.maxAttempts",
  "budgets.day.maxConcurrent",
  "notifications.sound",
  "notifications.channels",
  "notifications.httpUrl",
  "notifications.httpToken",
  "notifications.slackToken",
  "notifications.slackChannel",
  "integrations",
  "http.port",
  "http.token",
  "logging.level",
  "logging.file",
  "metrics.enabled",
  "metrics.endpoint",
  "metrics.apiKey",
];

describe("what an owner can set", () => {
  test("is exactly this list", () => {
    expect(settingNames(z.toJSONSchema(ownerSettingsSchema, { io: "input" }), "")).toEqual(ALL_SETTINGS);
  });

  test("never includes anything that makes Conductor less strict: each try is refused by name", () => {
    const tries: [unknown, string][] = [
      [{ policy: { isolateWorktrees: false } }, "there is no setting policy"],
      [{ git: { secretScan: false } }, "there is no setting git"],
      [{ acceptance: { defaultTimeoutMs: 1 } }, "there is no setting acceptance"],
      [{ daemon: { maxRunMs: 0 } }, "there is no setting daemon"],
      [{ checks: "off" }, "there is no setting checks"],
      [{ models: { roles: {}, strict: false } }, "there is no setting models.strict"],
      [{ http: { prot: 80 } }, "there is no setting http.prot"],
      [{ http: { port: "80" } }, "http.port"],
      [{ budgets: { day: { maxTokens: "all" } } }, "budgets.day.maxTokens"],
    ];
    for (const [settings, reason] of tries) expect(() => readOwnerSettings(settings)).toThrow(reason);
  });

  test("a settings file that tries it stops Conductor, and the environment cannot do it either", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-settings-"));
    const path = join(dir, "settings.json");
    try {
      writeFileSync(path, '{"policy":{"requireVisualEvidence":false}}');
      expect(() => loadConfig(path, {})).toThrow("there is no setting policy");
      writeFileSync(path, "{}");
      const config = loadConfig(path, {
        CONDUCTOR_POLICY: "off",
        CONDUCTOR_PROMPT_BUDGET: "1",
        CONDUCTOR_HTTP_PORT: "7",
      });
      expect(config).toMatchObject({ ...FIXED_BEHAVIOUR, http: { port: 7 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("one changed limit keeps the others", () => {
    const dir = mkdtempSync(join(tmpdir(), "conductor-settings-"));
    const path = join(dir, "settings.json");
    try {
      writeFileSync(path, "{}");
      persistBudgetLimits(path, "day", { maxAttempts: 33 });
      expect(loadConfig(path, {}).budgets.day).toEqual({
        maxTokens: 4_000_000,
        maxMinutes: 720,
        maxAttempts: 33,
        maxConcurrent: 2,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
