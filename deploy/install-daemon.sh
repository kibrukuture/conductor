#!/bin/sh
# Install Conductord as a launchd agent. Idempotent: safe to run repeatedly.
# It does not stop a daemon that is running under a different label, so a step
# can install the job without orphaning its own run. KeepAlive takes over when
# that other process exits.
set -eu

DIR="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$DIR/deploy/com.conductor.daemon.plist"
DEST="$HOME/Library/LaunchAgents/com.conductor.daemon.plist"
LABEL="com.conductor.daemon"
DOMAIN="gui/$(id -u)"

[ -f "$SRC" ] || { echo "missing $SRC" >&2; exit 1; }
mkdir -p "$HOME/Library/LaunchAgents" "$DIR/.conductor/logs"

# The committed plist carries absolute paths. Refuse to install one that points
# somewhere else, so a moved checkout fails loudly instead of silently running
# the wrong code.
if ! grep -q "<string>$DIR</string>" "$SRC"; then
  echo "plist does not point at $DIR; update deploy/com.conductor.daemon.plist" >&2
  exit 1
fi

plutil -lint "$SRC" >/dev/null
cp "$SRC" "$DEST"
chmod 644 "$DEST"

launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$DEST"
launchctl print "$DOMAIN/$LABEL" >/dev/null

echo "installed $LABEL from $DEST"
echo "logs: $DIR/.conductor/logs/daemon.out and daemon.err"
