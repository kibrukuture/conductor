import { StringDecoder } from "node:string_decoder";

/** What a key sends is turned into a name here, so nothing else knows a terminal's codes. */
export type KeyName =
  | "enter"
  | "newline"
  | "escape"
  | "tab"
  | "backspace"
  | "delete"
  | "left"
  | "right"
  | "up"
  | "down"
  | "home"
  | "end"
  | "page-up"
  | "page-down"
  | "word-left"
  | "word-right"
  | "delete-word"
  | "delete-line"
  | "wheel-up"
  | "wheel-down"
  | "ctrl-c"
  | "ctrl-d"
  | "ctrl-l"
  | "ctrl-v";

export type KeyEvent =
  | { readonly kind: "key"; readonly name: KeyName }
  | { readonly kind: "text" | "paste"; readonly text: string };

const ESCAPE_CODE = "\u001b";
const PASTE_PREFIX = `${ESCAPE_CODE}[200~`;
const PASTE_SUFFIX = `${ESCAPE_CODE}[201~`;

const CONTROL_KEYS: Readonly<Record<string, KeyName>> = {
  "\r": "enter",
  "\n": "newline",
  "\t": "tab",
  "\u007f": "backspace",
  "\b": "backspace",
  "\u0001": "home",
  "\u0002": "left",
  "\u0003": "ctrl-c",
  "\u0004": "ctrl-d",
  "\u0005": "end",
  "\u0006": "right",
  "\u000c": "ctrl-l",
  "\u0015": "delete-line",
  "\u0016": "ctrl-v",
  "\u0017": "delete-word",
};

const ESCAPE_KEYS: Readonly<Record<string, KeyName>> = {
  "[A": "up",
  "[B": "down",
  "[C": "right",
  "[D": "left",
  OA: "up",
  OB: "down",
  OC: "right",
  OD: "left",
  "[H": "home",
  "[F": "end",
  OH: "home",
  OF: "end",
  "[1~": "home",
  "[4~": "end",
  "[3~": "delete",
  "[5~": "page-up",
  "[6~": "page-down",
  "[1;2A": "page-up",
  "[1;2B": "page-down",
  "[1;3C": "word-right",
  "[1;3D": "word-left",
  "[1;5C": "word-right",
  "[1;5D": "word-left",
  "[13;2u": "newline",
  "[27;2;13~": "newline",
  b: "word-left",
  f: "word-right",
  "\r": "newline",
  "\u007f": "delete-word",
};

const MAX_CODE_SIZE = 32;
const WHEEL_UP_CODE = 64;
const WHEEL_DOWN_CODE = 65;

/** Keeps what a chunk cut in half, such as a long paste or a letter of several bytes. */
export class KeyDecoder {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";

  push(chunk: Uint8Array): KeyEvent[] {
    this.buffer += this.decoder.write(Buffer.from(chunk));
    const events: KeyEvent[] = [];
    while (this.buffer) {
      const size = this.readNext(events);
      if (size === 0) break;
      this.buffer = this.buffer.slice(size);
    }
    return events;
  }

  /** Adds what the buffer starts with and says how long it was. Zero means the rest is still to come. */
  private readNext(events: KeyEvent[]): number {
    const { buffer } = this;
    if (buffer.startsWith(PASTE_PREFIX)) {
      const suffixOffset = buffer.indexOf(PASTE_SUFFIX);
      if (suffixOffset < 0) return 0;
      const text = buffer.slice(PASTE_PREFIX.length, suffixOffset).replace(/\r\n?/g, "\n");
      events.push({ kind: "paste", text });
      return suffixOffset + PASTE_SUFFIX.length;
    }
    if (buffer.startsWith(ESCAPE_CODE)) return readEscape(buffer, events);
    const name = CONTROL_KEYS[buffer.charAt(0)];
    if (name) {
      events.push({ kind: "key", name });
      return 1;
    }
    const text = /^[^\p{Cc}]+/u.exec(buffer)?.[0];
    if (!text) return 1;
    events.push({ kind: "text", text });
    return text.length;
  }
}

function readEscape(buffer: string, events: KeyEvent[]): number {
  const code = /^(?:\[[0-?]*[ -/]*[@-~]|O[A-H]|[bf\r\u007f])/u.exec(buffer.slice(1))?.[0];
  const isPending = /^\[[0-?]*[ -/]*$/.test(buffer.slice(1)) && buffer.length <= MAX_CODE_SIZE;
  if (!code && isPending) return 0;
  // A key sends its whole code at once, so an escape with nothing known behind it is the Escape key.
  if (!code) {
    events.push({ kind: "key", name: "escape" });
    return 1;
  }
  const wheelCode = /^\[<(\d+);\d+;\d+M$/.exec(code)?.[1];
  const wheelNames: Readonly<Record<number, KeyName>> = {
    [WHEEL_UP_CODE]: "wheel-up",
    [WHEEL_DOWN_CODE]: "wheel-down",
  };
  const name = wheelCode ? wheelNames[Number(wheelCode)] : ESCAPE_KEYS[code];
  if (name) events.push({ kind: "key", name });
  return code.length + 1;
}
