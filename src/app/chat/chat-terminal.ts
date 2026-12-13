import { redactSecrets } from "#src/agent/prompt.ts";
import { type AnswerState, applyUpdate, EMPTY_ANSWER_STATE, workText } from "#src/app/answer/answer-state.ts";
import { withoutMarks } from "#src/app/answer/rich-text.ts";
import {
  droppedPaths,
  isImageFile,
  keepClipboardImage,
  keepOwnerFile,
  keepPastedText,
} from "#src/app/chat/attached-file.ts";
import { stopWork } from "#src/app/chat/background-run.ts";
import { ChangeViewport } from "#src/app/chat/change-viewport.ts";
import { drawChatWithTools } from "#src/app/chat/chat-frame.ts";
import {
  addChatMessage,
  addMissingOrders,
  type ChatMessage,
  clearChatMessages,
  linkChatMessage,
  listChatMessages,
} from "#src/app/chat/chat-message.ts";
import { applyKey, type ComposerState, EMPTY_COMPOSER_STATE, replaceRange } from "#src/app/chat/composer.ts";
import { KeyDecoder, type KeyEvent } from "#src/app/chat/key-event.ts";
import { COMMANDS, commandEntries, fileEntries, fileQuery, type MenuEntry } from "#src/app/chat/menu-entry.ts";
import { chooseModel, listModelOptions, type ModelOption } from "#src/app/chat/model-option.ts";
import { OwnerConversation, visibleText } from "#src/app/chat/owner-conversation.ts";
import { TextMarker, unwrappedText } from "#src/app/chat/text-marker.ts";
import { ToolControl } from "#src/app/chat/tool-control.ts";
import { undoOrder } from "#src/app/chat/undo-order.ts";
import { LiveTerminal, type TerminalOutput, type TextCursor } from "#src/app/live/live-terminal.ts";
import { isEnded } from "#src/app/live/run-frame.ts";
import { type IdeaSnapshot, readRunSnapshot } from "#src/app/live/run-snapshot.ts";
import { savedWorkLines } from "#src/app/live/saved-work.ts";
import { openProjectFolder, tidyPath } from "#src/app/owner-place.ts";
import { cancelIdea, getPlan, latestIdeaId, listUnfinishedIdeas, submitIdea } from "#src/capabilities/plans/index.ts";
import { ensureProjectRepository, git, mainBranch } from "#src/capabilities/truth/index.ts";
import type { OwnerFile } from "#src/engine/domain/task-files.ts";
import { getTask } from "#src/engine/domain.ts";
import type { Conductor } from "#src/engine/service.ts";
import type { AgentUpdate } from "#src/runtime/runtime/types.ts";
import { openToolGate } from "#src/runtime/toolbox/tool-gate.ts";
import type { Toolbox } from "#src/runtime/toolbox/toolbox.ts";
import type { ConductorConfig } from "#src/shared/config.ts";
import { messageOf } from "#src/shared/core.ts";
import { isDaemonAlive } from "#src/telemetry/selfcheck.ts";

export interface ChatHost {
  readonly conductor: Conductor;
  readonly config: ConductorConfig;
  readonly configPath: string;
  /** Asked again and again: starts the work when orders are open and nobody builds them. */
  readonly startWork: () => void;
  readonly copyText: (text: string) => void;
  /** The owner's connected services, the same in every project. */
  readonly toolbox: Toolbox;
  /** Said when the chat opens, such as why it works in another folder. */
  readonly openingText?: string | undefined;
  /** The same chat in another project. */
  readonly openProject: (projectPath: string) => ChatHost;
}

interface WaitingMessage {
  readonly body: string;
  readonly files: readonly OwnerFile[];
}

const REFRESH_MS = 500;
const SCROLL_ROWS = 3;
/** A notice is read in a few seconds; then the key hints are more useful. */
const NOTICE_BEATS = 16;
const LONG_PASTE_LINES = 12;
const COPIED_TEXT = "Text copied";
const QUIT_WINDOW_MS = 2_000;

