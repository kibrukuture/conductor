import { ConductorError } from "#src/shared/core.ts";

/** Where a sandboxed program may read and write. Everything else of the owner's is closed to it. */
export interface SandboxSpec {
  readonly readPaths: readonly string[];
  readonly writePaths: readonly string[];
  /** Inside `writePaths`, but not to be changed: what Conductor itself reads or runs later. */
  readonly keptPaths: readonly string[];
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
    `(allow file-write* ${subpaths(spec.writePaths)})`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/ptmx") (literal "/dev/dtracehelper") (regex #"^/dev/ttys[0-9]+$"))',
    ...(spec.keptPaths.length > 0 ? [`(deny file-write* ${subpaths(spec.keptPaths)})`] : []),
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
    throw new ConductorError(
      "policy_denied",
      "the agent runs only in a sandbox, and this system has none Conductor knows",
    );
  }
  return ["/usr/bin/sandbox-exec", "-f", profilePath, ...args];
}
