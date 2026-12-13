import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  type Connection,
  connectionSchema,
  type SourceRecord,
  sourceRecordSchema,
  type ToolFact,
  toolFactSchema,
} from "#src/runtime/toolbox/tool-source.ts";
import { parseJson } from "#src/shared/core.ts";
import { stateHome } from "#src/shared/state-dir.ts";

/** Where keys are kept. In the app it is the keychain of this computer, which the agents' sandbox closes. */
export interface SecretStore {
  get(name: string): Promise<string | null>;
  set(name: string, secret: string): Promise<void>;
  delete(name: string): Promise<boolean>;
}

const SERVICE_NAME = "conductor-tools";

export const keychainStore: SecretStore = {
  get: (name) => Bun.secrets.get({ service: SERVICE_NAME, name }),
  set: (name, secret) => Bun.secrets.set({ service: SERVICE_NAME, name, value: secret }),
  delete: (name) => Bun.secrets.delete({ service: SERVICE_NAME, name }),
};

const listSchema = z.array(sourceRecordSchema);
const toolListSchema = z.array(toolFactSchema);

/**
 * Conductor's own list of services, the same for every project. It lies next to
 * the state folders, outside every project, and holds no key.
 */
export class SourceStore {
  readonly secrets: SecretStore;
  private readonly dir: string;

  constructor(secrets: SecretStore = keychainStore, dir: string = join(stateHome(), "tools")) {
    this.secrets = secrets;
    this.dir = dir;
  }

  /** A folder of its own for what the programs write next to themselves. */
  workDir(): string {
    const path = join(this.dir, "files");
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return path;
  }

  list(): SourceRecord[] {
    return this.readFile("list.json", listSchema) ?? [];
  }

  /** Read again before every change: another chat may have changed it. */
  save(record: SourceRecord): void {
    const records = this.list();
    const isKnown = records.some(({ name }) => name === record.name);
    this.writeFile(
      "list.json",
      isKnown ? records.map((old) => (old.name === record.name ? record : old)) : [...records, record],
    );
  }

  tools(name: string): ToolFact[] {
    return this.readFile(`${name}.tools.json`, toolListSchema) ?? [];
  }

  saveTools(name: string, tools: readonly ToolFact[]): void {
    this.writeFile(`${name}.tools.json`, tools);
  }

  async connection(name: string): Promise<Connection | null> {
    const text = await this.secrets.get(`connection:${name}`);
    const connection = connectionSchema.safeParse(text === null ? null : parseJson(text));
    return connection.success ? connection.data : null;
  }

  async saveConnection(name: string, connection: Connection): Promise<void> {
    await this.secrets.set(`connection:${name}`, JSON.stringify(connection));
  }

  async remove(name: string): Promise<void> {
    this.writeFile(
      "list.json",
      this.list().filter((record) => record.name !== name),
    );
    rmSync(join(this.dir, `${name}.tools.json`), { force: true });
    await this.secrets.delete(`connection:${name}`);
    await this.secrets.delete(`sign-in:${name}`);
  }

  private readFile<T>(name: string, schema: z.ZodType<T>): T | null {
    const path = join(this.dir, name);
    if (!existsSync(path)) return null;
    const content = schema.safeParse(parseJson(readFileSync(path, "utf8")));
    return content.success ? content.data : null;
  }

  private writeFile(name: string, content: unknown): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const path = join(this.dir, name);
    // Written beside and then renamed, so nobody reads half a file.
    const draftPath = `${path}.${process.pid}.new`;
    writeFileSync(draftPath, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
    renameSync(draftPath, path);
  }
}
