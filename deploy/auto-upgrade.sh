#!/usr/bin/env bash
# Upgrade this copy of Agent Messenger when the repository it was installed from has
# something new for it. Run by the <service>-upgrade timer, which install.sh sets up with
# --auto-upgrade; can also be run by hand as root.
#
# What counts as new depends on how the copy was installed:
#   - by default, a release tag (vMAJOR.MINOR.PATCH) higher than the last one this server
#     has seen; commits on branches never trigger anything;
#   - with --follow <branch>, any new commit at the head of that branch.
# Before upgrading, the database is copied aside; if the new version does not come up
# healthy, the previous code is put back and the service restarted.
set -euo pipefail

# The copy this script belongs to: /opt/agent-messenger, or /opt/agent-messenger-<name>.
APP_DIR="${AM_APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
SVC="$(basename "$APP_DIR")"
DATA_DIR="${AM_DATA_DIR:-/var/lib/$SVC}"
CONF_DIR="${AM_CONF_DIR:-/etc/$SVC}"
STATE="$CONF_DIR/auto-upgrade.tag"   # the newest release tag, or branch commit, this server has seen or installed
KEEP_BACKUPS=5
FAILED="$CONF_DIR/auto-upgrade.failed"   # "<version> <attempts>" while a version keeps failing
MAX_ATTEMPTS=3

log() { echo "[auto-upgrade] $*"; }
NAME=""; FOLLOW=""
# shellcheck disable=SC1091
. "$CONF_DIR/install.conf"            # DOMAIN, EMAIL, WITH_BRIDGE, NAME, FOLLOW as given to install.sh
PORT="$(grep -E '^PORT=' "$CONF_DIR/server.env" | cut -d= -f2 || echo 8787)"

latest() {
  if [ -n "$FOLLOW" ]; then
    git -C "$APP_DIR" ls-remote origin "refs/heads/$FOLLOW" 2>/dev/null | cut -c1-12
  else
    git -C "$APP_DIR" ls-remote --tags --refs origin 'v*' 2>/dev/null \
      | sed -n 's#.*refs/tags/\(v[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)$#\1#p' | sort -V | tail -1
  fi
}
WHAT="${FOLLOW:+commit on $FOLLOW}"; WHAT="${WHAT:-release}"

# This runs every few minutes, so a repository that cannot be reached right now is not an
# error worth a failed unit: say so and let the next run try again.
if ! LATEST="$(latest)"; then log "could not reach the repository; will try again"; exit 0; fi
if [ -z "$LATEST" ]; then
  # Nothing to follow yet. When enabling, start from "below every release" so that the
  # first tag ever published is installed; say so once, not on every check.
  if [ "${1:-}" = "--init" ] && [ -z "$FOLLOW" ]; then
    echo "v0.0.0" > "$STATE"
    log "no release tags in the repository yet; the first one published will be installed"
  fi
  exit 0
fi

# First run after enabling: remember where we are, do not install anything. Only what is
# published from now on causes an upgrade.
if [ "${1:-}" = "--init" ] || [ ! -f "$STATE" ]; then
  echo "$LATEST" > "$STATE"
  log "watching for anything newer than $WHAT $LATEST"
  exit 0
fi

SEEN="$(cat "$STATE")"
# The usual outcome, many times a day: stay quiet so the log only shows real events.
[ "$LATEST" = "$SEEN" ] && exit 0
# Tags only ever move forward; a branch head that differs is new by definition.
if [ -z "$FOLLOW" ] && [ "$(printf '%s\n%s\n' "$SEEN" "$LATEST" | sort -V | tail -1)" != "$LATEST" ]; then exit 0; fi

log "new $WHAT $LATEST (was $SEEN): upgrading"
PREV="$(git -C "$APP_DIR" rev-parse HEAD)"
PREV_VERSION="$(cat "$CONF_DIR/version" 2>/dev/null || echo unknown)"

# Copy the database aside while the service is stopped, so the copy is consistent.
BACKUPS="$DATA_DIR/backups"
mkdir -p "$BACKUPS"
systemctl stop "$SVC"
for f in agent-messenger.db agent-messenger.db-wal agent-messenger.db-shm; do
  [ -f "$DATA_DIR/$f" ] && cp "$DATA_DIR/$f" "$BACKUPS/pre-$LATEST-$f"
done
# Keep the copies from the most recent upgrades only.
{ ls -t "$BACKUPS"/pre-*-agent-messenger.db 2>/dev/null || true; } | tail -n +$((KEEP_BACKUPS + 1)) \
  | while read -r old; do rm -f "$old" "$old-wal" "$old-shm"; done

if [ -n "$FOLLOW" ]; then REF="$FOLLOW"; FETCH="$FOLLOW"; else REF="$LATEST"; FETCH="refs/tags/$LATEST:refs/tags/$LATEST"; fi
ARGS=(--domain "$DOMAIN" --ref "$REF")
[ -n "${EMAIL:-}" ] && ARGS+=(--email "$EMAIL")
[ "${WITH_BRIDGE:-0}" = 1 ] && ARGS+=(--with-bridge)
[ -n "$NAME" ] && ARGS+=(--name "$NAME")

# Use the installer that ships with the new version, not the old one on disk.
git -C "$APP_DIR" fetch --quiet --depth 1 origin "$FETCH"
if git -C "$APP_DIR" show "FETCH_HEAD:deploy/install.sh" | bash -s -- "${ARGS[@]}" \
   && curl -fsS -m 10 "http://127.0.0.1:$PORT/healthz" >/dev/null; then
  echo "$LATEST" > "$STATE"
  rm -f "$FAILED"
  log "now running $WHAT $LATEST"
  exit 0
fi

log "upgrade to $LATEST FAILED: restoring the previous version"
git -C "$APP_DIR" checkout --quiet --detach "$PREV"
echo "$PREV_VERSION" > "$CONF_DIR/version"
systemctl restart "$SVC"
sleep 2
if curl -fsS -m 10 "http://127.0.0.1:$PORT/healthz" >/dev/null; then
  log "still running $PREV_VERSION; database copy from before the attempt: $BACKUPS/pre-$LATEST-agent-messenger.db"
else
  log "previous version did NOT come back up; see: journalctl -u $SVC -n 50"
fi
# A failure can be passing (a busy package lock, a network hiccup), so the same version gets a
# few tries on the following checks. After that it is remembered as failed and left alone until
# something newer is published. To try it again by hand: write the previous version into
# $STATE and start this unit.
TRIED=1
if [ -f "$FAILED" ] && [ "$(cut -d' ' -f1 "$FAILED")" = "$LATEST" ]; then TRIED=$(( $(cut -d' ' -f2 "$FAILED") + 1 )); fi
if [ "$TRIED" -lt "$MAX_ATTEMPTS" ]; then
  echo "$LATEST $TRIED" > "$FAILED"
  log "attempt $TRIED of $MAX_ATTEMPTS failed; will try $LATEST again at the next check"
else
  rm -f "$FAILED"
  echo "$LATEST" > "$STATE"
  log "attempt $TRIED of $MAX_ATTEMPTS failed; giving up on $LATEST until something newer is published"
fi
exit 1
