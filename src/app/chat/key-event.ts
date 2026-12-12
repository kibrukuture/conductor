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
  | { readonly kind: "text" | "paste"; readonly text: string }
  /** The left button; the place is counted from zero. */
  | {
      readonly kind: "mouse";
      readonly phase: "press" | "drag" | "release";
      readonly y: number;
      readonly x: number;
    };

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
const BUTTON_CODE = 0;
const DRAG_CODE = 32;

/** Keeps what a chunk cut in half, such as a long paste or a letter of several bytes. */
export class KeyDecoder {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";

  push(chunk: Uint8Array): KeyEvent[] {
    this.buffer += this.decoder.write(Buffer.from(chunk));
    const events: KeyEvent[] = [];
    while (this.buffer) {
      const { size, event } = readNext(this.buffer);
      if (size === 0) break;
      if (event) events.push(event);
      this.buffer = this.buffer.slice(size);
    }
    return events;
  }
}

/** What the buffer starts with and how long that was. A size of zero means the rest is still to come. */
interface NextKey {
  readonly size: number;
  readonly event?: KeyEvent;
}

function readNext(buffer: string): NextKey {
  if (buffer.startsWith(PASTE_PREFIX)) {
    const suffixOffset = buffer.indexOf(PASTE_SUFFIX);
    if (suffixOffset < 0) return { size: 0 };
    const text = buffer.slice(PASTE_PREFIX.length, suffixOffset).replace(/\r\n?/g, "\n");
    return { size: suffixOffset + PASTE_SUFFIX.length, event: { kind: "paste", text } };
  }
  if (buffer.startsWith(ESCAPE_CODE)) return readEscape(buffer);
  const name = CONTROL_KEYS[buffer.charAt(0)];
  if (name) return { size: 1, event: { kind: "key", name } };
  const text = /^[^\p{Cc}]+/u.exec(buffer)?.[0];
  return text ? { size: text.length, event: { kind: "text", text } } : { size: 1 };
}

function readEscape(buffer: string): NextKey {
  const code = /^(?:\[[0-?]*[ -/]*[@-~]|O[A-H]|[bf\r\u007f])/u.exec(buffer.slice(1))?.[0];
  const isPending = /^\[[0-?]*[ -/]*$/.test(buffer.slice(1)) && buffer.length <= MAX_CODE_SIZE;
  if (!code && isPending) return { size: 0 };
  // A key sends its whole code at once, so an escape with nothing known behind it is the Escape key.
  if (!code) return { size: 1, event: { kind: "key", name: "escape" } };
  const size = code.length + 1;
  const mouseMatch = /^\[<(\d+);(\d+);(\d+)([Mm])$/.exec(code);
  const buttonCode = mouseMatch ? Number(mouseMatch[1]) : null;
  if (mouseMatch && (buttonCode === BUTTON_CODE || buttonCode === DRAG_CODE)) {
    const heldPhase = buttonCode === DRAG_CODE ? "drag" : "press";
    const phase = mouseMatch[4] === "m" ? "release" : heldPhase;
    return { size, event: { kind: "mouse", phase, y: Number(mouseMatch[3]) - 1, x: Number(mouseMatch[2]) - 1 } };
  }
  const wheelNames: Readonly<Record<number, KeyName>> = {
    [WHEEL_UP_CODE]: "wheel-up",
    [WHEEL_DOWN_CODE]: "wheel-down",
  };
  const name = buttonCode !== null ? wheelNames[buttonCode] : ESCAPE_KEYS[code];
  return name ? { size, event: { kind: "key", name } } : { size };
}
