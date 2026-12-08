import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { getSession, type SessionRow } from "#src/capabilities/sessions/index.ts";
import { Conductor } from "#src/engine/service.ts";
import type { RuntimeAdapter } from "#src/runtime/runtime.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { ConductorError } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";

export const DEFAULT_DATABASE = "default";

export interface RegistryOptions {
  runtime?: RuntimeAdapter | undefined;
  workspaceRoot?: string | undefined;
  ownerId?: string | undefined;
  logger?: ConstructorParameters<typeof Conductor>[0]["logger"] | undefined;
  metrics?: ConstructorParameters<typeof Conductor>[0]["metrics"] | undefined;
  sound?: ConstructorParameters<typeof Conductor>[0]["sound"] | undefined;
  tracer?: ConstructorParameters<typeof Conductor>[0]["tracer"] | undefined;
  integrations?: ConstructorParameters<typeof Conductor>[0]["integrations"] | undefined;
  notifiers?: ConstructorParameters<typeof Conductor>[0]["notifiers"] | undefined;
  configPath?: string | undefined;
  modelCatalog?: ConstructorParameters<typeof Conductor>[0]["modelCatalog"] | undefined;
}

/** Named Conductor instances served by one process. */
export class Registry {
  private conductors: Map<string, Conductor>;

  constructor(conductors: Map<string, Conductor>) {
    this.conductors = conductors;
  }

  get(name: string = DEFAULT_DATABASE): Conductor {
    const conductor = this.conductors.get(name);
    if (!conductor) throw new ConductorError("not_found", `unknown database: ${name}`);
    return conductor;
  }

  has(name: string): boolean {
    return this.conductors.has(name);
  }

  /** Resolves a session inside one named database, or throws a typed not_found. */
  session(name: string, sessionId: string): SessionRow {
    const conductor = this.get(name);
    const session = getSession(conductor.db, sessionId);
    if (!session) throw new ConductorError("not_found", `session ${sessionId} is not in database ${name}`);
    return session;
  }

  names(): string[] {
    return [...this.conductors.keys()].sort();
  }

  closeAll(): void {
    for (const conductor of this.conductors.values()) {
      try {
        conductor.db.close();
      } catch {
        // already closed
      }
    }
    this.conductors.clear();
  }
}

/** Opens the default database plus every named one from config. */
export function openRegistry(config: ConductorConfig, options: RegistryOptions = {}): Registry {
  const workspaceRoot = options.workspaceRoot ?? config.workspaceRoot ?? process.cwd();
  const conductors = new Map<string, Conductor>();
  const open = (name: string, path: string): void => {
    mkdirSync(dirname(path), { recursive: true });
    conductors.set(
      name,
      new Conductor({
        db: openDatabase(path, { synchronous: config.durability?.synchronous }),
        config,
        runtime: options.runtime,
        workspaceRoot,
        ownerId: options.ownerId,
        logger: options.logger,
        metrics: options.metrics,
        sound: options.sound,
        tracer: options.tracer,
        integrations: options.integrations,
        notifiers: options.notifiers,
        configPath: options.configPath,
        modelCatalog: options.modelCatalog,
      }),
    );
  };
  open(DEFAULT_DATABASE, config.databasePath ?? join(workspaceRoot, ".conductor", "conductor.db"));
  for (const [name, path] of Object.entries(config.databases ?? {})) {
    if (conductors.has(name)) throw new ConductorError("invalid_input", `duplicate database name: ${name}`);
    open(name, path);
  }
  return new Registry(conductors);
}
