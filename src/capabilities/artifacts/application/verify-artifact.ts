import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { findResearchProblem, isResearchPath } from "#src/agent/research.ts";
import { selectLatestArtifactDigest } from "#src/capabilities/artifacts/application/artifact-store.ts";
import type { ArtifactCheck, ArtifactCheckResult } from "#src/capabilities/artifacts/domain/artifact.ts";
import { resolveInside } from "#src/shared/fs.ts";
import { GIT } from "#src/shared/git.ts";

/** Checks one artifact criterion: existence, minimum size, digest change. */
export async function verifyArtifact(
  criterion: ArtifactCheck,
  ctx: { workspaceRoot: string; db?: Database | undefined; resultCommit?: string | null | undefined },
): Promise<ArtifactCheckResult> {
  const path = resolveInside(ctx.workspaceRoot, criterion.path);
  if (!existsSync(path)) {
    return { kind: "artifact", hasPassed: false, detail: `${criterion.path} does not exist` };
  }
  if (ctx.resultCommit && existsSync(join(ctx.workspaceRoot, ".git"))) {
    const inCommit = Bun.spawnSync(
      [...GIT, "-C", ctx.workspaceRoot, "cat-file", "-e", `${ctx.resultCommit}:${criterion.path}`],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (inCommit.exitCode !== 0) {
      return {
        kind: "artifact",
        hasPassed: false,
        detail: `${criterion.path} is not in the result commit ${ctx.resultCommit.slice(0, 12)}`,
      };
    }
  }
  const content = await Bun.file(path).arrayBuffer();
  const minBytes = criterion.minBytes ?? 1;
  if (content.byteLength < minBytes) {
    return {
      kind: "artifact",
      hasPassed: false,
      detail: `${criterion.path} is ${content.byteLength} bytes, below the ${minBytes} byte minimum`,
    };
  }
  if (isResearchPath(criterion.path)) {
    const problem = findResearchProblem(new TextDecoder().decode(content));
    if (problem) return { kind: "artifact", hasPassed: false, detail: `${criterion.path} proves nothing: ${problem}` };
  }
  const digest = new Bun.CryptoHasher("sha256").update(content).digest("hex");
  if (criterion.mustChange && ctx.db) {
    const previous = selectLatestArtifactDigest(ctx.db, path, criterion.path);
    if (previous === digest) {
      return {
        kind: "artifact",
        hasPassed: false,
        detail: `${criterion.path} did not change since the last run (sha256 ${digest.slice(0, 12)})`,
      };
    }
  }
  if (criterion.baseline) {
    const baselinePath = resolveInside(ctx.workspaceRoot, criterion.baseline);
    if (!existsSync(baselinePath)) {
      return { kind: "artifact", hasPassed: false, detail: `baseline ${criterion.baseline} does not exist` };
    }
    const { compareToBaseline } = await import("#src/capabilities/visual/index.ts");
    const comparison = await compareToBaseline(path, baselinePath, { diffPath: `${path}.diff.png` });
    if (!comparison.hasPassed) {
      return {
        kind: "artifact",
        hasPassed: false,
        detail: `visual regression against ${criterion.baseline}: ${comparison.reason ?? "image differs"}`,
        output: comparison.diffPath,
      };
    }
  }
  return {
    kind: "artifact",
    hasPassed: true,
    detail: `${criterion.path} ${content.byteLength} bytes, sha256 ${digest.slice(0, 12)}`,
    output: digest,
  };
}
