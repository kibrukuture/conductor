import { readFileSync } from "node:fs";
import { manifestHash } from "#src/capabilities/plans/application/graph/graph-program.ts";
import { parseJson, row as rowOf, toJson, ulid } from "#src/shared/core.ts";
import { openDatabase, tx } from "#src/shared/db.ts";

/**
 * One-time adoption of the program that predates createProgram. The live plans
 * already exist with their own ids and no contract key, so they are matched by
 * the recorded created map and adopted by id. The 25 dependency edges, the
 * declared claims and the manifest hash are written in one transaction.
 */
const MANIFEST = ".conductor/24-plan-graph.json";
const CREATED = ".conductor/24-plan-graph-created.json";
const DATABASE = ".conductor/conductor.db";

interface ManifestPlan {
  readonly key: string;
  readonly title: string;
  readonly cohort: string;
  readonly priority: number;
  readonly isolation: string;
  readonly dependsOnPlans: readonly string[];
  readonly surfaces: readonly string[];
}

interface Manifest {
  readonly program: string;
  readonly goal: string;
  readonly plans: readonly ManifestPlan[];
}

interface CreatedPlan {
  readonly key: string;
  readonly id: string;
  readonly title: string;
}

const manifest = parseJson<Manifest>(readFileSync(MANIFEST, "utf8"), { program: "", goal: "", plans: [] });
const created = parseJson<CreatedPlan[]>(readFileSync(CREATED, "utf8"), []);

const db = openDatabase(DATABASE);
const now = Date.now();
const session = rowOf<{ id: string; workspace_id: string }>(
  db
    .query(
      `SELECT s.id, s.workspace_id FROM sessions s
       WHERE s.attached_at IS NOT NULL AND s.detached_at IS NULL
       ORDER BY s.attached_at DESC LIMIT 1`,
    )
    .get(),
);
if (!session) throw new Error("no attached session for the workspace");
const workspaceId = session.workspace_id;

tx(db, () => {
  const existing = rowOf<{ id: string }>(
    db.query("SELECT id FROM campaigns WHERE workspace_id = ? AND program = ?").get(workspaceId, manifest.program),
  );
  const campaignId = existing?.id ?? ulid(now);
  if (existing) {
    db.query("UPDATE campaigns SET goal = ?, mode = 'graph', updated_at = ? WHERE id = ?").run(
      manifest.goal,
      now,
      campaignId,
    );
  } else {
    db.query(
      `INSERT INTO campaigns
       (id, workspace_id, session_id, goal, status, max_plans, started_at, mode, program, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', 1000, ?, 'graph', ?, ?, ?)`,
    ).run(campaignId, workspaceId, session.id, manifest.goal, now, manifest.program, now, now);
  }

  const plansByKey = new Map(manifest.plans.map((plan) => [plan.key, plan]));
  const idsByKey = new Map<string, string>();
  for (const entry of created) {
    const plan = plansByKey.get(entry.key);
    if (!plan) continue;
    idsByKey.set(entry.key, entry.id);
    db.query(
      `UPDATE plans SET campaign_id = ?, contract_key = ?, cohort = ?, graph_priority = ?, isolation = ?,
         surfaces_json = ?, updated_at = ? WHERE id = ?`,
    ).run(campaignId, plan.key, plan.cohort, plan.priority, plan.isolation, toJson(plan.surfaces), now, entry.id);
  }

  const insertEdge = db.query(
    `INSERT INTO plan_edges (campaign_id, from_plan_id, to_plan_id, kind, created_at)
     VALUES (?, ?, ?, 'depends_on', ?)
     ON CONFLICT(from_plan_id, to_plan_id, kind) DO NOTHING`,
  );
  let edges = 0;
  for (const plan of manifest.plans) {
    const fromPlanId = idsByKey.get(plan.key);
    for (const dependency of plan.dependsOnPlans) {
      const toPlanId = idsByKey.get(dependency);
      if (fromPlanId && toPlanId) edges += insertEdge.run(campaignId, fromPlanId, toPlanId, now).changes;
    }
  }

  const insertClaim = db.query(
    `INSERT INTO plan_claims (id, plan_id, campaign_id, surface, kind, created_at, released_at)
     VALUES (?, ?, ?, ?, 'path', ?, ?)
     ON CONFLICT(plan_id, surface, kind) DO NOTHING`,
  );
  let claims = 0;
  for (const plan of manifest.plans) {
    const planId = idsByKey.get(plan.key);
    if (!planId) continue;
    for (const surface of plan.surfaces) {
      claims += insertClaim.run(ulid(now), planId, campaignId, surface, now, now).changes;
    }
  }

  const hash = manifestHash(manifest);
  const known = rowOf<{ id: string }>(db.query("SELECT id FROM program_manifests WHERE hash = ?").get(hash));
  if (!known) {
    db.query(
      `INSERT INTO program_manifests (id, program, version, hash, manifest_json, created_at, updated_at)
       VALUES (?, ?, 1, ?, ?, ?, ?)`,
    ).run(ulid(now), manifest.program, hash, toJson(manifest), now, now);
  }
  console.log(JSON.stringify({ campaignId, plans: idsByKey.size, edges, claims, hash }));
});