const HELP_TEXT = [
  "Type what you want and press Enter: a question, a small job, or something to build.",
  "Software is planned, built, checked and merged. Name a place, like the desktop, and it is made there.",
  "You can write on while I answer or build. Esc stops an answer.",
  "",
  "Enter sends. Shift+Enter, Option+Enter or Ctrl+J starts a new line.",
  "@ picks a file of the project. Ctrl+V pastes a picture. Dropping files on the window attaches them.",
  "Backspace in an empty message takes the last file off. ↑ brings back what you wrote before.",
  "The wheel and Page Up scroll. Drag over text to copy it; a double click takes a word, a triple click the line.",
  "Ctrl+C twice closes the chat; the work goes on. /stop stops the work.",
].join("\n");

/** Empty while the folder is not a git project yet; the first order makes it one. */
function readBase(root: string): string {
  return git(root, ["rev-parse", "--git-dir"]).code === 0 ? mainBranch(root) : "";
}

function toolNames(toolbox: Toolbox): string {
  return toolbox
    .usableTools()
    .map(({ id }) => id)
    .join(" ");
}

/** `conductor` without arguments in a terminal: the owner says what to build and watches it happen. */
export class ChatTerminal {
  private host: ChatHost;
  private readonly terminal: TerminalOutput;
  private readonly liveTerminal: LiveTerminal;
  private changeViewport: ChangeViewport;
  private chatSession: OwnerConversation;
  private readonly toolControl: ToolControl;
  private readonly toolGate: ReturnType<typeof openToolGate>;
  /** The tools the open agent was told about. */
  private knownTools = "";
  private readonly decoder = new KeyDecoder();
  private readonly textMarker = new TextMarker();
  private readonly isColor = !process.env["NO_COLOR"];
  private base: string;
  private lastTitle: string | null;
  /** Orders that ended never change again, so they are read once. */
  private readonly endedOrders = new Map<string, IdeaSnapshot>();
  /** What was said before the chat moved to this project. */
  private earlierMessages: readonly ChatMessage[] = [];
  private waitingMessages: readonly WaitingMessage[] = [];
  private answerState: AnswerState = EMPTY_ANSWER_STATE;
  private readonly workTexts = new Map<string, string>();
  private busyAt = 0;
  private readonly closeSignal = Promise.withResolvers<void>();
  private orders: ReadonlyMap<string, IdeaSnapshot> = new Map();
  private messages: readonly ChatMessage[] = [];
  private composerState: ComposerState = EMPTY_COMPOSER_STATE;
  private modelEntries: readonly MenuEntry[] | null = null;
  private modelOptions: readonly ModelOption[] = [];
  private projectPaths: readonly string[] | null = null;
  private menuOffset = 0;
  private isMenuSkipped = false;
  private noticeText: string | null = null;
  private busyText: string | null = null;
  private scrollOffset = 0;
  private scrollLimit = 0;
  private beat = 0;
  private lastQuitAt = 0;
  private shownText: string | null = null;
  private noticeBeat = 0;
  private isBusy = false;

  constructor(host: ChatHost, terminal: TerminalOutput) {
    this.host = host;
    this.terminal = terminal;
    this.liveTerminal = new LiveTerminal(terminal, { hasInput: true });
    this.changeViewport = new ChangeViewport(host.conductor);
    this.toolControl = new ToolControl(host.toolbox, () => this.redraw());
    this.toolGate = openToolGate(host.toolbox);
    this.chatSession = this.newConversation();
    this.base = readBase(host.conductor.workspaceRoot);
    this.noticeText = host.openingText ?? null;
    this.lastTitle = lastBuiltTitle(host.conductor);
    const history = listChatMessages(host.conductor.db).filter((message) => message.author === "owner");
    this.composerState = { ...EMPTY_COMPOSER_STATE, history: history.map((message) => message.body) };
    if (!host.config.runtime.opencode) this.noticeText = "No agent is set up yet, so nothing can be built.";
  }

