#!/usr/bin/env bash
# Upgrade this server when a new release tag (vMAJOR.MINOR.PATCH) appears in the
# repository it was installed from. Run by the agent-messenger-upgrade timer, which
# install.sh sets up with --auto-upgrade; can also be run by hand as root.
#
# Commits on branches never trigger anything: only a new tag does, and only one that
# is higher than the last tag this server has seen. Before upgrading, the database is
# copied aside; if the new version does not come up healthy, the previous code is
# put back and the service restarted.
set -euo pipefail

APP_DIR=/opt/agent-messenger
DATA_DIR=/var/lib/agent-messenger
CONF_DIR=/etc/agent-messenger
STATE="$CONF_DIR/auto-upgrade.tag"   # the highest release tag this server has seen or installed
KEEP_BACKUPS=5

log() { echo "[auto-upgrade] $*"; }
# shellcheck disable=SC1091
. "$CONF_DIR/install.conf"            # DOMAIN, EMAIL, WITH_BRIDGE as given to install.sh
PORT="$(grep -E '^PORT=' "$CONF_DIR/server.env" | cut -d= -f2 || echo 8787)"

latest_tag() {
  git -C "$APP_DIR" ls-remote --tags --refs origin 'v*' 2>/dev/null \
    | sed -n 's#.*refs/tags/\(v[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)$#\1#p' | sort -V | tail -1
}

# This runs every few minutes, so a repository that cannot be reached right now is not an
# error worth a failed unit: say so and let the next run try again.
if ! LATEST="$(latest_tag)"; then log "could not reach the repository; will try again"; exit 0; fi
if [ -z "$LATEST" ]; then
  # Nothing to follow yet. When enabling, start from "below every release" so that the
  # first tag ever published is installed; say so once, not on every check.
  if [ "${1:-}" = "--init" ]; then
    echo "v0.0.0" > "$STATE"
    log "no release tags in the repository yet; the first one published will be installed"
  fi
  exit 0
fi

# First run after enabling: remember where we are, do not install anything. Only tags
# published from now on cause an upgrade.
if [ "${1:-}" = "--init" ] || [ ! -f "$STATE" ]; then
  echo "$LATEST" > "$STATE"
  log "watching for releases newer than $LATEST"
  exit 0
fi

SEEN="$(cat "$STATE")"
if [ "$LATEST" = "$SEEN" ] || [ "$(printf '%s\n%s\n' "$SEEN" "$LATEST" | sort -V | tail -1)" != "$LATEST" ]; then
  # The usual outcome, many times a day: stay quiet so the log only shows real events.
  exit 0
fi

log "new release $LATEST (was $SEEN): upgrading"
PREV="$(git -C "$APP_DIR" rev-parse HEAD)"
PREV_VERSION="$(cat "$CONF_DIR/version" 2>/dev/null || echo unknown)"

# Copy the database aside while the service is stopped, so the copy is consistent.
BACKUPS="$DATA_DIR/backups"
mkdir -p "$BACKUPS"
systemctl stop agent-messenger
for f in agent-messenger.db agent-messenger.db-wal agent-messenger.db-shm; do
  [ -f "$DATA_DIR/$f" ] && cp -p "$DATA_DIR/$f" "$BACKUPS/pre-$LATEST-$f"
done
# Keep the copies of the most recent releases only.
find "$BACKUPS" -maxdepth 1 -name 'pre-v*-agent-messenger.db' -printf '%f\n' | sed 's/-agent-messenger\.db$//' | sort -V | head -n -"$KEEP_BACKUPS" \
  | while read -r old; do rm -f "$BACKUPS/$old"-agent-messenger.db*; done

ARGS=(--domain "$DOMAIN" --ref "$LATEST")
[ -n "${EMAIL:-}" ] && ARGS+=(--email "$EMAIL")
[ "${WITH_BRIDGE:-0}" = 1 ] && ARGS+=(--with-bridge)

# Use the installer that ships with the new release, not the old one on disk.
git -C "$APP_DIR" fetch --quiet --depth 1 origin "refs/tags/$LATEST:refs/tags/$LATEST"
if git -C "$APP_DIR" show "$LATEST:deploy/install.sh" | bash -s -- "${ARGS[@]}" \
   && curl -fsS -m 10 "http://127.0.0.1:$PORT/healthz" >/dev/null; then
  echo "$LATEST" > "$STATE"
  log "now running $LATEST"
  exit 0
fi

log "upgrade to $LATEST FAILED: restoring the previous version"
git -C "$APP_DIR" checkout --quiet --detach "$PREV"
echo "$PREV_VERSION" > "$CONF_DIR/version"
systemctl restart agent-messenger
sleep 2
if curl -fsS -m 10 "http://127.0.0.1:$PORT/healthz" >/dev/null; then
  log "still running $PREV_VERSION; database copy from before the attempt: $BACKUPS/pre-$LATEST-agent-messenger.db"
else
  log "previous version did NOT come back up; see: journalctl -u agent-messenger -n 50"
fi
# Remember the failed tag so the same release is not retried on every check; a newer tag will be tried.
echo "$LATEST" > "$STATE"
exit 1
