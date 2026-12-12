#!/usr/bin/env bun
/**
 * Vela OS end-to-end benchmark: 25 checks.
 *
 *   bun run bench/vela-os-bench.ts
 *
 * Static checks read the built tree. One QEMU boot with a GPU device, a serial
 * log and a screendump covers the runtime checks. Nothing in the campaign
 * worktree is modified: the ISO is opened read-only and the VM is killed.
 */
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { mustExist, sleep } from "#src/shared/core.ts";

const WT =
  process.env["VELA_WORKTREE"] ?? "/Users/kibrukuture/.t3/scratch/2026-12-05-reply-with-exactly-ready-aff47759";
const ISO = join(WT, "vela-os/iso/out/vela-os.iso");
const SERIAL = "/tmp/vela-bench-serial.log";
const SHOT = "/tmp/vela-bench.ppm";
const MONITOR = "/tmp/vela-bench-mon.sock";

interface Outcome {
  name: string;
  ok: boolean;
  detail: string;
}
const outcomes: Outcome[] = [];
let serial = "";
let shot: { width: number; height: number; colors: number } | null = null;

function record(name: string, isOk: boolean, detail = ""): void {
  outcomes.push({ name, ok: isOk, detail });
}

function exists(relative: string): boolean {
  return existsSync(join(WT, relative));
}

function grep(relative: string, pattern: RegExp): boolean {
  if (!exists(relative)) return false;
  return pattern.test(readFileSync(join(WT, relative), "utf8"));
}

function find(relativeDir: string, pattern: RegExp): boolean {
  const dir = join(WT, relativeDir);
  if (!existsSync(dir)) return false;
  const walk = (path: string): boolean => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory() && walk(full)) return true;
      if (entry.isFile() && pattern.test(entry.name)) return true;
    }
    return false;
  };
  return walk(dir);
}

// ---------------------------------------------------------------- one VM boot
async function boot(): Promise<void> {
  for (const path of [SERIAL, SHOT, MONITOR]) rmSync(path, { force: true });
  const qemu = Bun.spawn(
    [
      "qemu-system-aarch64",
      "-M",
      "virt",
      "-accel",
      "hvf",
      "-cpu",
      "host",
      "-m",
      "8192",
      "-bios",
      "/opt/homebrew/share/qemu/edk2-aarch64-code.fd",
      "-cdrom",
      ISO,
      "-device",
      "virtio-gpu-pci",
      "-display",
      "none",
      "-serial",
      `file:${SERIAL}`,
      "-monitor",
      `unix:${MONITOR},server,nowait`,
      "-netdev",
      "user,id=net0",
      "-device",
      "virtio-net-pci,netdev=net0",
    ],
    { stdout: "ignore", stderr: "ignore" },
  );
  await sleep(75_000);
  try {
    await Bun.connect({
      unix: MONITOR,
      socket: {
        open(socket) {
          socket.write(`screendump ${SHOT}\n`);
          setTimeout(() => socket.write("quit\n"), 2500);
        },
        data() {},
      },
    });
  } catch (error) {
    console.error(`no screenshot: ${String(error)}`);
  }
  await sleep(3000);
  qemu.kill();
  await sleep(500);
  serial = existsSync(SERIAL) ? readFileSync(SERIAL, "utf8") : "";
  if (existsSync(SHOT)) {
    const raw = readFileSync(SHOT);
    const header = raw.toString("latin1", 0, 64).split("\n");
    const dims = mustExist(header[1], "header[1]").trim().split(/\s+/).map(Number);
    const width = mustExist(dims[0], "dims[0]");
    const height = mustExist(dims[1], "dims[1]");
    const pixels = raw.subarray(raw.length - width * height * 3);
    const colors = new Set<string>();
    for (let i = 0; i < pixels.length; i += 3 * 211) colors.add(`${pixels[i]},${pixels[i + 1]},${pixels[i + 2]}`);
    shot = { width, height, colors: colors.size };
  }
}