  /** Runs until the owner closes it. */
  async run(input: AsyncIterable<Uint8Array>): Promise<void> {
    await this.refresh();
    this.knownTools = toolNames(this.host.toolbox);
    if (this.host.config.runtime.opencode) this.chatSession.warmUp();
    const timer = setInterval(() => {
      this.beat += 1;
      if (this.noticeText !== this.shownText) this.noticeBeat = this.beat;
      this.shownText = this.noticeText;
      if (this.beat - this.noticeBeat > NOTICE_BEATS) this.noticeText = null;
      void this.refresh();
    }, REFRESH_MS);
    const reading = this.readKeys(input);
    try {
      await Promise.race([this.closeSignal.promise, reading]);
    } finally {
      clearInterval(timer);
      this.chatSession.close();
      this.toolControl.endAnswer();
      this.toolGate.close();
      this.liveTerminal.close();
      await this.host.toolbox.close();
    }
  }

  /** A signal, or a terminal that went away. */
  close(): void {
    this.closeSignal.resolve();
  }

  redraw(): void {
    const { columns: width, rows: height } = this.terminal;
    const options = { width, height, isColor: this.isColor, beat: this.beat };
    if (this.changeViewport.isOpen()) {
      const lines = this.changeViewport.draw(options);
      const noticeLine = this.noticeText === COPIED_TEXT ? [` ${COPIED_TEXT}`] : lines.slice(-1);
      this.show([...lines.slice(0, -1), ...noticeLine], null);
      return;
    }
    const frame = drawChatWithTools(
      {
        project: this.projectName(),
        base: this.base,
        model: this.modelName(),
        messages: this.messages,
        orders: this.orders,
        lastTitle: this.lastTitle,
        composerState: this.composerState,
        menuList: this.menuList(),
        noticeText: this.noticeText,
        busyText: this.busyLine(),
        answerState: this.answerState,
        answerText: visibleText(this.answerState.answerText),
        workTexts: this.workTexts,
        toolRequest: this.toolControl.request(),
        isStopped: this.host.conductor.isKilled(),
        scrollOffset: this.scrollOffset,
      },
      this.toolControl.view(),
      options,
    );
    this.scrollLimit = frame.scrollLimit;
    this.show(frame.lines, frame.cursor, frame.splitX);
  }

  private show(lines: readonly string[], cursor: TextCursor | null, splitX: number | null = null): void {
    const shownLines = this.textMarker.draw(lines, splitX);
    this.liveTerminal.draw(shownLines, this.textMarker.isHeld() ? null : cursor);
  }

  private async readKeys(input: AsyncIterable<Uint8Array>): Promise<void> {
    for await (const chunk of input) {
      for (const event of this.decoder.push(chunk)) this.handleKey(event);
      this.redraw();
    }
  }

  private async refresh(): Promise<void> {
    if (this.isBusy) return;
    this.isBusy = true;
    try {
      const { conductor } = this.host;
      addMissingOrders(conductor.db, listUnfinishedIdeas(conductor));
      this.messages = listChatMessages(conductor.db);
      const messageIds = this.messages.flatMap((message) => message.task_id ?? []);
      const orders = new Map<string, IdeaSnapshot>();
      for (const taskId of new Set(messageIds)) {
        const order = this.endedOrders.get(taskId) ?? (await readRunSnapshot(conductor, [taskId])).ideas[0];
        if (!order) continue;
        orders.set(taskId, order);
        if (isEnded(order)) this.endedOrders.set(taskId, order);
      }
      this.orders = orders;
      this.changeViewport.refresh(() => this.redraw());
      this.host.startWork();
    } catch (error) {
      this.noticeText = messageOf(error);
    } finally {
      this.isBusy = false;
      this.redraw();
    }
  }

  private handleMouse(event: Extract<KeyEvent, { kind: "mouse" }>): void {
    const text = this.textMarker.handleMouse(event);
    if (!text) return;
    const bodies = this.messages.map((message) => message.body).toReversed();
    this.copy(unwrappedText(text, [...bodies, ...bodies.map(withoutMarks)]));
  }

