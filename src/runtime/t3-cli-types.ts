

export interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type CliRunner = (args: string[]) => Promise<CliResult>;

export const bunCliRunner: CliRunner = async (args) => {
  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
};

export interface T3CliOptions {
  /** Path inside the T3 project. */
  projectPath: string;
  bin?: string;
  baseDir?: string;
  provider?: string;
  model?: string;
  runner?: CliRunner;
  now?: () => number;
}

export interface PendingTurn {
  idempotencyKey: string;
  asked: boolean;
  baselineRunId?: string;
}
