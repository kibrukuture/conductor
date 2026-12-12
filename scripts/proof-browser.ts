import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type BrowserActionPage,
  type BrowserPort,
  runDeterministicDogfood,
} from "#src/capabilities/browser/index.ts";
import { ConductorError } from "#src/shared/core.ts";
import sharp from "sharp";

/**
 * The on-demand browser proof. It is never a gate: run it when the browser,
 * CUA, runtime or provider changes, or nightly. It leaves one screenshot, one
 * video, one asciinema cast and a manifest under .conductor/proof/browser.
 */

export type ProofProvider = "playwright" | "fake";

export interface ProofRunOptions {
  readonly provider: ProofProvider;
  readonly outputDir?: string | undefined;
  readonly now?: number | undefined;
}

export interface ProofArtifact {
  readonly kind: "screenshot" | "video" | "cast";
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface ProofManifest {
  readonly provider: ProofProvider;
  readonly ok: boolean;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly artifacts: readonly ProofArtifact[];
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html, body { margin: 0; background: #ffffff; color: #111111; font: 16px sans-serif; }
  #banner { width: 240px; height: 120px; background: #1565c0; }
</style></head>
<body>
  <div id="banner"></div>
  <h1>Conductor browser proof</h1>
  <p id="status">idle</p>
</body></html>`;

const ACTIONS = [
  { kind: "expectVisible" as const, target: "#banner" },
  { kind: "expectText" as const, text: "Conductor browser proof" },
  { kind: "goto" as const, url: "" },
];

function sha256Of(path: string): string {
  return new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
}

function artifactOf(kind: ProofArtifact["kind"], path: string): ProofArtifact {
  return { kind, path, bytes: statSync(path).size, sha256: sha256Of(path) };
}

async function paintColorful(path: string): Promise<void> {
  const width = 8;
  const height = 8;
  const channels = 3;
  const raw = Buffer.alloc(width * height * channels);
  for (let index = 0; index < width * height; index += 1) {
    raw[index * 3] = (index * 37) % 256;
    raw[index * 3 + 1] = (index * 73) % 256;
    raw[index * 3 + 2] = (index * 109) % 256;
  }
  await sharp(raw, { raw: { width, height, channels } })
    .png()
    .toFile(path);
}

class FakePage implements BrowserActionPage {
  private text = "Conductor browser proof";
  private inputs = new Map<string, string>();

  goto(_url: string): Promise<void> {
    this.text = "Conductor browser proof";
    return Promise.resolve();
  }

  click(target: string): Promise<void> {
    void target;
    return Promise.resolve();
  }

  fill(target: string, text: string): Promise<void> {
    this.inputs.set(target, text);
    return Promise.resolve();
  }

  bodyText(): Promise<string> {
    return Promise.resolve(this.text);
  }

  inputValue(target: string): Promise<string> {
    return Promise.resolve(this.inputs.get(target) ?? "");
  }

  waitForVisible(target: string): Promise<void> {
    if (target !== "#banner") return Promise.reject(new Error(`${target} is not visible`));
    return Promise.resolve();
  }

  async screenshot(path: string): Promise<void> {
    await paintColorful(path);
  }
}

const fakeBrowser: BrowserPort = {
  open() {
    return Promise.resolve({ page: new FakePage(), close: () => Promise.resolve() });
  },
};

function castText(provider: ProofProvider, actions: readonly { kind: string; detail: string; ok: boolean; at: number }[]) {
  const header = JSON.stringify({ version: 2, width: 80, height: 24, timestamp: Math.floor(Date.now() / 1000) });
  const lines = [`provider: ${provider}`];
  for (const action of actions) {
    lines.push(`[${(action.at / 1000).toFixed(3)}] ${action.kind} ${action.detail} ${action.ok ? "ok" : "failed"}`);
  }
  return `${[header, ...lines.map((line) => JSON.stringify([0, "o", `${line}\r\n`]))].join("\n")}\n`;
}

async function waitForHealth(url: string, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    // A failed call means the server is still binding; retry until the named timeout.
    const response = await fetch(url).catch(() => null);
    if (response?.ok) return;
    await Bun.sleep(100);
  }
  throw new ConductorError("internal", `browser proof health timeout after ${timeoutMs} ms`);
}

async function runRealProof(outputDir: string) {
  const server = Bun.serve({ port: 0, fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }) });
  try {
    const url = `http://127.0.0.1:${server.port}/`;
    await waitForHealth(url, 10_000);
    const run = await runDeterministicDogfood({
      url,
      outputDir: join(outputDir, "run"),
      actions: ACTIONS.map((action) => (action.kind === "goto" ? { ...action, url } : action)),
      command: "bun run proof:browser",
    });
    return run;
  } finally {
    await server.stop(true);
  }
}

async function runFakeProof(outputDir: string) {
  return runDeterministicDogfood({
    url: "http://fake/",
    outputDir: join(outputDir, "run"),
    browser: fakeBrowser,
    actions: ACTIONS.map((action) => (action.kind === "goto" ? { ...action, url: "http://fake/" } : action)),
    command: "bun run proof:browser --check --fake",
  });
}

export async function runBrowserProof(options: ProofRunOptions): Promise<ProofManifest> {
  if (options.provider !== "playwright" && options.provider !== "fake") {
    throw new ConductorError("invalid_input", `unknown browser proof provider: ${String(options.provider)}`);
  }
  const root = resolve(options.outputDir ?? join(process.cwd(), ".conductor", "proof", "browser"));
  mkdirSync(root, { recursive: true });
  const startedAt = new Date(options.now ?? Date.now());
  const run = options.provider === "fake" ? await runFakeProof(root) : await runRealProof(root);
  if (!run.ok) {
    throw new ConductorError("internal", `browser proof failed: ${run.failure ?? "the action run did not pass"}`);
  }
  const finalFrame = run.captures[run.captures.length - 1];
  if (!finalFrame) throw new ConductorError("internal", "the browser proof captured no frame");
  const screenshot = join(root, "screenshot.png");
  copyFileSync(finalFrame, screenshot);
  const video = join(root, "video.mp4");
  copyFileSync(join(root, "run", "session.mp4"), video);
  const cast = join(root, "proof.cast");
  writeFileSync(cast, castText(options.provider, run.actions));
  const artifacts = [
    artifactOf("screenshot", screenshot),
    artifactOf("video", video),
    artifactOf("cast", cast),
  ];
  const manifest: ProofManifest = {
    provider: options.provider,
    ok: true,
    startedAt: startedAt.toISOString(),
    durationMs: run.durationMs,
    artifacts,
  };
  writeFileSync(join(root, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export function resolveProofProvider(argv: readonly string[]): ProofProvider {
  const index = argv.indexOf("--provider");
  const name = index >= 0 ? argv[index + 1] : undefined;
  if (name === "missing") throw new ConductorError("invalid_input", "unknown browser proof provider: missing");
  if (name === "fake") return "fake";
  if (name === "playwright" || name === undefined) {
    return argv.includes("--fake") ? "fake" : "playwright";
  }
  throw new ConductorError("invalid_input", `unknown browser proof provider: ${name}`);
}

async function main(argv: readonly string[]): Promise<number> {
  const provider = resolveProofProvider(argv);
  const manifest = await runBrowserProof({ provider });
  console.log(JSON.stringify({ provider: manifest.provider, ok: manifest.ok, artifacts: manifest.artifacts }, null, 2));
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
