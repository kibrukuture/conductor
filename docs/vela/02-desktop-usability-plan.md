# Vela OS desktop usability plan

Evidence: the VM framebuffer renders at 640x400, so the desktop looks tiny and simple.
The terminal app is hardcoded to 640x400. QEMU now provides a USB tablet (absolute
pointer) and keyboard, and the display is full-screen with zoom-to-fit.

## Steps

1. **Resolution.** Set the compositor output mode in the ISO build (`output * mode
   1280x800` in sway config, or the cage equivalent). Acceptance: a QEMU screendump is at
   least 1280x800 and the pixel checks still pass.
2. **Window sizing.** Replace fixed 640x400 app windows with sizes derived from the
   screen (a fraction, clamped to a minimum). Acceptance: the terminal and the editor
   render at more than 60% of the display and their render tests pass.
3. **Input proof.** Through QMP, move the pointer over the dock, click an app, press
   keys in the terminal, and assert the desktop state changed (a second screendump
   differs in the expected region).
4. **Chromium at resolution.** Launch Chromium from the dock entry, take a screendump,
   and assert a bright browser window covers a large region.
5. **UI polish (macOS-inspired).** Rounded window corners with a shadow, a translucent
   menu bar, a dock with magnification and running dots, one coherent icon set, a text
   font stack, light and dark themes with an accent color, and a launcher grid. Every
   change gets a render test and a saved screenshot.
6. **Documentation.** vela-os/README and docs/manual chapters updated with the new
   resolution, input model and screenshots.

Every step rebuilds the ISO and keeps `bun test ./vela` green.
