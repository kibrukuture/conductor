import { hasSignIn } from "#src/runtime/toolbox/sign-in.ts";
import { SourceStore } from "#src/runtime/toolbox/source-store.ts";
import { placeOf } from "#src/runtime/toolbox/source-text.ts";
import {
  openToolLink,
  SignInNeededError,
  signInTo,
  type ToolLink,
  type ToolReply,
} from "#src/runtime/toolbox/tool-link.ts";
import type { NewSource, SourceRecord, ToolFact } from "#src/runtime/toolbox/tool-source.ts";
import { toolId } from "#src/runtime/toolbox/tool-source.ts";
import { ConductorError, messageOf } from "#src/shared/core.ts";

/** A program that was not used for this long is closed. The next use starts it again. */
const IDLE_MS = 5 * 60_000;
const FOUND_LIMIT = 8;
/** How many services are tried at the same time, so adding many does not load the machine. */
const REFRESH_LIMIT = 3;

export type OwnerAnswer = "once" | "tool" | "source" | "no";

/** A use the owner decides about, because it changes, sends or buys something. */
export interface ToolRequest {
  readonly source: string;
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
}

/** One service as the owner sees it. */
export interface SourceView extends SourceRecord {
  readonly tools: readonly ToolFact[];
  readonly isBusy: boolean;
  /** The tool at work now, and since when. */
  readonly activeUse: { readonly tool: string; readonly startedAt: number } | null;
  readonly useCount: number;
}

export interface FoundTool {
  readonly id: string;
  readonly fact: ToolFact;
}

export interface ToolboxOptions {
  readonly store?: SourceStore;
  readonly openLink?: (store: SourceStore, source: string) => Promise<ToolLink>;
  readonly openPage: (url: URL) => void;
}

/**
 * Conductor's own tools beyond the agent's built-in ones: services the owner
 * connected once. The agent looks a tool up and uses it through here; the keys
 * stay here, and what acts in the owner's name is asked first.
 */
export class Toolbox {
  private readonly store: SourceStore;
  private readonly openLink: NonNullable<ToolboxOptions["openLink"]>;
  private readonly openPage: (url: URL) => void;
  private readonly links = new Map<string, Promise<ToolLink>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly busySources = new Set<string>();
  private readonly activeUses = new Map<string, { readonly tool: string; readonly startedAt: number }>();
  private readonly useCounts = new Map<string, number>();
  private readonly closing = new AbortController();
  private readonly viewCache = new Map<string, readonly ToolFact[]>();
  private askOwner: (request: ToolRequest, signal: AbortSignal) => Promise<OwnerAnswer> = () => Promise.resolve("no");
  private tellChange: () => void = () => undefined;

  constructor(options: ToolboxOptions) {
    this.store = options.store ?? new SourceStore();
    this.openLink = options.openLink ?? openToolLink;
    this.openPage = options.openPage;
  }

  /** Who is asked, and who hears that something changed. Without one, nothing that acts is ever used. */
  connectOwner(
    askOwner: (request: ToolRequest, signal: AbortSignal) => Promise<OwnerAnswer>,
    tellChange: () => void,
  ): void {
    this.askOwner = askOwner;
    this.tellChange = tellChange;
  }

  list(): SourceView[] {
    return this.store.list().map((record) => ({
      ...record,
      tools: this.toolsOf(record.name),
      isBusy: this.busySources.has(record.name),
      activeUse: this.activeUses.get(record.name) ?? null,
      useCount: this.useCounts.get(record.name) ?? 0,
    }));
  }

  /** Every tool that can be used now. */
  usableTools(): FoundTool[] {
    return this.store
      .list()
      .filter(({ isOn, state }) => isOn && state === "ready")
      .flatMap(({ name }) => this.toolsOf(name).map((fact) => ({ id: toolId(name, fact.name), fact })));
  }

