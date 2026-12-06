# Vela and Vela OS: architecture and long-term plan

## 1. What Vela is

Vela is a statically typed, compiled language. Only the syntax resembles
TypeScript. There is no JavaScript runtime, no `any`, no dynamic objects, no GC
by design. Ownership is Rust-like: values are moved, borrowed, and never
double-moved.

Current state (verified): lexer, parser, type checker, ownership checker, C code
generator, `vela run|build` CLI, 115 tests, 4 examples, native binaries via
clang -O2.

Target state: a systems language with threads, generics or parametric
collections, error handling, a standard library, a package manager, a real
optimizing backend, and documentation good enough for other people.

## 2. Language architecture

```
source -> lexer -> parser -> AST -> name resolution -> type checker
       -> ownership/borrow checker -> typed IR -> backend (C now, LLVM later)
       -> native object -> linker
```

- Front end: one AST module, spans on every node, diagnostics with file:line:col.
- Type checker: structural interfaces, inference for locals, explicit function
  signatures. No subtyping beyond structural compatibility.
- Ownership: affine types (move), borrows with a lexical region check, no
  aliasing mutable borrows, no use after move. Later: non-lexical lifetimes.
- IR: typed, three-address form so the backend is not tied to C.
- Backends: C first (clang -O2 gives C-level speed today), LLVM later for real
  optimization and target control.

## 3. Concurrency and runtime

- OS threads, one stack each, mapped to pthreads in the C backend.
- No shared mutable state without an owning type: `Arc<T>` and `Mutex<T>` are
  library types built on the ownership rules, like Rust.
- Channels (`Sender`/`Receiver`) for message passing.
- No garbage collector. Values are stack or owned heap, freed deterministically.
- The runtime is a small C shim: allocation, thread start, panic, and the
  standard print.

## 4. Standard library and packages

Tiers: `core` (primitives, Option, Result, slices, strings), `std` (fs, io,
process, net, thread, sync, time), `os` (syscalls for the Vela system layer).
Package manager `vela pkg`: a manifest, a lockfile, a content-addressed cache,
and a registry later. Vendoring is enough for the first year.

## 5. Compiler bootstrapping

Phase 1: Vela written in TypeScript (today). Phase 2: the Vela compiler
front end rewritten in Vela and checked against the TypeScript implementation
with a shared test corpus (differential testing). Phase 3: self-hosted. Do not
start phase 2 before the language has threads, generics and a stable stdlib.

## 6. Vela OS: what "operating system" honestly means

A 1:1 Elementary OS clone written in Vela is not a one-session project. It is
years: Elementary is Ubuntu LTS plus the Pantheon desktop (GTK, Vala,
GObject), a compositor, a settings daemon, dozens of apps, an installer, and a
curated app center. The Linux kernel alone is out of scope for a new language.

The decomposition that is achievable and still real:

| Layer | Choice | In Vela? |
| --- | --- | --- |
| Kernel | Linux (Alpine or Debian base) | No. A Vela microkernel is a research project, not a campaign step. |
| Init and services | Vela `init`/service supervisor as the first userspace program | Yes |
| Core utilities | A Vela coreutils subset (ls, cat, echo, sh eventually) | Yes, incrementally |
| Package management | apk (Alpine) for the base; `vela pkg` for Vela apps | Mixed |
| Desktop shell | Start with an existing compositor (Cage/Wayland) and a Vela panel/app launcher | Yes, the shell |
| Desktop apps | A Vela file manager, editor, terminal front end, settings | Yes, incrementally |
| Browser | Do not write one. Ship Firefox or Chromium from the distro. | No |
| Installer | Alpine's setup or a Vela installer script | Mixed |
| Image build | Docker + Alpine's `mkimage`/`apk`, GRUB ISO, reproducible script | Yes, the tooling |

So "Vela OS" means: a bootable Linux distribution whose userspace character is
Vela, inspired by Elementary's design, not a reimplementation of it. The kernel
stays Linux, which is also what makes "install Linux apps" possible, as asked.

Desktop and app: the same image runs in a VM. The "desktop application" is the
shell plus apps, not a macOS app.

## 7. Phases

- P1 Language hardening: threads, generics/collections, Result and error
  propagation, stdlib core, docs, benchmarks against C.