  private copy(text: string): void {
    this.host.copyText(text);
    this.noticeText = COPIED_TEXT;
  }

  private copyAnswer(): void {
    const answer = this.messages.findLast((message) => message.author === "conductor");
    if (answer) this.copy(answer.body);
    else this.noticeText = "There is no answer to copy yet.";
  }

  private handleKey(event: KeyEvent): void {
    if (event.kind === "mouse") {
      this.handleMouse(event);
      return;
    }
    this.textMarker.clear();
    if (event.kind === "key" && event.name === "ctrl-c") {
      this.handleInterrupt();
      return;
    }
    if (this.changeViewport.isOpen()) {
      this.changeViewport.handleKey(event, () => this.redraw());
      return;
    }
    this.noticeText = null;
    if (this.handleToolKey(event)) return;
    if (event.kind === "paste") {
      this.handlePaste(event.text);
      return;
    }
    if (event.kind === "key" && (this.handleMenuKey(event.name) || this.handleChatKey(event.name))) return;
    this.setComposer(applyKey(this.composerState, event));
  }

  /** A question about a tool comes before everything else, then the open toolbox. */
  private handleToolKey(event: KeyEvent): boolean {
    if (this.toolControl.request()) {
      this.toolControl.handleRequestKey(event);
      return true;
    }
    if (!this.toolControl.isOpen()) return false;
    this.toolControl.handleKey(event);
    return true;
  }

  private handleChatKey(name: Extract<KeyEvent, { kind: "key" }>["name"]): boolean {
    switch (name) {
      case "enter":
        this.handleEnter();
        return true;
      case "escape":
        if (!this.busyText) return false;
        this.waitingMessages = [];
        this.chatSession.stop();
        return true;
      case "ctrl-d":
        if (!this.composerState.text) this.close();
        return true;
      case "ctrl-v":
        this.attachClipboard();
        return true;
      case "page-up":
      case "wheel-up":
        this.scroll(name === "wheel-up" ? SCROLL_ROWS : Math.floor(this.terminal.rows / 2));
        return true;
      case "page-down":
      case "wheel-down":
        this.scroll(name === "wheel-down" ? -SCROLL_ROWS : -Math.floor(this.terminal.rows / 2));
        return true;
      default:
        return false;
    }
  }

  private scroll(rows: number): void {
    this.scrollOffset = Math.max(0, Math.min(this.scrollLimit, this.scrollOffset + rows));
  }

  /** The first Ctrl+C clears what is open; the next one, soon after, closes the chat. */
  private handleInterrupt(): void {
    const now = Date.now();
    if (now - this.lastQuitAt < QUIT_WINDOW_MS) {
      this.close();
      return;
    }
    this.lastQuitAt = now;
    this.changeViewport.close();
    this.toolControl.close();
    this.modelEntries = null;
    if (this.composerState.text || this.composerState.files.length > 0) {
      this.setComposer({ ...EMPTY_COMPOSER_STATE, history: this.composerState.history });
    }
    const isActive = [...this.orders.values()].some((order) => !isEnded(order)) && !this.host.conductor.isKilled();
    this.noticeText = isActive
      ? "ctrl+c again closes the chat and the work goes on    /stop stops the work"
      : "ctrl+c again closes the chat";
  }

  private setComposer(composerState: ComposerState): void {
    if (composerState.text !== this.composerState.text) {
      this.menuOffset = 0;
      this.isMenuSkipped = false;
    }
    this.composerState = composerState;
  }

