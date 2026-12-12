import { z } from "zod";

export interface EvidenceCommandSpec {
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  /** Record this command with asciinema and keep the cast and clip. */
  readonly record?: boolean;
}

const streamSchema = z
  .object({ path: z.string(), sha256: z.string(), bytes: z.number(), truncated: z.boolean() })
  .readonly();

const commandRunSchema = z
  .object({
    command: z.string(),
    cwd: z.string(),
    exitCode: z.number().nullable(),
    hasTimedOut: z.boolean(),
    durationMs: z.number(),
    stdout: streamSchema,
    stderr: streamSchema,
    metaPath: z.string(),
  })
  .readonly();

const artifactSchema = z.object({ path: z.string(), sha256: z.string(), bytes: z.number() }).readonly();

const terminalSchema = z
  .object({
    command: z.string(),
    durationMs: z.number(),
    events: z.number(),
    exitCode: z.number().nullable(),
    cast: artifactSchema,
    gif: artifactSchema,
    video: artifactSchema,
  })
  .readonly();

/** The manifest as it is written to disk, and the only way it is read back. */
export const evidenceManifestSchema = z
  .object({
    version: z.literal(1),
    generatedAt: z.string(),
    stepId: z.string().nullable(),
    runId: z.string().nullable(),
    commit: z.string().nullable(),
    tools: z.record(z.string(), z.string().nullable()).readonly(),
    environment: z.record(z.string(), z.string()).readonly(),
    commands: z.array(commandRunSchema).readonly(),
    artifacts: z.array(artifactSchema).readonly(),
    /** Casts recorded from command criteria that declared record: true. */
    terminal: z.array(terminalSchema).readonly().exactOptional(),
  })
  .readonly();

export type EvidenceStream = z.infer<typeof streamSchema>;
export type EvidenceCommandResult = z.infer<typeof commandRunSchema>;
export type EvidenceArtifact = z.infer<typeof artifactSchema>;
export type EvidenceTerminal = z.infer<typeof terminalSchema>;
export type EvidenceManifest = z.infer<typeof evidenceManifestSchema>;

export interface EvidenceBundle {
  readonly directory: string;
  readonly manifestPath: string;
  readonly manifestHash: string;
  readonly manifest: EvidenceManifest;
}

export interface EvidenceOptions {
  readonly outputRoot: string;
  readonly stepId?: string;
  readonly runId?: string;
  readonly commands: readonly EvidenceCommandSpec[];
  readonly artifacts?: readonly string[];
  readonly environmentKeys?: readonly string[];
  readonly maxOutputBytes?: number;
  readonly now?: number;
  readonly cwd?: string;
}
