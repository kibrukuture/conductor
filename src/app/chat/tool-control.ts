import type { KeyEvent } from "#src/app/chat/key-event.ts";
import { type OwnTool, sortedSources, type ToolPanelView } from "#src/app/chat/tool-panel.ts";
import { openCodeSources } from "#src/app/owner-tools.ts";
import type { AgentUpdate } from "#src/runtime/runtime/types.ts";
import { readSourceText } from "#src/runtime/toolbox/source-text.ts";
import { sourceTitle } from "#src/runtime/toolbox/tool-source.ts";
import type { OwnerAnswer, SourceView, Toolbox, ToolRequest } from "#src/runtime/toolbox/toolbox.ts";
import { messageOf } from "#src/shared/core.ts";

/** The agent's built-in tools in the owner's words. */
const OWN_TOOLS: readonly (readonly [title: string, names: readonly string[]])[] = [
  ["Web search", ["websearch"]],
  ["Web pages", ["webfetch"]],
  ["Files", ["read", "grep", "glob", "list", "lsp", "edit", "write", "patch", "multiedit"]],
  ["Commands", ["bash", "shell"]],
  ["Helpers", ["subagent"]],
  ["To-do list", ["todowrite"]],
];
const REQUEST_KEYS: Readonly<Record<string, OwnerAnswer>> = { t: "tool", s: "source", y: "once", n: "no" };

interface WaitingRequest {
  readonly request: ToolRequest;
  readonly settle: (answer: OwnerAnswer) => void;
}

/** What the owner does with the toolbox in the chat, and what the agent does with it meanwhile. */
export class ToolControl {
  private readonly toolbox: Toolbox;
  private readonly tellChange: () => void;
  private waitingRequests: readonly WaitingRequest[] = [];
  private readonly activeNames = new Map<string, string>();
  private readonly useCounts = new Map<string, number>();
  private isFocused = false;
  private sourceName: string | null = null;
  private toolOffset: number | null = null;
  private inputText: string | null = null;
  private noticeText: string | null = null;
  private removedName: string | null = null;

  constructor(toolbox: Toolbox, tellChange: () => void) {
    this.toolbox = toolbox;
    this.tellChange = tellChange;
    toolbox.connectOwner((request, signal) => this.askOwner(request, signal), tellChange);
  }

  isOpen(): boolean {
    return this.isFocused;
  }

  open(): void {
    this.isFocused = true;
    this.sourceName ??= this.sources()[0]?.name ?? null;
  }

  close(): void {
    this.isFocused = false;
    this.toolOffset = null;
    this.inputText = null;
    this.noticeText = null;
  }

  /** The use the owner is asked about now. */
  request(): ToolRequest | null {
    return this.waitingRequests[0]?.request ?? null;
  }

  view(): ToolPanelView {
    const { sourceName: source, toolOffset, inputText, noticeText } = this;
    const activeTools = new Set(this.activeNames.values());
    const ownTools = OWN_TOOLS.map(
      ([title, names]): OwnTool => ({
        title,
        isActive: names.some((name) => activeTools.has(name)),
        useCount: names.reduce((sum, name) => sum + (this.useCounts.get(name) ?? 0), 0),
      }),
    );
    const focus = this.isFocused ? { source, toolOffset, inputText, noticeText } : null;
    return { ownTools, sources: this.toolbox.list(), focus };
  }

  /** Follows which of its own tools the agent uses. */
  handleUpdate(update: AgentUpdate): void {
    if (update.kind !== "action") return;
    if (update.state === "active") this.activeNames.set(update.id, update.tool);
    else if (this.activeNames.delete(update.id)) {
      this.useCounts.set(update.tool, (this.useCounts.get(update.tool) ?? 0) + 1);
    }
  }

  /** The answer is over, also when it was stopped in the middle. */
  endAnswer(): void {
    this.activeNames.clear();
    for (const { settle } of this.waitingRequests) settle("no");
  }

  handleRequestKey(event: KeyEvent): void {
    const [waitingRequest] = this.waitingRequests;
    if (!waitingRequest) return;
    if (event.kind === "key" && event.name === "enter") waitingRequest.settle("once");
    else if (event.kind === "key" && event.name === "escape") waitingRequest.settle("no");
    else if (event.kind === "text") {
      const answer = REQUEST_KEYS[event.text.toLowerCase()];
      if (answer) waitingRequest.settle(answer);
    }
  }

  handleKey(event: KeyEvent): void {
    if (event.kind === "mouse") return;
    this.noticeText = null;
    if (this.inputText !== null) this.handleInputKey(event, this.inputText);
    else if (event.kind === "key") this.handleMoveKey(event.name);
    else if (event.kind === "paste") this.add(event.text);
    else this.handleLetter(event.text);
  }

  private sources(): SourceView[] {
    return sortedSources(this.toolbox.list());
  }