  private menuList(): {
    readonly entries: readonly MenuEntry[];
    readonly offset: number;
    readonly title: string;
  } | null {
    const offset = this.menuOffset;
    if (this.modelEntries)
      return { entries: this.modelEntries, offset, title: "Used from the next step on. Enter picks, Esc keeps" };
    if (this.isMenuSkipped) return null;
    const commands = commandEntries(this.composerState.text);
    if (commands.length > 0) return { entries: commands, offset, title: "Commands" };
    const wanted = fileQuery(this.composerState);
    if (!wanted) return null;
    this.projectPaths ??= listProjectPaths(this.host.conductor.workspaceRoot);
    const entries = fileEntries(this.projectPaths, wanted.query);
    return entries.length > 0 ? { entries, offset, title: "Files of this project" } : null;
  }

  private handleMenuKey(name: Extract<KeyEvent, { kind: "key" }>["name"]): boolean {
    const menuList = this.menuList();
    if (!menuList) return false;
    const count = menuList.entries.length;
    switch (name) {
      case "up":
      case "wheel-up":
        this.menuOffset = (menuList.offset - 1 + count) % count;
        return true;
      case "down":
      case "wheel-down":
        this.menuOffset = (menuList.offset + 1) % count;
        return true;
      case "escape":
        this.modelEntries = null;
        this.isMenuSkipped = true;
        return true;
      case "tab":
      case "enter": {
        const entry = menuList.entries[menuList.offset];
        if (entry) this.chooseEntry(entry);
        return true;
      }
      default:
        // Choosing a model has no text to edit.
        return this.modelEntries !== null;
    }
  }

  private chooseEntry(entry: MenuEntry): void {
    if (this.modelEntries) {
      this.modelEntries = null;
      void this.switchModel(entry.label);
      return;
    }
    const wanted = fileQuery(this.composerState);
    if (wanted) {
      this.setComposer(replaceRange(this.composerState, wanted.from, this.composerState.cursor, `@${entry.label} `));
      return;
    }
    this.runCommand(entry.label);
  }

  private handlePaste(text: string): void {
    const { workspaceRoot } = this.host.conductor;
    // Some terminals send an empty paste when the clipboard holds only a picture.
    if (!text.trim()) {
      this.attachClipboard();
      return;
    }
    const paths = droppedPaths(text, workspaceRoot);
    if (paths) {
      this.attach(() => paths.map((path) => keepOwnerFile(workspaceRoot, path)));
      return;
    }
    if (text.split("\n").length > LONG_PASTE_LINES) {
      this.attach(() => [keepPastedText(workspaceRoot, text, this.composerState.files.length + 1)]);
      return;
    }
    this.setComposer(applyKey(this.composerState, { kind: "paste", text }));
  }

  private attachClipboard(): void {
    const file = keepClipboardImage(this.host.conductor.workspaceRoot);
    if (file) this.attach(() => [file]);
    else this.noticeText = "There is no picture in the clipboard.";
  }

  private attach(keepFiles: () => readonly OwnerFile[]): void {
    try {
      const files = keepFiles();
      this.composerState = { ...this.composerState, files: [...this.composerState.files, ...files] };
      const hasImage = files.some((file) => isImageFile(file));
      if (hasImage && !this.host.config.runtime.opencode?.provider.images) {
        this.noticeText = "The picked model is not known to read pictures. /model tries one out";
      }
    } catch (error) {
      this.noticeText = messageOf(error);
    }
  }

  private handleEnter(): void {
    const { text, cursor, files, history } = this.composerState;
    if (text.slice(0, cursor).endsWith("\\")) {
      this.setComposer(replaceRange(this.composerState, cursor - 1, cursor, "\n"));
      return;
    }
    const body = text.trim();
    if (body.startsWith("/") && !body.includes("\n") && files.length === 0 && /^\/[a-z]*$/i.test(body)) {
      this.runCommand(body.toLowerCase());
      return;
    }
    if (!body && files.length === 0) return;
    if (!body) {
      this.noticeText = "Say what to do with it, then press Enter.";
      return;
    }
    this.setComposer({ ...EMPTY_COMPOSER_STATE, history: [...history, body] });
    this.scrollOffset = 0;
    this.waitingMessages = [...this.waitingMessages, { body, files }];
    if (this.busyText) this.noticeText = "I read that next.";
    else void this.receiveAll();
  }

