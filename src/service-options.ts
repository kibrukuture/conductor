import type { Database } from "bun:sqlite";
import type { ModelCatalogSource } from "./capabilities/models";
import type { Integration } from "./integrations";
import type { Metrics } from "./metrics";
import type { Notifier } from "./notify";
import type { OAuthClient } from "./oauth";
import type { RuntimeAdapter } from "./runtime";
import type { ConductorConfig } from "./shared/config";
import type { Clock } from "./shared/core";
import type { Logger } from "./shared/logging";
import type { SoundPlayer } from "./sound";
import type { Tracer } from "./tracing";
import type { JudgeContext } from "./verify";

export interface ConductorOptions {
  db: Database;
  clock?: Clock;
  config?: ConductorConfig;
  runtime?: RuntimeAdapter;
  /** Additional adapters a step can name, keyed by runtime id. */
  runtimes?: Record<string, RuntimeAdapter>;
  integrations?: Integration[];
  ownerId?: string;
  workspaceRoot?: string;
  judge?: (rubric: string, context: JudgeContext) => Promise<{ passed: boolean; reason: string }>;
  logger?: Logger;
  notifiers?: Notifier[];
  metrics?: Metrics;
  sound?: SoundPlayer;
  tracer?: Tracer;
  /** Test seams for the automatic reauthorization. */
  reauthOAuth?: (capture: (url: string) => void) => OAuthClient;
  reauthMintCode?: () => { code: string; expiresAt: string };
  /** The conductor.json this process owns, so model changes can be persisted. */
  configPath?: string;
  /** The live model catalog, used to validate changes before they are written. */
  modelCatalog?: ModelCatalogSource;
}
