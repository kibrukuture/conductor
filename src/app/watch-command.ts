import { type FSWatcher, watch } from "node:fs";
import { basename, sep } from "node:path";
import type { Arguments } from "#src/app/arguments.ts";
import { sharedMemory } from "#src/app/check-command.ts";
import { clearLiveState, folderStamp, writeLiveState } from "#src/app/live-state.ts";
import type { Output } from "#src/app/output.ts";
import { projectRoot } from "#src/app/project-root.ts";
import { drawWatch, findingKey, type WatchView } from "#src/app/watch-screen.ts";
import {
  type CheckDiagnostic,
  type CheckMemory,
  type CheckScope,
  CheckSession,
  Compiler,
  readWorkFiles,
  scanSecrets,
  withCodeLines,
} from "#src/capabilities/enforcement/index.ts";

/** Saving one file often writes several times. */
const SETTLE_MS = 60;
/** The whole project is judged once nobody has saved anything for this long. */
const QUIET_MS = 500;

export interface WatchAnswer {
  readonly findings: readonly CheckDiagnostic[];
  readonly scope: CheckScope | null;
  /** Only the files just saved were judged again; what it means for the others comes next. */
  readonly isPending: boolean;
  readonly answerMs: number;
}

/** The judge kept open over a folder: a quick answer about what was saved, then the whole one. */
export class LiveJudge {
  private readonly root: string;
  private readonly session: CheckSession;
  private findings: readonly CheckDiagnostic[] = [];
  private scope: CheckScope | null = null;

  private readonly compiler: Compiler;

  constructor(root: string, memory: CheckMemory | null) {
    this.root = root;
    this.compiler = new Compiler(root);
    this.session = new CheckSession(root, memory, this.compiler);
  }

  close(): void {
    this.compiler.close();
  }

  /** What is wrong in these files now; the other files keep what was known about them. */
  answerFor(changed: ReadonlySet<string>): WatchAnswer {
    const startedAt = performance.now();
    const work = readWorkFiles(this.root);
    if (!work?.hasPackages || work.sourceFiles.length === 0) return this.judgeAll();
    this.session.open(work.files, work.sourceFiles);
    const files = work.files.filter((file) => changed.has(file));
    // Type errors come from the whole project, so those that were known stay until it is judged again.
    const kept = this.findings.filter((finding) => !changed.has(finding.file) || finding.ruleId.startsWith("CTS-TSC"));
    this.findings = [...this.session.judgeOnly(changed), ...scanSecrets(this.root, files), ...kept];
    const findings = withCodeLines(this.root, this.findings);
    return { findings, scope: this.scope, isPending: true, answerMs: performance.now() - startedAt };
  }

  judgeAll(): WatchAnswer {
    const startedAt = performance.now();
    const work = readWorkFiles(this.root);
    if (work && !work.hasPackages) this.findings = [...work.diagnostics, ...scanSecrets(this.root, work.files)];
    else if (work && work.sourceFiles.length > 0) {
      this.session.open(work.files, work.sourceFiles);
      const report = this.session.judge();
      this.scope = report.scope;
      this.findings = [...work.diagnostics, ...scanSecrets(this.root, work.files), ...report.diagnostics];
    } else this.findings = work?.diagnostics ?? [];
    const findings = withCodeLines(this.root, this.findings);
    return { findings, scope: this.scope, isPending: false, answerMs: performance.now() - startedAt };
  }
}

/** Paths that change all the time and are no part of the project. */
function isOutside(path: string): boolean {
  return /(?:^|\/)(?:\.git|node_modules|dist|coverage)(?:\/|$)/.test(path);
}

class WatchScreen {
  private readonly firstSeen = new Map<string, number>();
  private fixedCount = 0;
  private readonly project: string;
  private readonly output: Output;

  constructor(project: string, output: Output) {
    this.project = project;
    this.output = output;
  }

  show(answer: WatchAnswer): void {
    const now = Date.now();
    const keys = new Set(answer.findings.map(findingKey));
    for (const key of keys) if (!this.firstSeen.has(key)) this.firstSeen.set(key, now);
    if (!answer.isPending) {
      for (const key of this.firstSeen.keys()) {
        if (keys.has(key)) continue;
        this.firstSeen.delete(key);
        this.fixedCount += 1;
      }
    }
    const view: WatchView = {
      ...answer,
      project: this.project,
      firstSeen: this.firstSeen,
      fixedCount: this.fixedCount,
      now,
    };
    const { columns = 100, rows = 40 } = process.stdout;
    const lines = drawWatch(view, { width: columns, height: rows, isColor: this.output.isColor });
    const start = process.stdout.isTTY ? "\u001b[H\u001b[2J" : "";
    this.output.line(`${start}${lines.join("\n")}`);
  }
}

/** `conduct watch`: stays open while work goes on, and says what is wrong as soon as it is saved. */
export async function runWatchCommand({ places }: Arguments, output: Output): Promise<number> {
  const root = projectRoot(places[0] ?? ".");
  const memory = sharedMemory();
  const judge = new LiveJudge(root, memory);
  const screen = new WatchScreen(basename(root), output);
  const changed = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const judgeAll = (): void => {
    const stamp = folderStamp(root);
    const answer = judge.judgeAll();
    writeLiveState(root, stamp, answer.findings);
    screen.show(answer);
  };
  const answerChange = (): void => {
    const files = new Set(changed);
    changed.clear();
    screen.show(judge.answerFor(files));
    timer = setTimeout(judgeAll, QUIET_MS);
  };
  output.note(`Reading ${root}. The first look takes a while; after that an answer takes about a second.`);
  judgeAll();
  const ended = Promise.withResolvers<void>();
  const watcher: FSWatcher = watch(root, { recursive: true }, (_event, name) => {
    const path = String(name ?? "")
      .split(sep)
      .join("/");
    if (!path || isOutside(path)) return;
    changed.add(path);
    if (timer) clearTimeout(timer);
    timer = setTimeout(answerChange, SETTLE_MS);
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => ended.resolve());
  try {
    await ended.promise;
    return 0;
  } finally {
    watcher.close();
    if (timer) clearTimeout(timer);
    clearLiveState(root);
    judge.close();
    memory?.close();
  }
}
