import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  acquireStewardLease,
  readStewardState,
  releaseStewardLease,
  renewStewardLease,
} from "#src/capabilities/steward/application/state.ts";
import { openDatabase } from "#src/shared/db.ts";

const NOW = 1_700_000_000_000;

function seed(db: Database): void {
  db.query("INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES ('ws','ws','/tmp',?,?)").run(
    NOW,
    NOW,
  );
  db.query(
    "INSERT INTO sessions (id, workspace_id, runtime, runtime_session_id, created_at, updated_at) VALUES ('se','ws','opencode','rt',?,?)",
  ).run(NOW, NOW);
  db.query(
    "INSERT INTO plans (id, session_id, version, title, goal, status, created_at, updated_at) VALUES ('pl','se',1,'plan','goal','draft',?,?)",
  ).run(NOW, NOW);
}

describe("the Steward lease", () => {
  test("two owners cannot hold one lease", () => {
    const db = openDatabase(":memory:");
    seed(db);
    const firstLease = acquireStewardLease(db, "ws", "first-owner", NOW, 60_000);
    expect(firstLease?.leaseOwner).toBe("first-owner");
    expect(firstLease?.fencingToken).toBe(1);

    const secondLease = acquireStewardLease(db, "ws", "second-owner", NOW + 1, 60_000);
    expect(secondLease).toBeNull();
    expect(readStewardState(db, "ws")?.leaseOwner).toBe("first-owner");
  });

  test("an expired lease is taken over and the token advances", () => {
    const db = openDatabase(":memory:");
    seed(db);
    const firstLease = acquireStewardLease(db, "ws", "first-owner", NOW, 1_000);
    expect(firstLease?.fencingToken).toBe(1);

    const secondLease = acquireStewardLease(db, "ws", "second-owner", NOW + 1_001, 1_000);
    expect(secondLease?.leaseOwner).toBe("second-owner");
    expect(secondLease?.fencingToken).toBe(2);
  });

  test("renew only succeeds for the recorded owner", () => {
    const db = openDatabase(":memory:");
    seed(db);
    acquireStewardLease(db, "ws", "first-owner", NOW, 1_000);

    expect(renewStewardLease(db, "ws", "first-owner", NOW + 100, 5_000)).toBe(true);
    expect(renewStewardLease(db, "ws", "second-owner", NOW + 100, 5_000)).toBe(false);
    expect(readStewardState(db, "ws")?.leaseExpiresAt).toBe(NOW + 5_100);
  });

  test("release frees the lease for a new owner and a new token", () => {
    const db = openDatabase(":memory:");
    seed(db);
    acquireStewardLease(db, "ws", "first-owner", NOW, 60_000);

    expect(releaseStewardLease(db, "ws", "second-owner", NOW + 10)).toBe(false);
    expect(releaseStewardLease(db, "ws", "first-owner", NOW + 10)).toBe(true);
    expect(readStewardState(db, "ws")?.leaseOwner).toBeNull();

    const secondLease = acquireStewardLease(db, "ws", "second-owner", NOW + 11, 60_000);
    expect(secondLease?.leaseOwner).toBe("second-owner");
    expect(secondLease?.fencingToken).toBe(2);
  });

  test("an unknown workspace has no state", () => {
    const db = openDatabase(":memory:");
    expect(readStewardState(db, "missing")).toBeNull();
  });
});
