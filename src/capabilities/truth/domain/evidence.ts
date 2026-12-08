export interface EvidenceCommandSpec {
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutMs?: number;
  /** Record this command with asciinema and keep the cast and clip. */
  readonly record?: boolean;
}

export interface EvidenceStream {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly truncated: boolean;
}

export interface EvidenceCommandResult {
  readonly command: string;
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly hasTimedOut: boolean;
  readonly durationMs: number;
  readonly stdout: EvidenceStream;
  readonly stderr: EvidenceStream;
  readonly metaPath: string;
}

export interface EvidenceArtifact {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface EvidenceTerminal {
  readonly command: string;
  readonly durationMs: number;
  readonly events: number;
  readonly exitCode: number | null;
  readonly cast: EvidenceArtifact;
  readonly gif: EvidenceArtifact;
  readonly video: EvidenceArtifact;
}

export interface EvidenceManifest {
  readonly version: 1;
  readonly generatedAt: string;
  readonly stepId: string | null;
  readonly runId: string | null;
  readonly commit: string | null;
  readonly tools: Readonly<Record<string, string | null>>;
  readonly environment: Readonly<Record<string, string>>;
  readonly commands: readonly EvidenceCommandResult[];
  readonly artifacts: readonly EvidenceArtifact[];
  /** Casts recorded from command criteria that declared record: true. */
  readonly terminal?: readonly EvidenceTerminal[];
}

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
