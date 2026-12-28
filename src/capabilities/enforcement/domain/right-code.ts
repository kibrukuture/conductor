/** The same thing twice: the way that is refused, and the way that is not. */
export interface CodePair {
  readonly wrong: string;
  readonly right: string;
}

/**
 * Shown with a finding, because an example is understood faster than a sentence,
 * by people and by AI models alike. The tests judge every pair: the wrong side
 * breaks its rule and the right side breaks none.
 */
export const RIGHT_CODE: Readonly<Record<string, CodePair>> = {
  "CTS-AS": {
    wrong: "const port = input as number;",
    right: "const port = z.number().parse(input);",
  },
  "CTS-ANGLE": { wrong: "const port = <number>input;", right: "const port = z.number().parse(input);" },
  "CTS-NONNULL": {
    wrong: "const first = names[0]!;",
    right: 'const first = names[0];\nif (first === undefined) throw new Error("there is no name");',
  },
  "CTS-ANY": {
    wrong: "function read(input: any): string { return input.name; }",
    right: "function read(input: unknown): string { return personSchema.parse(input).name; }",
  },
  "CTS-ANY-LEAK": {
    wrong: "const person: Person = JSON.parse(text);",
    right: "const person = personSchema.parse(JSON.parse(text));",
  },
  "CTS-PREDICATE": {
    wrong: 'function isPerson(input: unknown): input is Person { return typeof input === "object"; }',
    right: "const person = personSchema.safeParse(input);\nif (person.success) greet(person.data);",
  },
  "CTS-RETURN-GENERIC": {
    wrong: "function load<T>(text: string): T { return JSON.parse(text); }",
    right: "function load<T>(text: string, schema: z.ZodType<T>): T { return schema.parse(JSON.parse(text)); }",
  },
  "CTS-VAGUE-TYPE": {
    wrong: "function run(work: Function): void { work(); }",
    right: "function run(work: () => void): void { work(); }",
  },
  "CTS-EMPTY-CATCH": {
    wrong: "try { save(); } catch {}",
    right: 'try { save(); } catch (error) { throw new Error("the order was not saved", { cause: error }); }',
  },
  "CTS-FORGOTTEN-PROMISE": {
    wrong: "ids.forEach(async (id) => { await send(id); });",
    right: "await Promise.all(ids.map((id) => send(id)));",
  },
  "CTS-NUMBER-CONDITION": { wrong: "const limit = wanted || 3;", right: "const limit = wanted ?? 3;" },
  "CTS-CHANGED-INPUT": {
    wrong: "return prices.sort(byPrice)[0];",
    right: "return prices.toSorted(byPrice)[0];",
  },
  "CTS-OBJECT-TEXT": {
    wrong: "const text = `Paid ${price}`;",
    right: "const text = `Paid ${price.cents} ${price.currency}`;",
  },
  "CTS-OPEN-SWITCH": {
    wrong: 'switch (state) { case "open": return 1; }',
    right: 'switch (state) { case "open": return 1; case "closed": return 0; }',
  },
  "CTS-TEST-NO-COMPARISON": {
    wrong: 'test("adds", () => { add(1, 2); });',
    right: 'test("adds", () => { expect(add(1, 2)).toBe(3); });',
  },
  "CTS-TEST-EMPTY": {
    wrong: 'test("adds", () => { expect(true).toBe(true); });',
    right: 'test("adds", () => { expect(add(1, 2)).toBe(3); });',
  },
  "CTS-TEST-BLIND": {
    wrong: "// `age >= 18` was tried with 40 alone\nexpect(isAdult(40)).toBe(true);",
    right: "expect(isAdult(18)).toBe(true);\nexpect(isAdult(17)).toBe(false);",
  },
  "CTS-THROW": { wrong: 'throw "no order";', right: 'throw new Error("no order");' },
  "CTS-MODULE-STATE": {
    wrong: "let count = 0;\nexport function next(): number { count += 1; return count; }",
    right: "export class Counter {\n  private count = 0;\n  next(): number { this.count += 1; return this.count; }\n}",
  },
  "CTS-IDLE-LINE": { wrong: "close;", right: "close();" },
  "CTS-EMPTY-NAME": { wrong: "const data = readOrders();", right: "const orders = readOrders();" },
  "CTS-QUESTION-NAME": { wrong: "const open = door.width > 0;", right: "const isOpen = door.width > 0;" },
  "CTS-UNIT-NAME": { wrong: "const timeout = 5000;", right: "const timeoutMs = 5000;" },
  "CTS-LIST-NAME": { wrong: "function pay(order: Order[]): void {}", right: "function pay(orders: Order[]): void {}" },
  "CTS-SECRET": { wrong: 'const key = "the key itself";', right: 'const key = process.env["PAYMENT_KEY"];' },
};

/** What to do about the type errors that come up most, in words that fit the error. */
export const TYPE_ERROR_FIXES: Readonly<Record<number, string>> = {
  2304: "This name exists nowhere the app runs. Import it, or use what this kind of app really has: a server has no `document`, a phone has no `window` and no `Bun`.",
  2307: "The path or the package is not there. Files of the project are imported as `#src/...`; a package has to be in package.json.",
  2322: "The two types are different. Change whichever is wrong at its source; never assert one into the other.",
  2339: "The type does not have this. Check the spelling, or narrow a union first with `in`, `typeof` or its kind.",
  2345: "The function wants something else. Hand over what it asks for, or change its parameter if that is what is wrong.",
  2375: "With exact optional fields, `undefined` is not the same as missing. Leave the field out: `...(size === undefined ? {} : { size })`.",
  2379: "With exact optional fields, `undefined` is not the same as missing. Leave the field out: `...(size === undefined ? {} : { size })`.",
  2532: "It can be undefined here. Decide in code what happens then: return early, throw a named error, or use `??`.",
  2554: "The number of arguments does not fit. Look at the function: it was changed, or one is missing here.",
  2584: "This name exists only in a browser. Code that runs elsewhere has to get what it needs handed in.",
  2741: "A field is missing. Add it here, or make it optional where the type is written if it really can be missing.",
  2868: "This name exists only in Bun. Code of a phone app or a page has to get what it needs handed in.",
  4111: 'This field comes from a list of unknown names. Write `record["name"]`, and handle that it can be missing.',
  6133: "Nothing uses it. Delete it, or use it where it was meant to be used.",
  6192: "Nothing uses these imports. Delete the line.",
  7006: "Write down the type of this parameter.",
  18046: "Its type is unknown. Narrow it with `typeof` or `instanceof`, or decode it with a schema.",
  18047: "It can be null here. Decide in code what happens then: return early, throw a named error, or use `??`.",
  18048: "It can be undefined here. Decide in code what happens then: return early, throw a named error, or use `??`.",
};
