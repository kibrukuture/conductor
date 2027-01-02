#!/usr/bin/env bash
# Brings the commit GitHub would make by merging, and the one before it, into a
# repository without a working folder: nothing is checked out, so nothing in it can run.
set -euo pipefail

folder="$RUNNER_TEMP/conductor-project"
rm -rf "$folder"
git init --quiet --bare "$folder"
login=$(printf 'x-access-token:%s' "$TOKEN" | base64 | tr -d '\n')

fetch() {
  # The login is handed over for this one command and written down nowhere.
  GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0="http.$GITHUB_SERVER_URL/.extraheader" \
    GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $login" \
    git -C "$folder" fetch --quiet --no-tags --depth=2 "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY" "$1"
}

if [ -z "$PULL_NUMBER" ]; then
  fetch "$GITHUB_SHA"
else
  # GitHub makes the merge a moment after a push. An older one would be about older code.
  for _ in 1 2 3 4 5 6 7 8 9 10 end; do
    if fetch "refs/pull/$PULL_NUMBER/merge" && [ "$(git -C "$folder" rev-parse 'FETCH_HEAD^2')" = "$PULL_HEAD" ]; then
      break
    fi
    if [ "$_" = end ]; then
      echo "::error title=Conductor::GitHub has no merge of $PULL_HEAD. If the branch conflicts with the one it goes into, resolve that first."
      exit 1
    fi
    sleep 3
  done
fi

commit=$(git -C "$folder" rev-parse FETCH_HEAD)
echo "CONDUCTOR_REF=$commit" >>"$GITHUB_ENV"
# A push may bring many commits, and what the first one took away the last one no longer shows. So it is
# compared with what the branch held before the push. A branch that is new has nothing before it.
pushed_on=""
if [ -z "$PULL_NUMBER" ] && [[ "${PUSH_BEFORE:-}" =~ ^[0-9a-f]{40}$ ]] && ! [[ "$PUSH_BEFORE" =~ ^0+$ ]] && fetch "$PUSH_BEFORE"; then
  pushed_on="$PUSH_BEFORE"
  # Only the two ends are here and not what lies between. So git is told that one follows the other.
  # After a push of a single commit it does already, and git refuses to be told what it knows.
  if [ "$(git -C "$folder" show --no-patch --format=%P "$commit")" != "$pushed_on" ]; then
    git -C "$folder" replace --graft "$commit" "$pushed_on"
  fi
fi
if before=$(git -C "$folder" rev-parse --verify --quiet "${pushed_on:-$commit^1}^{commit}"); then
  echo "CONDUCTOR_BASE=--base=$before" >>"$GITHUB_ENV"
else
  echo "CONDUCTOR_BASE=" >>"$GITHUB_ENV"
fi