- P2 Tooling: package manager, formatter, LSP, CI, release binaries, public
  GitHub repository with documentation.
- P3 OS userspace: init, service supervisor, coreutils subset, a Wayland shell,
  a few apps.
- P4 Image: Alpine-based ISO with our userspace, buildable reproducibly in
  Docker, documented install, and a VM run when QEMU is available.
- P5 Long term: Vela compiler in Vela, LLVM backend, desktop apps, an installer.

## 7.1 Clarified requirements (owner)

- Vela OS must be a usable desktop, with internet access and the ability to install real Linux apps (Chrome or, since Chrome is not packaged for Linux distributions, Chromium or Firefox).
- Vela OS does not need to be a 1:1 Elementary clone.
- The owner wants Vela OS "fully written in Vela".

The last one has a hard boundary, stated so it is not a surprise later: the
Linux kernel, drivers, firmware, the network daemon, the display server's
low-level plumbing, and any real browser cannot be written in Vela today, and
a kernel or browser in Vela is a multi-year research effort, not a campaign
step. What "fully Vela" means in practice, and what we build toward:

| Layer | Written in Vela? |
| --- | --- |
| init and service supervisor | Yes |
| coreutils subset | Yes |
| shell, panel, launcher, settings | Yes |
| file manager, editor, terminal front end | Yes |
| package manager front end | Yes |
| installer front end | Yes |
| network configuration client | Yes, calling the kernel's stack |
| Linux kernel, drivers, firmware | No |
| Wayland compositor core | No (wrapped; Cage or similar) |
| Browser (Chromium or Firefox) | No (installed package) |
| Base system packages (apk, openssl, musl ...) | No |

The target is therefore: every layer Vela OS authors is Vela, the non-Vela
base is small and explicit, and the user-facing system (apps, internet,
browser, package installation) works like a normal Linux desktop.

Internet works because the kernel owns the network stack. Browsers come from
the distribution's packages. A Vela-written network client and a Vela-written
app are what we add on top.

## 8. Verification

- Language: a conformance corpus, differential tests against the TypeScript
  compiler, borrow-checker negative tests, and a benchmark suite compared to
  equivalent C.
- OS: `docker build` of the image, an ISO produced by the build, a userspace
  test harness that chroots the rootfs and runs the Vela init and apps, and a VM
  boot when QEMU is installed (it is not on this machine today).
- GitHub: `gh repo view` and `git ls-remote` prove the public repo has the pushed
  commits.

## 8.1 Testing Vela OS yourself (isolated VM on macOS)

The image: `vela-os/iso/out/vela-os.iso`, an aarch64 EFI ISO. It is a console
system: Vela init, coreutils, the Vela shell and apps, on an Alpine Linux base.
There is no graphical desktop session yet, so the VM shows a console window.

Option A, UTM (graphical app): create a VM, Apple Silicon, Linux, ARM64,
2048 MB RAM, boot from the ISO.

Option B, QEMU:

```sh
brew install qemu
qemu-system-aarch64 -M virt -cpu host -m 2048 \
  -bios /opt/homebrew/share/qemu/edk2-aarch64-code.fd \
  -drive if=virtio,file=vela-os/iso/out/vela-os.iso,format=raw,readonly=on \
  -device virtio-gpu-pci -display cocoa \
  -netdev user,id=net0 -device virtio-net-pci,netdev=net0
```

What can be tested today: the Vela shell and its apps (`shell`, `clock`,
`notes`), the Vela coreutils, networking through the Linux stack, installing
Alpine packages with `apk` (Chromium or Firefox included), and persistence only
inside the running VM.

What cannot be tested yet: a desktop environment, a browser launched from a
Vela app, or a persistent install to disk. Those are later phases, and they are
the difference between "a Vela userspace on Linux" and "a Vela desktop".

## 9. Non-goals and risks

- A kernel written in Vela. Not in this decade of work.
- A pixel-identical Elementary clone. We take the design ideas, not the code.
- Writing a browser. We ship one.
- "As fast as C" is a benchmark claim, not a slogan: each claim needs a
  measured comparison, and the C backend is how we get there first.
- Ownership plus threads is the hardest part. The borrow checker must be right
  before concurrency is added widely, or bugs become races.