  /** One message after the other, also those written meanwhile. */
  private async receiveAll(): Promise<void> {
    for (let message = this.waitingMessages[0]; message; message = this.waitingMessages[0]) {
      this.waitingMessages = this.waitingMessages.slice(1);
      await this.receive(message.body, message.files);
    }
  }

  private busyLine(): string | null {
    if (!this.busyText) return null;
    if (this.toolControl.request()) return "Waiting for your answer";
    const seconds = Math.floor((Date.now() - this.busyAt) / 1000);
    const waitingCount = this.waitingMessages.length;
    const waitingText = waitingCount > 0 ? `    ${waitingCount} more to read` : "";
    return `${this.busyText}${seconds > 2 ? `    ${seconds}s` : ""}${waitingText}`;
  }

  private newConversation(): OwnerConversation {
    const tellOwner = (text: string): void => {
      this.say(text);
    };
    const { conductor, toolbox } = this.host;
    const toolAccess = { toolbox, target: this.toolGate.target };
    return new OwnerConversation(conductor, toolAccess, tellOwner, (update) => this.handleLater(update));
  }

  /** Helpers work on after an answer, and the agent speaks again when they are done. */
  private handleLater(update: AgentUpdate): void {
    if (this.busyText) {
      this.handleUpdate(update);
      return;
    }
    this.answerState = applyUpdate(this.answerState, this.ownerUpdate(update));
    const text = update.kind === "text" ? visibleText(update.text) : null;
    if (text) {
      this.say(text);
      this.answerState = EMPTY_ANSWER_STATE;
    }
    this.redraw();
  }

  /** Without secrets, and with the paths as they are in the project. */
  private ownerUpdate(update: AgentUpdate): AgentUpdate {
    if (update.kind === "todo" || update.kind === "text") return update;
    const text = redactSecrets(update.text).text.replaceAll(`${this.host.conductor.workspaceRoot}/`, "");
    return { ...update, text };
  }

  private handleUpdate(update: AgentUpdate): void {
    this.toolControl.handleUpdate(update);
    this.answerState = applyUpdate(this.answerState, this.ownerUpdate(update));
    if (update.kind === "text") this.busyText = visibleText(update.text) ? "Writing" : "Getting it ready";
    else this.busyText = this.answerState.steps.some((step) => step.state === "active") ? "Working" : "Thinking";
    this.redraw();
  }

  /** An agent learns its tools when it starts, so one that knows others starts again. The conversation goes on. */
  private tellToolChange(): void {
    const names = toolNames(this.host.toolbox);
    if (names !== this.knownTools) this.chatSession.close();
    this.knownTools = names;
  }

  /** The agent reads every message first: a question is answered, an order is built. */
  private async receive(body: string, files: readonly OwnerFile[]): Promise<void> {
    const { conductor } = this.host;
    const { db } = conductor;
    try {
      const messages = [...this.earlierMessages, ...listChatMessages(db)];
      const messageId = addChatMessage(db, { author: "owner", body, now: conductor.clock.now() });
      this.busyText = "Thinking";
      this.answerState = EMPTY_ANSWER_STATE;
      this.tellToolChange();
      this.busyAt = Date.now();
      this.messages = listChatMessages(db);
      this.redraw();
      const snapshot = await readRunSnapshot(conductor, [...this.orders.keys()]);
      const paths = files.map((file) => file.path);
      const request = { text: body, files: paths, snapshot, messages };
      const reply = await this.chatSession.read(request, (update) => this.handleUpdate(update));
      if (reply.kind === "answer") {
        const seconds = Math.round((Date.now() - this.busyAt) / 1000);
        const text = workText(this.answerState, seconds);
        const answerId = this.say(reply.text);
        if (text) this.workTexts.set(answerId, text);
        return;
      }
      this.answerState = EMPTY_ANSWER_STATE;
      const isProjectChanged = reply.place !== null && this.moveTo(reply.place, messages);
      if (reply.kind === "go") {
        this.say(`We are in ${this.placeName()} now.`);
        return;
      }
      const orderText = reply.meaning ? `${body}\n\nWhat this means: ${reply.meaning}` : body;
      if (!isProjectChanged) {
        await this.order(orderText, files, messageId);
        return;
      }
      const { workspaceRoot: root } = this.host.conductor;
      const movedId = addChatMessage(this.host.conductor.db, { author: "owner", body, now: conductor.now() });
      const placeText = `The project folder is ${root}. Conductor made and opened it, and you work in it.`;
      const movedFiles = files.map((file) => keepOwnerFile(root, file.path, file.name));
      await this.order(`${orderText}\n\n${placeText}`, movedFiles, movedId);
    } catch (error) {
      const text = messageOf(error);
      const answerText = visibleText(this.answerState.answerText);
      const stoppedText = answerText ? `${answerText}\n\nStopped.` : "Stopped.";
      this.say(text === "stopped" ? stoppedText : `That did not work: ${text}`);
    } finally {
      this.busyText = null;
      this.answerState = EMPTY_ANSWER_STATE;
      this.toolControl.endAnswer();
      await this.refresh();
    }
  }

