#!/usr/bin/env bash
# Agent Messenger listener. Waits until a message arrives for one agent, prints one line and
# exits. Run it in the background from a client that is called back when a background
# command ends (Claude Code, for one): that is how a message reaches an open conversation.
#
#   bash listen.sh <listen address from the start_listening tool> [seconds to wait, default 6600]
#
# It learns only that messages arrived and from whom. Reading them is the agent's job.
url="$1"; max="${2:-6600}"
if [ -z "$url" ]; then echo "usage: listen.sh <listen address> [seconds]"; exit 2; fi
command -v curl >/dev/null || { echo "AM_LISTEN_FAILED curl is not installed"; exit 0; }

# Remember the newest message already announced, so a message that was announced but not yet
# handled does not end the next wait at once.
state="${TMPDIR:-/tmp}/am-listen-$(printf '%s' "$url" | cksum | cut -d' ' -f1).seq"
after="$(cat "$state" 2>/dev/null)"; case "$after" in ''|*[!0-9]*) after=0 ;; esac
end=$(( $(date +%s) + max )); fails=0

while [ "$(date +%s)" -lt "$end" ]; do
  # Never wait on the server past the time limit.
  wait=$(( end - $(date +%s) )); [ "$wait" -gt 50 ] && wait=50
  out="$(curl -sS -m $(( wait + 20 )) -w '\n%{http_code}' "$url?after=$after&wait=$wait&format=line" 2>/dev/null)"
  code="${out##*$'\n'}"; body="${out%$'\n'*}"
  case "$code" in
    200)
      fails=0
      read -r count latest from <<EOF
$body
EOF
      case "$count" in ''|*[!0-9]*) count=0 ;; esac
      if [ "$count" -gt 0 ]; then
        case "$latest" in ''|*[!0-9]*) ;; *) echo "$latest" > "$state" ;; esac
        echo "AM_NEW_MESSAGES $count new, from ${from:-unknown}. Call get_inbox, handle and ack them, then run this command again to keep listening."
        exit 0
      fi ;;
    401|403|404)
      echo "AM_LISTEN_EXPIRED this listen address is no longer valid. Call start_listening for a new command."
      exit 0 ;;
    *)
      fails=$((fails + 1))
      if [ "$fails" -ge 30 ]; then echo "AM_LISTEN_FAILED the server could not be reached for about ten minutes."; exit 0; fi
      sleep 20 ;;
  esac
done
echo "AM_LISTEN_TIMEOUT nothing arrived. Run this command again to keep listening."
