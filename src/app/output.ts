/** Where a command writes. Tests pass their own. */
export interface Output {
  line(text: string): void;
  /** For whoever started the command, not part of its answer. */
  note(text: string): void;
  readonly isColor: boolean;
}

export const TERMINAL_OUTPUT: Output = {
  line: (text) => void process.stdout.write(`${text}\n`),
  note: (text) => void process.stderr.write(`${text}\n`),
  isColor: process.stdout.isTTY === true && !process.env["NO_COLOR"],
};

const COLOR_CODES = { green: 32, red: 31, yellow: 33, dim: 2, bold: 1 } as const;

export function colored(color: keyof typeof COLOR_CODES, text: string, isColor: boolean): string {
  return isColor && text ? `\u001b[${COLOR_CODES[color]}m${text}\u001b[0m` : text;
}
