import { dirname } from "node:path";
import { ConductorError } from "#src/shared/core.ts";

/** Where programs are found: the folder Bun runs from, and the system's own. */
export const PROGRAM_PATHS: readonly string[] = [
  dirname(process.execPath),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
];

/** Where a sandboxed program may read and write. Everything else of the owner's is closed to it. */
export interface SandboxSpec {
  readonly readPaths: readonly string[];
  /** Folders whose names may be listed, without what the folders in them hold. */
  readonly listPaths?: readonly string[];
  readonly writePaths: readonly string[];
  /** Inside `writePaths`, but not to be changed: what Conductor itself reads or runs later. */
  readonly keptPaths: readonly string[];
  /** Folders whose agent-instruction files stay closed. Set for an agent; a test may read what it likes. */
  readonly closeInstructionsIn?: readonly string[];
  /** Folders of the owner's where files that hold keys stay closed. */
  readonly closeKeysIn?: readonly string[];
  /** Ports of services the program must not reach. */
  readonly closedPorts: readonly number[];
}

/** The only Mac services closed by name: keychain, clipboard, and everything that starts or drives another app. */
const CLOSED_NAMES = [
  '(global-name "com.apple.SecurityServer")',
  '(global-name "com.apple.securityd.xpc")',
  '(global-name "com.apple.coreservices.launchservicesd")',
  '(global-name "com.apple.coreservices.appleevents")',
  '(global-name "com.apple.pasteboard.1")',
  '(global-name-prefix "com.apple.lsd.")',
];

/** A port the web and its name lookups need stays open elsewhere, and is closed on this machine only. */
const WEB_PORTS: ReadonlySet<number> = new Set([22, 53, 80, 443]);

/**
 * Files and folders whose purpose is to tell an agent what to do. Nothing in a
 * project decides anything for Conductor, and an agent that opens one of these
 * obeys it, so they stay closed. Packages keep theirs: installing copies them.
 */
const INSTRUCTION_FILES = [
  "agents.md",
  "agents.override.md",
  "agent.md",
  "claude.md",
  "claude.local.md",
  "gemini.md",
  "qwen.md",
  "warp.md",
  "conventions.md",
  "skill.md",
  ".cursorrules",
  ".windsurfrules",
  ".clinerules",
  ".roorules",
  "copilot-instructions.md",
];
const INSTRUCTION_DIRS = [
  ".agents",
  ".claude",
  ".clinerules",
  ".codex",
  ".cursor",
  ".gemini",
  ".kiro",
  ".opencode",
  ".roo",
  ".windsurf",
];

/** Matches a name in any case: this file system opens `Agents.MD` too. */
function anyCase(name: string): string {
  return name.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`).replaceAll(".", "[.]");
}

function instructionRules(projectPath: string): string[] {
  const files = INSTRUCTION_FILES.map(anyCase).join("|");
  const dirs = INSTRUCTION_DIRS.map(anyCase).join("|");
  const names = `(require-any (regex #"/(${files})$") (regex #"/(${dirs})/"))`;
  const matches = `(require-all (subpath ${quoted(projectPath)}) ${names} (require-not (regex #"/node_modules/")))`;
  return [`(deny file-read-data ${matches})`, `(deny file-write* ${matches})`];
}

function keyRule(path: string): string {
  const names =
    '(require-any (regex #"/[.]env([.][^/]*)?$") (regex #"/id_[a-z0-9]+$") (regex #"[.](pem|key|p12|keychain-db)$"))';
  return `(deny file-read-data (require-all (subpath ${quoted(path)}) ${names}))`;
}

function quoted(path: string): string {
  if (/["\\\n]/.test(path)) throw new ConductorError("invalid_input", `a sandbox path cannot hold a quote: ${path}`);
  return `"${path}"`;
}

function subpaths(paths: readonly string[]): string {
  return paths.map((path) => `(subpath ${quoted(path)})`).join(" ");
}

function portRule(port: number): string {
  // A service that listens on every address answers on the machine's network
  // address too, so its port is closed for every address.
  return `(deny network-outbound (remote ip "${WEB_PORTS.has(port) ? "localhost" : "*"}:${port}"))`;
}

/**
 * The macOS sandbox profile for one run. The system, its tools and the web stay
 * open, because building and researching need them. The owner's files, other
 * projects, secrets, local services and other programs are closed. In this
 * language the last matching rule wins, so the order matters.
 */
export function sandboxProfile(spec: SandboxSpec): string {
  return [
    "(version 1)",
    "(allow default)",
    '(deny file-read* (subpath "/Users") (subpath "/private/tmp") (subpath "/private/var/folders") (subpath "/Volumes"))',
    "(allow file-read-metadata)",
    "(deny file-write*)",
    `(allow file-read* ${subpaths([...spec.readPaths, ...spec.writePaths])})`,
    ...(spec.listPaths ?? []).map((path) => `(allow file-read-data (literal ${quoted(path)}))`),
    `(allow file-write* ${subpaths(spec.writePaths)})`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/ptmx") (literal "/dev/dtracehelper") (regex #"^/dev/ttys[0-9]+$"))',
    ...(spec.keptPaths.length > 0 ? [`(deny file-write* ${subpaths(spec.keptPaths)})`] : []),
    ...(spec.closeInstructionsIn ?? []).flatMap(instructionRules),
    ...(spec.closeKeysIn ?? []).map(keyRule),
    "(deny network-outbound (remote unix-socket))",
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    ...spec.writePaths.map((path) => `(allow network-outbound (remote unix-socket (subpath ${quoted(path)})))`),
    ...spec.closedPorts.map(portRule),
    "(deny appleevent-send)",
    "(deny lsopen)",
    `(deny mach-lookup ${CLOSED_NAMES.join(" ")})`,
    "(deny signal)",
    "(allow signal (target same-sandbox))",
    "",
  ].join("\n");
}

/** Every TCP port some program on this machine listens on now. */
export function listeningPorts(): number[] {
  // Only a sandbox closes ports, and only macOS has one.
  if (process.platform !== "darwin") return [];
  const outcome = Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fn"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const ports = [...outcome.stdout.toString().matchAll(/^n.*:(\d+)$/gm)].map((match) => Number(match[1]));
  return [...new Set(ports)].sort((a, b) => a - b);
}

/** Wraps a command in the sandbox. There is no way to run without it: a machine that has none refuses. */
export function sandboxedCommand(profilePath: string, args: readonly string[]): string[] {
  if (process.platform !== "darwin") {
    throw new ConductorError("policy_denied", "this runs only in a sandbox, and this system has none Conductor knows");
  }
  return ["/usr/bin/sandbox-exec", "-f", profilePath, ...args];
}
