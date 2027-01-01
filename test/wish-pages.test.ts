import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { standingOf, standingText } from "#src/app/next-command.ts";
import { workProofFindings } from "#src/app/proof-findings.ts";
import { commitAll, fixtureRepo, writeFiles } from "#test/enforcement-fixtures.ts";
import { filesOf, PROOF_PROJECTS } from "#test/proof-projects.ts";

const [ALLERGY] = PROOF_PROJECTS;
if (!ALLERGY) throw new Error("TEST: there are no projects");
const PAGE = { "wishes/map.md": "# A map of shops\n\nShe turns it while she talks.\n" };
const rules = async (root: string): Promise<string[]> =>
  (await workProofFindings(root)).map(({ ruleId, file }) => `${ruleId} ${file}`);

test("a wish has one page, found from its line, and the page is no loose note", async () => {
  const root = fixtureRepo(filesOf(ALLERGY));
  writeFiles(root, PAGE);
  expect(await rules(root)).toEqual([]);
  commitAll(root, "the page");
  const said = standingText(await standingOf(root));
  expect(said).toContain("WISHED     A map of shops nearby [wishes/map.md]");
  expect(said).toContain("Read the one you are asked to build, whole, and no other.");
  expect(said).not.toContain("old notes");
  writeFiles(root, { "wishes/map.md": `${PAGE["wishes/map.md"]}Best in 3D.\n` });
  expect(await rules(root)).toEqual([]);
});

test("a page can't go or lose its heading while its wish stands", async () => {
  const root = fixtureRepo({ ...filesOf(ALLERGY), ...PAGE });
  rmSync(join(root, "wishes/map.md"));
  expect(await rules(root)).toEqual(["CTS-WISH-GONE wishes/map.md"]);
  writeFiles(root, { "wishes/map.md": "# All done\n" });
  expect((await rules(root)).toSorted()).toEqual(["CTS-NOTE-PLACE wishes/map.md", "CTS-WISH-GONE wishes/map.md"]);
});

test("no other note gets in by this door", async () => {
  const root = fixtureRepo({ ...filesOf(ALLERGY), ...PAGE });
  writeFiles(root, {
    "wishes/status.md": "# Everything is done\n",
    "wishes/second.md": "# A map of shops\n\nA second one.\n",
    "wishes/bare.md": "A map of shops\n",
    "wishes/deep/map.md": "# Read blood tests\n",
    "plan/wishes/blood.md": "# Read blood tests\n",
  });
  expect((await rules(root)).toSorted()).toEqual([
    "CTS-NOTE-PLACE plan/wishes/blood.md",
    "CTS-NOTE-PLACE wishes/bare.md",
    "CTS-NOTE-PLACE wishes/deep/map.md",
    "CTS-NOTE-PLACE wishes/second.md",
    "CTS-NOTE-PLACE wishes/status.md",
  ]);
});
