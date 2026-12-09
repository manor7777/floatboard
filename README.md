# Floatboard

A Windows-style floating on-screen keyboard for GNOME Shell 50 (Wayland).

GNOME's built-in screen keyboard is docked to the bottom of the screen and doesn't type into some apps. Floatboard is a small floating keyboard you can drag anywhere. It types through the same virtual keyboard device GNOME's own keyboard uses, so it works with any app that accepts real keystrokes, Chrome and Electron apps included.

## Features

- Floating window in a Windows 11 style dark theme. Drag it by the handle, resize it with the − / + buttons, and it remembers where you left it.
- Full layout: number row, arrows, Ctrl, Alt, Super, Esc and Del, plus an **Fn** layer with F1–F12, Home, End, PgUp and PgDn.
- Modifiers latch on one tap and lock on a double tap. Keys repeat when held.
- **Replaces GNOME's screen keyboard.** When *Settings → Accessibility → Screen Keyboard* is on, Floatboard shows instead of the docked keyboard:
  - it pops up when a text field gets focus (GTK, GNOME and other apps that expose accessibility info);
  - it hides again when focus leaves the field.
- **Works on the lock screen** in place of the stock keyboard.
- **Top-bar icon:**
  - left-click shows or hides the keyboard;
  - right-click turns Screen Keyboard (auto-popup) on or off;
  - the icon is grayed out while Screen Keyboard is off.
- A `floatboard-toggle` command and an app-grid launcher, for keyboard shortcuts.

Chromium and Electron apps don't report text-field focus unless a screen reader is running, so Floatboard doesn't pop up by itself in them. Open it from the top-bar icon instead.

## Install

```bash
git clone https://github.com/manor7777/floatboard.git
cd floatboard
./install.sh
```

Then log out and back in. On Wayland, GNOME Shell only picks up new extensions at login.

To toggle Floatboard from a custom keyboard shortcut, use the command `~/.local/bin/floatboard-toggle` (it also accepts `Show` or `Hide`).

## Uninstall

```bash
gnome-extensions disable floatboard@manor7777.github.io
rm -rf ~/.local/share/gnome-shell/extensions/floatboard@manor7777.github.io \
  ~/.local/bin/floatboard-toggle ~/.local/share/applications/floatboard.desktop
```

## License

MIT