  /** The chat goes on in another project; what runs in this one runs on. False when it is the same one. */
  private moveTo(place: string, messages: readonly ChatMessage[]): boolean {
    const root = openProjectFolder(place, process.env);
    if (root === this.host.conductor.workspaceRoot) return false;
    const host = this.host.openProject(root);
    this.say(`This goes on in ${tidyPath(root, process.env)}. To come back, say so.`);
    this.chatSession.close();
    this.changeViewport.close();
    this.host = host;
    this.changeViewport = new ChangeViewport(host.conductor);
    this.chatSession = this.newConversation();
    this.base = readBase(root);
    this.lastTitle = lastBuiltTitle(host.conductor);
    this.endedOrders.clear();
    this.orders = new Map();
    this.projectPaths = null;
    this.earlierMessages = messages;
    this.messages = listChatMessages(host.conductor.db);
    return true;
  }

  private placeName(): string {
    return tidyPath(this.host.conductor.workspaceRoot, process.env);
  }

  private async order(body: string, files: readonly OwnerFile[], messageId: string): Promise<void> {
    const { conductor } = this.host;
    const { workspaceRoot: root } = conductor;
    // While work runs, git belongs to it; changes made now are saved before the next start.
    if (!isDaemonAlive(root)) {
      const savedLines = savedWorkLines(await ensureProjectRepository(root));
      this.base = readBase(root);
      if (savedLines.length > 0) this.say(savedLines.join("\n"));
    }
    if (conductor.isKilled()) conductor.resume("owner");
    const task = submitIdea(conductor, body, files);
    linkChatMessage(conductor.db, messageId, task.id);
  }

  private say(body: string): string {
    const { conductor } = this.host;
    const messageId = addChatMessage(conductor.db, { author: "conductor", body, now: conductor.clock.now() });
    this.messages = listChatMessages(conductor.db);
    return messageId;
  }

  private runCommand(name: string): void {
    const command = COMMANDS.find((entry) => entry.label === name)?.label;
    this.setComposer({ ...EMPTY_COMPOSER_STATE, history: this.composerState.history });
    switch (command) {
      case "/model":
        void this.openModels();
        return;
      case "/tools":
        this.toolControl.open();
        return;
      case "/diff":
        this.openChanges();
        return;
      case "/stop":
        void stopWork(this.host.conductor).then(() => {
          this.noticeText = "Stopped. Nothing is lost; /resume continues.";
          return this.refresh();
        });
        return;
      case "/resume":
        this.host.conductor.resume("owner");
        this.noticeText = this.hasOpenOrder() ? "Continuing." : "Nothing is unfinished here.";
        void this.refresh();
        return;
      case "/cancel":
        void this.cancel();
        return;
      case "/copy":
        this.copyAnswer();
        return;
      case "/undo":
        this.undo();
        return;
      case "/clear":
        clearChatMessages(this.host.conductor.db, listUnfinishedIdeas(this.host.conductor));
        void this.refresh();
        return;
      case "/help":
        this.say(HELP_TEXT);
        return;
      case "/quit":
        this.close();
        return;
      case undefined:
        this.noticeText = `There is no ${name}. Type / to see the commands`;
    }
  }

