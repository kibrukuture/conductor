import { dirname } from "node:path";
import { AGENT_SETUP_DIRS, AGENT_SETUP_FILES } from "#src/shared/agent-setup.ts";
import { ConductorError } from "#src/shared/core.ts";

/** Where programs are found: the folder Bun runs from, and the system's own. */
export const PROGRAM_PATHS: readonly string[] = [
  // A Conductor that is one file is its own Bun, and has no folder of programs around it.
  ...(Bun.isStandaloneExecutable ? [] : [dirname(process.execPath)]),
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
  readonly writePaths: readonly string[];
  /** Folders whose names may be listed, and nothing in them opened. Bun finds a package by looking through the folder it is installed in. */
  readonly listedPaths?: readonly string[];
  /** Inside `writePaths`, but not to be changed: what Conductor itself reads or runs later. */
  readonly keptPaths: readonly string[];
  /** Folders whose agent-instruction files stay closed. Set for an agent; a test may read what it likes. */
  readonly closeInstructionsIn?: readonly string[];
  /** Folders where files that hold keys stay closed. */
  readonly closeKeysIn: readonly string[];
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

/** Matches a name in any case: this file system opens `Agents.MD` too. */
function anyCase(name: string): string {
  return name.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`).replaceAll(".", "[.]");
}

function instructionRules(projectPath: string): string[] {
  const files = AGENT_SETUP_FILES.map(anyCase).join("|");
  const dirs = AGENT_SETUP_DIRS.map(anyCase).join("|");
  const names = `(require-any (regex #"/(${files})$") (regex #"/(${dirs})(/|$)"))`;
  const matches = `(require-all (subpath ${quoted(projectPath)}) ${names} (require-not (regex #"/node_modules/")))`;
  return [`(deny file-read-data ${matches})`, `(deny file-write* ${matches})`];
}

/** Files that hold keys, by the names every tool gives them. The file system opens `.ENV` too. */
const KEY_FILE_PATTERNS: readonly string[] = [
  "/[.][eE][nN][vV]([.][^/]*)?$",
  "/[.](dev[.]vars|envrc|netrc|npmrc|pypirc|pgpass|git-credentials)$",
  "/id_[a-z0-9]+$",
  "[.](pem|key|p8|p12|pfx|jks|keystore|keychain-db|mobileprovision)$",
  "/([^/]*[-_])?(credentials|service[-_]?account|client[-_]secret|secrets?)([-_.][^/]*)?[.](json|ya?ml|toml)$",
];
/** Written to be read: the example next to the real file, and what packages bring along. */
const OPEN_FILE_PATTERNS: readonly string[] = ["[.](example|sample|template)$", "/node_modules/"];

const KEY_FILES = KEY_FILE_PATTERNS.map((pattern) => new RegExp(pattern));
const OPEN_FILES = OPEN_FILE_PATTERNS.map((pattern) => new RegExp(pattern));

/** Whether a file, by its full path, is one that holds keys. */
export function isKeyFile(path: string): boolean {
  return KEY_FILES.some((pattern) => pattern.test(path)) && !OPEN_FILES.some((pattern) => pattern.test(path));
}

/** A file with keys stays where it is: under another name, or as a second link, it would be open. */
function keyRules(path: string): string[] {
  const names = `(require-any ${KEY_FILE_PATTERNS.map((pattern) => `(regex #"${pattern}")`).join(" ")})`;
  const open = OPEN_FILE_PATTERNS.map((pattern) => `(require-not (regex #"${pattern}"))`).join(" ");
  const matches = `(require-all (subpath ${quoted(path)}) ${names} ${open})`;
  return [`(deny file-read-data ${matches})`, `(deny file-write-unlink file-link ${matches})`];
}

/**
 * A rule holds for a path, so whoever renames a folder above a kept path takes
 * the rule off it. The writable folders on the way to it cannot be moved.
 */
function holdFoldersAbove(keptPath: string, writePaths: readonly string[]): string[] {
  const rules: string[] = [];
  for (let path = dirname(keptPath); path !== dirname(path); path = dirname(path)) {
    if (writePaths.some((writePath) => path === writePath || path.startsWith(`${writePath}/`))) {
      rules.push(`(deny file-write-unlink (literal ${quoted(path)}))`);
    }
  }
  return rules;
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
    ...(spec.listedPaths ?? []).map((path) => `(allow file-read-data (literal ${quoted(path)}))`),
    `(allow file-write* ${subpaths(spec.writePaths)})`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/ptmx") (literal "/dev/dtracehelper") (regex #"^/dev/ttys[0-9]+$"))',
    ...(spec.keptPaths.length > 0 ? [`(deny file-write* ${subpaths(spec.keptPaths)})`] : []),
    ...spec.keptPaths.flatMap((path) => holdFoldersAbove(path, spec.writePaths)),
    ...(spec.closeInstructionsIn ?? []).flatMap(instructionRules),
    ...spec.closeKeysIn.flatMap(keyRules),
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
    throw new ConductorError("conflict", "this runs only in a sandbox, and this system has none Conductor knows");
  }
  return ["/usr/bin/sandbox-exec", "-f", profilePath, ...args];
}
