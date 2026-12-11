import type { Database } from "bun:sqlite";
import type { JudgeContext } from "#src/agent/verify.ts";
import type { ConductorCheck } from "#src/capabilities/enforcement/index.ts";
import type { ModelCatalogSource } from "#src/capabilities/models/index.ts";
import type { Integration } from "#src/runtime/integrations.ts";
import type { Notifier } from "#src/runtime/notify.ts";
import type { OAuthSession } from "#src/runtime/oauth.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import type { Clock } from "#src/shared/core.ts";
import type { Logger } from "#src/shared/logging.ts";
import type { Metrics } from "#src/telemetry/metrics.ts";
import type { SoundPlayer } from "#src/telemetry/sound.ts";
import type { Tracer } from "#src/telemetry/tracing.ts";

export interface ConductorOptions {
  db: Database;
  clock?: Clock | undefined;
  config?: ConductorConfig | undefined;
  runtime?: RuntimeAdapter | undefined;
  /** Additional adapters a step can name, keyed by runtime id. */
  runtimes?: Record<string, RuntimeAdapter> | undefined;
  integrations?: Integration[] | undefined;
  ownerId?: string | undefined;
  workspaceRoot?: string | undefined;
  judge?: ((rubric: string, context: JudgeContext) => Promise<{ hasPassed: boolean; reason: string }>) | undefined;
  logger?: Logger | undefined;
  notifiers?: Notifier[] | undefined;
  metrics?: Metrics | undefined;
  sound?: SoundPlayer | undefined;
  tracer?: Tracer | undefined;
  /** Test seams for the automatic reauthorization. */
  reauthOAuth?: ((capture: (url: string) => void) => OAuthSession) | undefined;
  reauthMintCode?: (() => { code: string; expiresAt: string }) | undefined;
  /** The conductor.json this process owns, so model changes can be persisted. */
  configPath?: string | undefined;
  /** The live model catalog, used to validate changes before they are written. */
  modelCatalog?: ModelCatalogSource | undefined;
  /**
   * Conductor's own check. Left out, the real checker runs; only a test that is
   * not about enforcement passes a stand-in.
   */
  checkTarget?: ConductorCheck | undefined;
}