  private hasOpenOrder(): boolean {
    return [...this.orders.values()].some((order) => !isEnded(order));
  }

  private openChanges(): void {
    const entries = [...this.orders];
    const openEntry = entries.find(([, order]) => !isEnded(order)) ?? entries.at(-1);
    const taskId = openEntry?.[0] ?? latestIdeaId(this.host.conductor);
    if (!taskId) {
      this.noticeText = "No order has changed anything yet.";
      return;
    }
    try {
      this.changeViewport.open(taskId, () => this.redraw());
    } catch (error) {
      this.noticeText = messageOf(error);
    }
  }

  /** The newest open order first: that is the one just given by mistake. */
  private async cancel(): Promise<void> {
    const task = listUnfinishedIdeas(this.host.conductor).at(-1);
    if (!task) {
      this.noticeText = "No order is open.";
      return;
    }
    try {
      const title = await cancelIdea(this.host.conductor, task.id);
      this.say(`Cancelled "${title}". Nothing of it is merged.`);
    } catch (error) {
      this.noticeText = messageOf(error);
    }
    await this.refresh();
  }

  private undo(): void {
    const mergedId = [...this.orders].findLast(([, order]) => order.state === "merged")?.[0];
    const taskId = mergedId ?? latestIdeaId(this.host.conductor);
    if (!taskId) {
      this.noticeText = "There is no finished order to take back.";
      return;
    }
    try {
      this.say(`Took back "${undoOrder(this.host.conductor, taskId)}". Git still has it, so it can come back.`);
    } catch (error) {
      this.noticeText = messageOf(error);
    }
  }

  private async openModels(): Promise<void> {
    const settings = this.host.config.runtime.opencode;
    if (!settings) return;
    try {
      const options = await listModelOptions(settings);
      this.modelOptions = options;
      this.modelEntries = options.map(({ model, provider, isCurrent }) => ({
        label: model,
        detail: provider.images ? "reads pictures" : "",
        isCurrent,
      }));
      this.menuOffset = Math.max(
        0,
        options.findIndex((option) => option.isCurrent),
      );
    } catch (error) {
      this.noticeText = messageOf(error);
    }
    this.redraw();
  }

  private async switchModel(name: string): Promise<void> {
    const { config, configPath } = this.host;
    this.noticeText = `Trying ${name}`;
    this.redraw();
    try {
      const option = this.modelOptions.find(({ model }) => model === name);
      if (!option) return;
      const { isImageModel } = await chooseModel(config, configPath, option);
      this.chatSession.close();
      this.noticeText = `${name} is used from the next step. It ${isImageModel ? "reads" : "does not read"} pictures.`;
    } catch (error) {
      this.noticeText = `Kept ${this.modelName()}: ${messageOf(error)}`;
    }
    this.redraw();
  }

  private modelName(): string | null {
    const model = this.host.config.runtime.opencode?.model;
    return model ? shortModel(model) : null;
  }

  private projectName(): string {
    return this.placeName();
  }
}

function lastBuiltTitle(conductor: Conductor): string | null {
  const lastId = latestIdeaId(conductor);
  const lastTask = lastId ? getTask(conductor.db, lastId) : null;
  const lastPlan = lastTask?.plan_id ? getPlan(conductor.db, lastTask.plan_id) : null;
  return lastPlan?.status === "done" ? lastPlan.title : null;
}

function shortModel(model: string): string {
  return model.slice(model.indexOf("/") + 1);
}

function listProjectPaths(root: string): string[] {
  return git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).stdout.split("\0").filter(Boolean);
}
