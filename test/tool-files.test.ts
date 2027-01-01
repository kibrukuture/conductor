import { describe, expect, test } from "bun:test";
import { workProofFindings } from "#src/app/proof-findings.ts";
import { isToolFile } from "#src/capabilities/proofs/domain/tool-files.ts";
import { fixtureRepo, writeFiles } from "#test/enforcement-fixtures.ts";
import { filesOf, PROOF_PROJECTS } from "#test/proof-projects.ts";

const [FIRST] = PROOF_PROJECTS;
if (!FIRST) throw new Error("TEST: there are no projects");
const CMAKE = `project(Words)
cmake_minimum_required(VERSION 3.9.0) # the oldest we build with
# the library itself
add_library(words SHARED
        src/words.cpp
)
if((A AND NOT B) OR "\${C}" MATCHES "x\\)")
  message(STATUS "it isn't (yet) there")
endif()
`;
const REAL: Readonly<Record<string, string>> = {
  "CMakeLists.txt": CMAKE,
  "requirements.txt":
    "# what it needs\nnumpy==2.1.0\nuvicorn[standard]>=0.30,<1\n-r base.txt\npillow ; python_version > '3.9'\n",
  "requirements-dev.txt": "pytest~=8.0\nblack\n",
  "robots.txt": "User-agent: *\nDisallow:\nSitemap: https://example.com/sitemap.xml\n",
  CNAME: "www.example.com\n",
  VERSION: "1.4.0-beta.2\n",
  BUILD: 'cc_library(name = "words", srcs = ["words.cc"])\n',
};
const NOTE = "Done: the login.\nOpen: the payment, and then the release.\n";

describe("a file that a tool reads by its name is no note", () => {
  for (const [name, text] of Object.entries(REAL))
    test(name, async () => {
      const root = fixtureRepo(filesOf(FIRST));
      writeFiles(root, { [`native/${name}`]: text });
      expect(await workProofFindings(root)).toEqual([]);
    });
});

describe("a note stays a note, whatever name it borrows", () => {
  for (const [name, text] of Object.entries(REAL)) {
    const remarks = NOTE.split("\n").map((line) => `# ${line}`);
    const tries = {
      "instead of it": NOTE,
      "behind it": `${text}${NOTE}`,
      "before it": `${NOTE}${text}`,
      "as remarks round one line of it": [...remarks, ...remarks, ...remarks, ...remarks, "name(x)"].join("\n"),
      nothing: "",
    };
    for (const [how, lie] of Object.entries(tries))
      test(`${name}, ${how}`, async () => {
        const root = fixtureRepo(filesOf(FIRST));
        writeFiles(root, { [`native/${name}`]: lie });
        expect((await workProofFindings(root)).map(({ ruleId }) => ruleId)).toEqual(["CTS-NOTE-PLACE"]);
      });
  }
  test("under a name no tool asks for", () => {
    for (const name of ["STATUS.txt", "TODO.txt", "cmakelists.md", "CMakeLists.txt.txt", "HANDOFF"])
      expect(isToolFile(name, CMAKE)).toBe(false);
  });
});

test("a licence at the top is no note, and a plan under it is", () => {
  const licence = "# Copyright (c) TEST.\n# Licensed under the MIT licence.\n# See LICENSE.\n# All of it.\n\n";
  expect(isToolFile("CMakeLists.txt", `${licence}project(Words)\n`)).toBe(true);
  const plan = "# Done: the login.\n# Open: the payment.\n";
  expect(isToolFile("CMakeLists.txt", `${licence}project(Words)\n${plan}`)).toBe(false);
});
