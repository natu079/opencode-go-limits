#!/usr/bin/env bash
set -euo pipefail

UUID=opencode-go-limits@natu079
SRC="$(cd "$(dirname "$0")" && pwd)/$UUID"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

mkdir -p "$(dirname "$DEST")"
ln -sfn "$SRC" "$DEST"
echo "linked: $DEST -> $SRC"

if [ -d "$SRC/schemas" ]; then
    if command -v glib-compile-schemas >/dev/null; then
        glib-compile-schemas "$SRC/schemas"
        echo "compiled settings schema"
    else
        echo "glib-compile-schemas が見つかりません（libglib2.0-bin を入れてください）" >&2
    fi
fi

current="$(gsettings get org.gnome.shell enabled-extensions)"
if [[ "$current" != *"'$UUID'"* ]]; then
    updated="$(python3 - "$current" "$UUID" <<'PY'
import ast
import sys

items = ast.literal_eval(sys.argv[1])
if sys.argv[2] not in items:
    items.append(sys.argv[2])
print('[' + ', '.join(repr(item) for item in items) + ']')
PY
)"
    gsettings set org.gnome.shell enabled-extensions "$updated"
    echo "enabled in dconf: $UUID"
fi

if gnome-extensions enable "$UUID" 2>/dev/null; then
    echo "enabled: $UUID"
else
    echo "GNOME Shell がまだこの拡張を認識していません。"
    echo "Wayland なら一度ログアウト→ログインしてください（Xorg は Alt+F2 → r）。"
fi
