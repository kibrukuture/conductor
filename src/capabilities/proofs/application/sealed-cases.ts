import {
  createCipheriv,
  createDecipheriv,
  generateKeyPairSync,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type Proof, type ProofCase, readProof } from "#src/capabilities/proofs/domain/proof.ts";
import { ConductorError, parseJson } from "#src/shared/core.ts";
import { gitText } from "#src/shared/git.ts";
import { stateHome, workspaceKey } from "#src/shared/state-dir.ts";

/**
 * Cases whoever mends the code can't read. Anyone can close them with the key that lies in the
 * project; only the key outside it opens them. So code that knows the visible
 * answers by heart is found out.
 */
const sealedSchema = z.object({ key: z.string(), start: z.string(), check: z.string(), text: z.string() });
const CIPHER = "aes-256-gcm";

/** The private half, outside every project. A machine that judges for others gets it through its environment. */
function keyPathOf(root: string): string {
  const shared = gitText(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]) ?? root;
  return join(stateHome(), "seals", `${workspaceKey(dirname(shared))}.pem`);
}

export function openingKey(root: string): string | null {
  const given = process.env["CONDUCTOR_SEAL_KEY"];
  if (given) return given;
  const path = keyPathOf(root);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/** Makes the pair and keeps the private half. Returns the half that lies in the project. */
export function makeSealKeys(root: string): string {
  const path = keyPathOf(root);
  if (existsSync(path))
    throw new ConductorError("conflict", `proofs/seal.pub is gone, and its other half is at ${path}`);
  const pair = generateKeyPairSync("rsa", {
    modulusLength: 3072,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, pair.privateKey, { mode: 0o600 });
  return pair.publicKey;
}

export function sealCases(cases: readonly ProofCase[], publicKey: string): string {
  const key = randomBytes(32);
  const start = randomBytes(12);
  const cipher = createCipheriv(CIPHER, key, start);
  const text = Buffer.concat([cipher.update(JSON.stringify(cases), "utf8"), cipher.final()]).toString("base64");
  const sealed = {
    key: publicEncrypt(publicKey, key).toString("base64"),
    start: start.toString("base64"),
    check: cipher.getAuthTag().toString("base64"),
    text,
  };
  return `${JSON.stringify(sealed)}\n`;
}

/** The sealed cases, or null when this key does not open them. */
export function openCases(sealedText: string, privateKey: string, proof: Proof): readonly ProofCase[] | null {
  const sealed = sealedSchema.safeParse(parseJson(sealedText));
  if (!sealed.success) return null;
  const bytesOf = (text: string) => Buffer.from(text, "base64");
  try {
    const key = privateDecrypt(privateKey, bytesOf(sealed.data.key));
    const decipher = createDecipheriv(CIPHER, key, bytesOf(sealed.data.start));
    decipher.setAuthTag(bytesOf(sealed.data.check));
    const text = Buffer.concat([decipher.update(bytesOf(sealed.data.text)), decipher.final()]).toString("utf8");
    return readProof({ ...proof, cases: parseJson(text) })?.cases ?? null;
  } catch {
    // Another key, or a file that was changed by hand: both mean that it can't be opened.
    return null;
  }
}
