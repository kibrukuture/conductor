#!/bin/sh
# Keeps one campaign driver alive per active campaign database.
# Started by launchd (com.conductor.campaigns), restarted on boot.
set -u

DIR="/Users/kibrukuture/.t3/scratch/2026-12-05-the-core-of-the-generalized-77f4f51d"
BUN="/opt/homebrew/bin/bun"
SQLITE="/usr/bin/sqlite3"
cd "$DIR" || exit 1
mkdir -p .conductor/logs .conductor/pids

# database|thread id that the campaign drives
TARGETS="campaign.db|mcp:launch:6946e5a7d144f79244770481b3f50dc219a454cc5a9f32526f3aa79daff47759
campaign-mirai.db|c5fa367f-a235-415a-81c4-a504b9afc841"

while true; do
  printf '%s\n' "$TARGETS" | while IFS='|' read -r db thread; do
    [ -n "$db" ] || continue
    [ -f ".conductor/$db" ] || continue
    pidfile=".conductor/pids/$db.pid"
    if [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile" 2>/dev/null)" 2>/dev/null; then
      continue
    fi
    active=$("$SQLITE" ".conductor/$db" "SELECT COUNT(*) FROM campaigns WHERE status='active';" 2>/dev/null || echo 0)
    [ "$active" = "0" ] && continue
    CAMPAIGN_DB="$DIR/.conductor/$db" T3_THREAD_ID="$thread" \
      nohup "$BUN" run bench/campaign-day.ts >> ".conductor/logs/$db.log" 2>&1 &
    echo $! > "$pidfile"
    echo "$(date -u +%FT%TZ) started driver for $db (pid $!)"
  done
  sleep 60
done
