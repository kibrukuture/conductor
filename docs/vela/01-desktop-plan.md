# Vela OS desktop: detailed plan

Goal: Vela OS boots to a beautiful graphical desktop in an isolated VM on macOS.
The design steals from macOS. Every UI layer we author is written in Vela.

## Design language (macOS-inspired, not copied)

- Wallpaper: a generated gradient (Vela-drawn), light and dark.
- Top menu bar: translucent, app name on the left, clock and status on the right
  (battery, network, volume icons drawn as simple shapes).
- Dock: bottom, rounded, translucent, app icons with hover magnification and a
  running indicator dot.
- Windows: rounded corners, soft shadow, traffic-light buttons (close, minimize,
  maximize) on the left, draggable title area.
- Control center: a panel from the menu bar with brightness and volume sliders.
- Typography: one system sans font, sizes 11 to 28, tight letter spacing.
- Motion: short fades and dock magnification, no spinning.
- Theme tokens: colors, radii, spacing, shadows in one Vela module, so the whole
  desktop is themed from one place.

## Architecture

```
Linux kernel (Alpine base)
  -> Wayland compositor (sway or weston, from the base)
     -> vela-desktop (Vela): panel, dock, launcher, control center, wallpaper
     -> vela-wm-helper (Vela): window list and focus via the compositor IPC
     -> Vela apps (terminal, files, settings, editor, clock, calculator)
```

- The compositor is not written in Vela. It comes from the base and is
  configured by a Vela-generated config.
- The desktop shell, apps and theme are written in Vela.
- Drawing: a thin C shim (GTK4 or SDL2) exposed to Vela through extern
  declarations, wrapped in a Vela widget library (`vela-ui`: Box, Label,
  Button, Panel, Dock, Window, Image, Slider).
- Window management: the compositor does the real work; the Vela shell reads
  and writes its state through IPC (swaymsg or weston protocols) behind a
  `WindowManager` interface in Vela.

## Phases and steps

### Phase A: UI foundation

1. `vela-ui` C shim and FFI: confirm Vela can declare extern functions and link a
   C library. Acceptance: a Vela program opens a window that draws a rectangle.
2. Widgets: Box layout (row, column, padding, spacing), Label, Button, Image,
   Slider. Acceptance: a gallery app renders every widget.
3. Theme tokens and the light and dark palettes. Acceptance: the gallery switches.
4. Event loop: pointer, keyboard, resize, close, timers. Acceptance: a counter app.

### Phase B: desktop shell

5. Wallpaper renderer (gradient plus shapes). Acceptance: a screenshot check.
6. Top menu bar: app name, clock, status icons. Acceptance: clock updates.
7. Dock: icons, hover, running dots, launcher popover. Acceptance: clicking an
   icon starts an app.
8. Window decorations and rounded corners plus shadow. Acceptance: two windows
   drawn with decoration.
9. Control center panel with sliders. Acceptance: a slider changes a value.

### Phase C: apps

10. Terminal front end (spawns the Vela shell).
11. File manager (lists, opens, creates folders).
12. Settings (wallpaper, theme, about).
13. Text editor (open, edit, save).
14. Clock and calculator.

### Phase D: boot to desktop

15. Session startup: the Vela desktop starts under the compositor at boot,
    with the Alpine base providing the kernel, drivers and the compositor.
16. Autologin and a first-run screen.
17. Fonts and icons packaged into the ISO.
18. QEMU graphics boot: install QEMU if missing, boot with virtio-gpu, take a
    screendump through the QEMU monitor, convert it to PNG, and verify the
    desktop is not blank and contains the menu bar and dock colors.
19. Networking in the VM (user-mode net) and a browser installed from apk
    (Chromium), launched from the dock entry.

### Phase E: polish

20. Animation and hover states.
21. Accessibility: keyboard navigation, focus ring, larger text option.
22. Screenshots and a README with the design, the architecture and the VM
    instructions.

## Verification

- Unit: Vela widget and theme tests (`bun test ./vela` stays green).
- Render: each UI step produces a PNG from the C shim (offscreen) or from the
  VM screendump. The check asserts size, non-blank pixels, and expected colors.
- VM: `qemu-system-aarch64` with `virtio-gpu`, EFI firmware, the ISO, and
  `-netdev user`. A screendump from the QEMU monitor is the end-to-end proof.
- Apps: a headless test that starts the app and asserts its window title and a
  drawn region.

## Constraints

- Every authored UI layer is Vela. The kernel, drivers, compositor core and
  browser are base packages.
- No new language feature is added without a test in `vela/`.
- The build must be reproducible with `vela-os/iso/build.sh`.
- The desktop must be usable with a mouse and a keyboard in the VM.

## Risks

- Vela may lack the FFI or the generics needed for a widget library. The first
  step checks this and the plan repairs the language first if it fails.
- Wayland clients written in Vela need a toolkit; GTK via the C shim is the
  shortest path, SDL the lightest.
- Screenshot verification can be flaky; the check asserts colors and regions,
  not exact pixels.