  private source(): SourceView | null {
    return this.sources().find(({ name }) => name === this.sourceName) ?? null;
  }

  private askOwner(request: ToolRequest, signal: AbortSignal): Promise<OwnerAnswer> {
    const { promise, resolve } = Promise.withResolvers<OwnerAnswer>();
    const settle = (answer: OwnerAnswer) => {
      this.waitingRequests = this.waitingRequests.filter((waitingRequest) => waitingRequest.settle !== settle);
      resolve(answer);
      this.tellChange();
    };
    signal.addEventListener("abort", () => settle("no"), { once: true });
    this.waitingRequests = [...this.waitingRequests, { request, settle }];
    this.tellChange();
    return promise;
  }

  private handleInputKey(event: Exclude<KeyEvent, { kind: "mouse" }>, text: string): void {
    if (event.kind !== "key") {
      this.inputText = text + event.text;
      return;
    }
    switch (event.name) {
      case "enter":
        this.add(text);
        return;
      case "backspace":
        this.inputText = text.slice(0, -1);
        return;
      case "delete-line":
        this.inputText = "";
        return;
      case "escape":
        this.inputText = null;
        return;
      default:
        return;
    }
  }

  private handleMoveKey(name: Extract<KeyEvent, { kind: "key" }>["name"]): void {
    switch (name) {
      case "up":
      case "wheel-up":
        this.move(-1);
        return;
      case "down":
      case "wheel-down":
        this.move(1);
        return;
      case "enter":
      case "right":
        this.enter();
        return;
      case "escape":
      case "left":
        if (this.toolOffset === null) this.close();
        else this.toolOffset = null;
        return;
      default:
        return;
    }
  }

  private handleLetter(text: string): void {
    const source = this.source();
    switch (text.toLowerCase()) {
      case " ":
        if (this.toolOffset !== null) this.switchTool();
        else if (source) this.toolbox.setOn(source.name, !source.isOn);
        return;
      case "a":
        this.inputText = "";
        return;
      case "c":
        this.run(() => this.copyFromOpenCode());
        return;
      case "x":
        if (source && this.toolOffset === null) this.remove(source.name);
        return;
      case "q":
        this.close();
        return;
      default:
        return;
    }
  }

  private move(step: number): void {
    this.removedName = null;
    if (this.toolOffset !== null) {
      const count = this.source()?.tools.length ?? 0;
      this.toolOffset = Math.max(0, Math.min(count - 1, this.toolOffset + step));
      return;
    }
    const names = this.sources().map(({ name }) => name);
    const offset = names.indexOf(this.sourceName ?? "") + step;
    this.sourceName = names[Math.max(0, Math.min(names.length - 1, offset))] ?? null;
  }

  private enter(): void {
    const source = this.source();
    if (!source || source.isBusy) return;
    if (this.toolOffset !== null) this.switchTool();
    else if (source.state === "sign-in") {
      this.noticeText = "Say yes on the page that opens in your browser. Conductor waits for it.";
      this.run(() => this.toolbox.signIn(source.name));
    } else if (source.state === "failed") this.run(() => this.toolbox.refresh([source.name]));
    else this.toolOffset = 0;
  }

  private switchTool(): void {
    const source = this.source();
    const tool = source?.tools[this.toolOffset ?? 0];
    if (!source || !tool) return;
    if (tool.isReading) {
      this.noticeText = "It only looks, so it never has to ask.";
      return;
    }
    const isFree = source.isFree || source.freeTools.includes(tool.name);
    this.toolbox.setFree(source.name, tool.name, !isFree);
  }

  private add(text: string): void {
    try {
      const sources = readSourceText(text, process.env);
      this.inputText = null;
      this.sourceName = sources[0]?.name ?? this.sourceName;
      this.run(() => this.toolbox.add(sources));
    } catch (error) {
      this.inputText = text;
      this.noticeText = messageOf(error);
    }
  }

  private async copyFromOpenCode(): Promise<void> {
    const knownNames = new Set(this.toolbox.list().map(({ name }) => name));
    const sources = (await openCodeSources(process.env)).filter(({ name }) => !knownNames.has(name));
    this.noticeText =
      sources.length > 0 ? `Copying ${sources.length} from OpenCode.` : "Everything in OpenCode is here already.";
    this.tellChange();
    await this.toolbox.add(sources);
  }

  /** The second press removes it. */
  private remove(name: string): void {
    if (this.removedName !== name) {
      this.removedName = name;
      this.noticeText = `x again removes ${sourceTitle(name)} and its key from Conductor.`;
      return;
    }
    this.removedName = null;
    this.move(1);
    if (this.sourceName === name) this.move(-1);
    this.run(() => this.toolbox.remove(name));
  }

  private run(work: () => Promise<void>): void {
    work()
      .catch((error: unknown) => {
        this.noticeText = messageOf(error);
      })
      .finally(this.tellChange);
  }
}