const isoExists = existsSync(ISO);
if (isoExists) await boot();

// -------------------------------------------------------------------- checks
record("01 ISO exists", isoExists, ISO);
record(
  "02 ISO is larger than 100 MB",
  isoExists && statSync(ISO).size > 100 * 1024 * 1024,
  isoExists ? `${Math.round(statSync(ISO).size / 1024 / 1024)} MB` : "",
);
record(
  "03 boots without a kernel panic",
  /Welcome to Vela OS/.test(serial) && !/Kernel panic/.test(serial),
  /Kernel panic/.test(serial) ? "panic" : "ok",
);
record("04 /init runs", /Welcome to Vela OS/.test(serial));
record("05 vela-init executes", /vela-init: devtmpfs/.test(serial) && !/vela-init: not found/.test(serial));
record("06 network initialized", /vela-init: network ready/.test(serial));
record("07 DHCP lease", /lease of .* obtained|dhcpcd.*lease|udhcpc: lease/.test(serial));
record("08 KMS/DRI device", /vela-init: dri devices: \S/.test(serial));
record("09 sway starts", /vela-session: starting desktop/.test(serial) && !/sway exited/.test(serial));
record("10 no cage fallback needed", !/cage exited, falling back/.test(serial));
record("11 vela-desktop starts", /vela-desktop/.test(serial));
record("12 session script runs", /vela-session: starting desktop/.test(serial));
const currentShot = (): { width: number; height: number; colors: number } | null => shot;
record(
  "13 screendump captured",
  currentShot() !== null,
  currentShot()
    ? `${mustExist(currentShot(), "shotValue()").width}x${mustExist(currentShot(), "shotValue()").height}`
    : "none",
);
record("14 screendump is non-blank", (currentShot()?.colors ?? 0) > 20, `${currentShot()?.colors ?? 0} sampled colors`);
record(
  "15 screendump is at least 1024x768",
  (currentShot()?.width ?? 0) >= 1024 && (currentShot()?.height ?? 0) >= 768,
);
record("16 terminal app exists", find("vela-os", /terminal\.vela$/));
record("17 file manager app exists", find("vela-os", /file_manager\.vela$|files\.vela$/));
record("18 package center exists", find("vela-os", /package_center\.vela$/));
record("19 browser wrapper configured", grep("vela-os/iso/mkiso.sh", /vela-browser/));
record("20 chromium is installed by the build", grep("vela-os/iso/mkiso.sh", /chromium/));
record("21 dhcpcd is configured", grep("vela-os/iso/mkiso.sh", /dhcpcd/));
record("22 audio stack is installed", grep("vela-os/iso/mkiso.sh", /alsa/));
record("23 installer exists", find("vela-os", /install.*\.(sh|vela|ts)$/i));
record("24 at least 20 desktop renders", readdirSync(join(WT, "vela-os/desktop/out")).length >= 20);
const isRepoClean =
  Bun.spawnSync(["git", "-C", join(WT, "vela-os"), "status", "--porcelain"])
    .stdout.toString()
    .trim() === "";
const isPushed =
  Bun.spawnSync(["git", "-C", join(WT, "vela-os"), "rev-list", "--count", "origin/main..HEAD"])
    .stdout.toString()
    .trim() === "0";
record("25 Vela OS repo is clean and pushed", isRepoClean && isPushed);
record("26 README documents the VM boot", grep("vela-os/iso/README.md", /qemu-system/));

const hasPassed = outcomes.filter((o) => o.ok).length;
for (const outcome of outcomes) {
  console.log(`${outcome.ok ? "PASS" : "FAIL"}  ${outcome.name}${outcome.detail ? `  (${outcome.detail})` : ""}`);
}
console.log(`\n${hasPassed}/${outcomes.length} checks passed`);
process.exit(hasPassed === outcomes.length ? 0 : 1);
