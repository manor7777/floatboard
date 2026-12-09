#!/usr/bin/env bash
# Installs Floatboard for the current user.
set -euo pipefail
UUID=floatboard@manor7777.github.io
SRC="$(cd "$(dirname "$0")" && pwd)"
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"

mkdir -p "$EXT_DIR"
cp -r "$SRC/$UUID/." "$EXT_DIR/"
glib-compile-schemas "$EXT_DIR/schemas"

# App launcher ("Floatboard" in the app grid) that toggles the keyboard.
mkdir -p "$HOME/.local/bin" "$HOME/.local/share/applications"
install -m 755 "$SRC/floatboard-toggle" "$HOME/.local/bin/floatboard-toggle"
sed "s|@BIN@|$HOME/.local/bin/floatboard-toggle|" "$SRC/floatboard.desktop" \
  > "$HOME/.local/share/applications/floatboard.desktop"
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true

# The running shell only discovers new extensions after a re-login, so add it
# to the enabled list directly; it starts on the next login.
python3 - "$UUID" <<'PY'
import ast, subprocess, sys
uuid = sys.argv[1]
cur = subprocess.run(['gsettings', 'get', 'org.gnome.shell', 'enabled-extensions'],
                     capture_output=True, text=True).stdout.strip().removeprefix('@as ')
lst = ast.literal_eval(cur or '[]')
if uuid not in lst:
    lst.append(uuid)
    subprocess.run(['gsettings', 'set', 'org.gnome.shell', 'enabled-extensions', str(lst)], check=True)
PY

echo "Installed. Log out and back in once so GNOME Shell loads the new extension."
