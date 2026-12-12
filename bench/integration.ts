#!/usr/bin/env bun
/**
 * Real integration benchmark.
 *
 *   bun run bench/integration.ts
 *
 * (a) HTTP: the real API under 50 concurrent authenticated requests.
 * (b) VM: boots the Vela OS ISO in QEMU when the ISO and QEMU exist.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttpServer } from "#src/app/http.ts";
import { Conductor } from "#src/engine/service.ts";
import { FakeRuntime } from "#src/runtime/runtime.ts";
import { FixedClock, mustExist } from "#src/shared/core.ts";
import { openDatabase } from "#src/shared/db.ts";
import { checkedRow, countRowSchema } from "#src/shared/schema.ts";

const failures: string[] = [];
const note = (message: string) => console.log(message);

function check(isMet: boolean, message: string): void {
  if (!isMet) failures.push(message);
}

async function httpSection(): Promise<void> {
  const db = openDatabase(":memory:");
  const clock = new FixedClock(1_700_000_000_000);
  const runtime = new FakeRuntime({ now: () => clock.now() });
  runtime.addSession("rt-1", "ws");
  const conductor = new Conductor({ db, clock, runtime, ownerId: "bench", workspaceRoot: "/tmp" });
  const workspace = mustExist(
    conductor.registerWorkspace({ name: "bench", rootPath: "/tmp" }),
    "conductor.registerWorkspace({ name:  bench , rootP",
  );
  const session = conductor.ensureSession({ workspaceId: workspace.id, runtimeSessionId: "rt-1" });
  conductor.attachSession(session.id, "bench");

  const token = "bench-token";
  const server = startHttpServer(conductor, { token, port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { authorization: `Bearer ${token}` };
  let createRequests = 0;
  try {
    const requests = Array.from({ length: 50 }, (_, i) => {
      if (i % 3 === 0) return fetch(`${base}/health`, { headers: auth });
      if (i % 3 === 1) return fetch(`${base}/status`, { headers: auth });
      createRequests++;
      return fetch(`${base}/plans`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: session.id,
          title: `bench plan ${i}`,
          goal: "g",
          steps: [{ key: "s", title: "s", description: "d", acceptance: [] }],
        }),
      });
    });
    const responses = await Promise.all(requests);
    let parsed = 0;
    for (const response of responses) {
      if (!response.ok) {
        failures.push(`HTTP ${response.status} on ${response.url}`);
        continue;
      }
      try {
        await response.json();
        parsed++;
      } catch {
        failures.push(`unparseable body from ${response.url}`);
      }
    }
    check(parsed === responses.length, `only ${parsed}/${responses.length} responses parsed`);
    const plans = mustExist(checkedRow(countRowSchema, db.query("SELECT COUNT(*) AS n FROM plans").get()), "count").n;
    check(plans === createRequests, `lost a request: ${plans} plans for ${createRequests} creates`);
    note(`http: ${responses.length} concurrent requests, ${plans} plans persisted`);
  } finally {
    void server.stop(true);
  }
}

async function vmSection(): Promise<void> {
  const worktree =
    process.env["VELA_WORKTREE"] ?? "/Users/kibrukuture/.t3/scratch/2026-12-05-reply-with-exactly-ready-aff47759";
  const iso = join(worktree, "vela-os/iso/out/vela-os.iso");
  const qemu = Bun.which("qemu-system-aarch64");
  const firmware = "/opt/homebrew/share/qemu/edk2-aarch64-code.fd";
  if (!qemu) {
    note("vm: skippedModels (qemu-system-aarch64 is not installed)");
    return;
  }
  if (!existsSync(iso)) {
    note(`vm: skippedModels (no ISO at ${iso})`);
    return;
  }
  if (!existsSync(firmware)) {
    note(`vm: skippedModels (no EFI firmware at ${firmware})`);
    return;
  }
  const serial = join(tmpdir(), `vela-integration-${process.pid}.log`);
  rmSync(serial, { force: true });
  const vm = Bun.spawn(
    [
      qemu,
      "-M",
      "virt",
      "-accel",
      "hvf",
      "-cpu",
      "host",
      "-m",
      "8192",
      "-bios",
      firmware,
      "-cdrom",
      iso,
      "-device",
      "virtio-gpu-pci",
      "-display",
      "none",
      "-serial",
      `file:${serial}`,
      "-netdev",
      "user,id=net0",
      "-device",
      "virtio-net-pci,netdev=net0",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  let isReached = false;
  let hasPanicked = false;
  const deadline = Date.now() + 180_000;
  try {
    while (Date.now() < deadline) {
      const log = existsSync(serial) ? readFileSync(serial, "utf8") : "";
      if (/Kernel panic/.test(log)) {
        hasPanicked = true;
        break;
      }
      if (/Welcome to Vela OS/.test(log)) {
        isReached = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  } finally {
    vm.kill();
    await vm.exited;
  }
  check(!hasPanicked, "vm: kernel panic");
  check(isReached, "vm: did not reach the Vela userspace within 180s");
  if (isReached) note("vm: booted to the Vela userspace");
}

await httpSection();
await vmSection();

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log("integration OK");
