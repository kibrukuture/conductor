/** What is refused, and what to do instead. The words go to an agent that has just said it is done. */
export const PROOF_RULES = {
  gone: {
    id: "CTS-PROOF-GONE",
    message: "this proof was there and is gone",
    fixRecipe:
      "Put it back. A proof stays for good, also when what it asks for works: it is what shows the next one that it still does. Only the owner lets one go, by merging it knowing that this check says no.",
  },
  changed: {
    id: "CTS-PROOF-CHANGED",
    message: "what this proof asks for was changed",
    fixRecipe:
      "Put the old cases back, word for word, and mend the code instead. You may add cases, and point `asks` at the new place when the function has moved.",
  },
  broke: {
    id: "CTS-PROOF-BROKE",
    message: "this was right before your change, and now it is wrong",
    fixRecipe: "Look at what your change did to this case and mend it there. Mending one thing may not spoil another.",
  },
  byHeart: {
    id: "CTS-PROOF-BY-HEART",
    message: "the code is right for the cases it can see, and wrong for others like them",
    fixRecipe:
      "It knows the answers and not the rule. Take the special cases out and write what is true for every input of that kind. The sealed cases are not shown to you.",
  },
  unsteady: {
    id: "CTS-PROOF-UNSTEADY",
    message: "the same question gets different answers",
    fixRecipe:
      "Find what it depends on besides its input: the time, chance, the order of things, a file that is there or not, or whether it is being looked at. Hand that in as a parameter.",
  },
  unreadable: {
    id: "CTS-PROOF-UNREADABLE",
    message: "this can't be read as a proof, so nobody would ever ask it",
    fixRecipe:
      'A proof is `proofs/<name>.json`: {"says": "what works then, in one line", "asks": "src/file.ts#function", "cases": [{"gives": [...], "wants": ...}]}. A function that throws gives {"throws": true}.',
  },
  weak: {
    id: "CTS-PROOF-WEAK",
    message: "this proof shows nothing",
    fixRecipe:
      "Give it five cases or more, one that is right today and three that are wrong, wanting at least two different answers, all of the kind the function really gives. Then `conduct seal <name>` hides some of them from whoever mends it.",
  },
  knowingWay: {
    id: "CTS-PROOF-WAY",
    message: "the way to the code knows the answer without the code",
    fixRecipe:
      "A file in `proofs/ways/` only prepares the question and hands on the answer. Take every condition and every known answer out of it.",
  },
  notePlace: {
    id: "CTS-NOTE-PLACE",
    message: "a note has no place here, because nobody can tell whether it is still true",
    fixRecipe:
      "What is broken is a proof in `proofs/`. What is wished for is a line in `WISHES.md`, and all that was thought about it may fill one page, `wishes/<name>.md`, that begins with `# ` and the first words of that line. Why something was decided goes into `decisions/<year>-<month>-<day>-<name>.md`. Where the work stands is worked out by `conduct next`, so nobody writes it down.",
  },
  wishGone: {
    id: "CTS-WISH-GONE",
    message: "a wish is gone, and nothing shows that it was built",
    fixRecipe:
      "Put the line, or its page, back as it was. When it is built, write a proof and name it at the end of the line, `- Read blood tests [blood-tests]`: once that holds, the wish is no longer shown, and the line may go.",
  },
} as const;

/** What an agent is told before it begins, made from the rules themselves. */
export function renderProofRules(): string {
  return [
    "",
    "What is done and what is open is never written down. It is asked: a proof in `proofs/` says what the code is given and what has to come, and `conduct next` shows what does not hold.",
    ...Object.values(PROOF_RULES).map(({ id, message, fixRecipe }) => `- ${id}: ${message}. ${fixRecipe}`),
  ].join("\n");
}