  /** The tools that fit the words best, or a whole service. */
  find(query: string, source?: string): FoundTool[] {
    const tools = this.usableTools().filter(({ id }) => !source || id.startsWith(`${source}.`));
    const exactTool = tools.find(({ id, fact }) => query === id || query === fact.name);
    if (exactTool) return [exactTool];
    const words = query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
    return tools
      .map((tool) => ({ tool, score: matchScore(tool, words) }))
      .filter(({ score }) => score > 0 || words.length === 0)
      .toSorted((a, b) => b.score - a.score)
      .slice(0, FOUND_LIMIT)
      .map(({ tool }) => tool);
  }

  async use(id: string, input: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<ToolReply> {
    const record = this.store.list().find(({ name }) => id.startsWith(`${name}.`));
    const fact = record && this.toolsOf(record.name).find(({ name }) => toolId(record.name, name) === id);
    if (!record || !fact) throw new ConductorError("not_found", `there is no tool ${id}; look it up first`);
    if (!record.isOn) throw new ConductorError("policy_denied", `the owner turned ${record.name} off`);
    if (record.state === "sign-in") throw new SignInNeededError();
    const { name: source } = record;
    await this.checkAllowed(record, fact, input, signal);
    this.activeUses.set(source, { tool: fact.name, startedAt: Date.now() });
    this.useCounts.set(source, (this.useCounts.get(source) ?? 0) + 1);
    this.tellChange();
    try {
      const link = await this.linkTo(source);
      return await link.call(fact.name, input, AbortSignal.any([signal, this.closing.signal]));
    } catch (error) {
      if (!(error instanceof SignInNeededError)) throw new ConductorError("internal", reasonOf(error));
      this.saveState(source, { state: "sign-in", detail: "" });
      throw error;
    } finally {
      this.activeUses.delete(source);
      this.closeWhenIdle(source);
      this.tellChange();
    }
  }

  /** Keeps the services and tries each one. One that is known already gets the new address and key. */
  async add(sources: readonly NewSource[]): Promise<void> {
    for (const { name, connection } of sources) {
      // One after the other: the keychain may ask the owner for leave.
      await this.store.saveConnection(name, connection);
      const known = this.store.list().find((record) => record.name === name);
      this.store.save({
        name,
        place: placeOf(connection),
        isOn: true,
        state: known?.state ?? "failed",
        detail: "not tried yet",
        isFree: known?.isFree ?? false,
        freeTools: known?.freeTools ?? [],
      });
    }
    this.tellChange();
    await this.refresh(sources.map(({ name }) => name));
  }

  /** Connects and reads which tools there are now. */
  async refresh(names: readonly string[]): Promise<void> {
    const waiting = [...names];
    const work = async (): Promise<void> => {
      const name = waiting.shift();
      if (name === undefined) return;
      await this.refreshOne(name);
      await work();
    };
    await Promise.all(Array.from({ length: REFRESH_LIMIT }, work));
  }

  async signIn(source: string): Promise<void> {
    if (this.busySources.has(source)) return;
    this.setBusy(source, true);
    try {
      await signInTo(this.store, source, this.openPage, this.closing.signal);
      await this.dropLink(source);
    } finally {
      this.setBusy(source, false);
    }
    await this.refreshOne(source);
  }

  async hasSignIn(source: string): Promise<boolean> {
    return hasSignIn(this.store.secrets, source);
  }

  setOn(source: string, isOn: boolean): void {
    this.saveState(source, { isOn });
    if (!isOn) void this.dropLink(source);
  }

  /** Whether the owner is asked before this tool is used. */
  setFree(source: string, tool: string, isFree: boolean): void {
    const record = this.store.list().find(({ name }) => name === source);
    if (!record) return;
    const names = this.toolsOf(source).map((fact) => fact.name);
    const freeTools = new Set(record.isFree ? names : record.freeTools);
    if (isFree) freeTools.add(tool);
    else freeTools.delete(tool);
    this.saveState(source, { isFree: false, freeTools: [...freeTools] });
  }

  async remove(source: string): Promise<void> {
    await this.dropLink(source);
    await this.store.remove(source);
    this.viewCache.delete(source);
    this.tellChange();
  }

  async close(): Promise<void> {
    this.closing.abort();
    await Promise.all([...this.links.keys()].map((source) => this.dropLink(source)));
  }

  private toolsOf(source: string): readonly ToolFact[] {
    const tools = this.viewCache.get(source) ?? this.store.tools(source);
    this.viewCache.set(source, tools);
    return tools;
  }

  private async checkAllowed(
    record: SourceRecord,
    fact: ToolFact,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<void> {
    if (fact.isReading || record.isFree || record.freeTools.includes(fact.name)) return;
    const answer = await this.askOwner({ source: record.name, tool: fact.name, input }, signal);
    if (answer === "no") {
      throw new ConductorError("policy_denied", "the owner said no to this; do not try it another way");
    }
    if (answer === "tool") this.setFree(record.name, fact.name, true);
    if (answer === "source") this.saveState(record.name, { isFree: true });
  }

  private async refreshOne(source: string): Promise<void> {
    this.setBusy(source, true);
    try {
      const link = await this.linkTo(source);
      const tools = await link.tools();
      this.store.saveTools(source, tools);
      this.viewCache.set(source, tools);
      this.saveState(source, { state: "ready", detail: "" });
    } catch (error) {
      const isSignIn = error instanceof SignInNeededError;
      this.saveState(source, { state: isSignIn ? "sign-in" : "failed", detail: isSignIn ? "" : reasonOf(error) });
    } finally {
      this.setBusy(source, false);
      this.closeWhenIdle(source);
    }
  }

  private async linkTo(source: string): Promise<ToolLink> {
    clearTimeout(this.timers.get(source));
    const openedLink = await this.links.get(source)?.catch(() => null);
    if (openedLink?.isOpen()) return openedLink;
    const opening = this.openLink(this.store, source);
    this.links.set(source, opening);
    try {
      return await opening;
    } catch (error) {
      this.links.delete(source);
      throw error;
    }
  }

  private closeWhenIdle(source: string): void {
    clearTimeout(this.timers.get(source));
    const timer = setTimeout(() => {
      if (!this.activeUses.has(source)) void this.dropLink(source);
    }, IDLE_MS);
    timer.unref();
    this.timers.set(source, timer);
  }

  private async dropLink(source: string): Promise<void> {
    // One that did not open has nothing to close.
    const link = await this.links.get(source)?.catch(() => null);
    this.links.delete(source);
    clearTimeout(this.timers.get(source));
    try {
      await link?.close();
    } catch (error) {
      // It is dropped either way; a service that does not close well is worth knowing.
      console.warn(`${source} did not close: ${messageOf(error)}`);
    }
  }

  private setBusy(source: string, isBusy: boolean): void {
    if (isBusy) this.busySources.add(source);
    else this.busySources.delete(source);
    this.tellChange();
  }

  private saveState(source: string, change: Partial<SourceRecord>): void {
    const record = this.store.list().find(({ name }) => name === source);
    if (record) this.store.save({ ...record, ...change });
    this.tellChange();
  }
}

/** An address in an error can hold a key, and this text is saved and shown to the agent. */
function reasonOf(error: unknown): string {
  return messageOf(error).replace(/https?:\/\/([^/\s"']+)\S*/g, "$1");
}

function matchScore({ id, fact }: FoundTool, words: readonly string[]): number {
  const idText = id.toLowerCase();
  const description = fact.description.toLowerCase();
  return words.reduce((sum, word) => {
    // "messages" finds "message" too.
    const stem = word.length > 4 ? word.replace(/(?:es|s|ing)$/, "") : word;
    return sum + (idText.includes(stem) ? 5 : 0) + (description.includes(stem) ? 1 : 0);
  }, 0);
}
