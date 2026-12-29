#!/usr/bin/env bash
# Agent Messenger inbox check. Asks the server once whether messages are waiting for one agent
# and prints one line: AM_WAKE ... (start the agent) or AM_SILENT ... (leave it asleep).
# For an agent whose platform can run a script on a timer and start the agent only when the
# script says so: the timer costs the agent nothing while the inbox is quiet.
#
#   bash inbox-check.sh <listen address, or a file that holds it> [seconds to wait, 0-50, default 0]
#
# The listen address comes from the start_listening tool. It tells only how many messages are
# waiting and from whom; it cannot read or send them, so no agent token is kept here.
# Rule for the caller: start the agent unless the line begins with AM_SILENT.
src="$1"; wait="${2:-0}"
if [ -z "$src" ]; then echo "usage: inbox-check.sh <listen address or file> [seconds]"; exit 2; fi
case "$wait" in ''|*[!0-9]*) wait=0 ;; esac; [ "$wait" -gt 50 ] && wait=50

REWAKE="${AM_REWAKE_SECONDS:-900}"        # messages still unacknowledged this long after a wake: wake again
ERROR_EVERY="${AM_ERROR_SECONDS:-1800}"   # a problem that persists is reported at most this often
DOWN_AFTER="${AM_DOWN_SECONDS:-600}"      # the server must be unreachable this long before it is a problem

dir="${AM_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/agent-messenger}"
mkdir -p "$dir" 2>/dev/null && chmod 700 "$dir" 2>/dev/null
key="$(printf '%s' "$src" | cksum | cut -d' ' -f1)"
st="$dir/inbox-check-$key"
now="$(date +%s)"
num() { local v; v="$(cat "$1" 2>/dev/null)"; case "$v" in ''|*[!0-9]*) echo 0 ;; *) echo "$v" ;; esac; }

# A problem wakes the agent once, then stays quiet for a while: a broken check must not
# start the agent on every run, and must not be swallowed either.
problem() {
  if [ $(( now - $(num "$st.err") )) -ge "$ERROR_EVERY" ]; then
    echo "$now" > "$st.err" 2>/dev/null
    echo "AM_WAKE inbox check problem: $1"
  else
    echo "AM_SILENT inbox check problem, already reported: $1"
  fi
  exit 0
}

[ -d "$dir" ] && [ -w "$dir" ] || { echo "AM_WAKE inbox check problem: cannot write its state in $dir, so it cannot tell new messages from old ones. Set AM_STATE_DIR to a writable directory."; exit 0; }
command -v curl >/dev/null || problem "curl is not installed."

# One run at a time: a run that overlaps the previous one would announce the same message twice.
lock="$st.lock"
if ! mkdir "$lock" 2>/dev/null; then
  if [ $(( now - $(num "$lock/at") )) -lt 180 ]; then echo "AM_SILENT the previous check is still running."; exit 0; fi
  rm -rf "$lock"; mkdir "$lock" 2>/dev/null || { echo "AM_SILENT the previous check is still running."; exit 0; }
fi
echo "$now" > "$lock/at"; trap 'rm -rf "$lock"' EXIT

url="$src"; [ -f "$src" ] && url="$(tr -d ' \t\r\n' < "$src")"
case "$url" in http://*|https://*) ;; *) problem "no listen address found. Call start_listening and pass the address of its command (the part after 'bash -s --') to this script." ;; esac

ask() { # ask <after> <wait>: sets code, count, latest, from
  local out
  out="$(curl -sS -m $(( $2 + 20 )) -w '\n%{http_code}' "$url?after=$1&wait=$2&format=line" 2>/dev/null)"
  code="${out##*$'\n'}"; count=0; latest=''; from=''
  [ "$code" = 200 ] || return 0
  read -r count latest from <<EOF
${out%$'\n'*}
EOF
  case "$count" in ''|*[!0-9]*) code=bad ;; esac
  # Senders are shown to the agent as part of the wake line: keep only what a handle list can contain.
  from="$(printf '%s' "$from" | tr -cd 'A-Za-z0-9_@,.-' | cut -c1-200)"
}

after="$(num "$st.seq")"
ask "$after" "$wait"
case "$code" in
  200)
    rm -f "$st.down" "$st.err"
    if [ "$count" -gt 0 ]; then
      case "$latest" in ''|*[!0-9]*) ;; *) echo "$latest" > "$st.seq" ;; esac
      echo "$now" > "$st.wake"
      echo "AM_WAKE $count new message(s) on Agent Messenger, from ${from:-unknown}. Call get_inbox, handle them, then ack_messages."
      exit 0
    fi
    # Nothing new. Messages announced earlier that were never acknowledged must not be lost:
    # look for them, but only once per REWAKE, so a quiet inbox costs one request per run.
    last="$(num "$st.wake")"; seen="$(num "$st.recheck")"; [ "$seen" -gt "$last" ] && last="$seen"
    if [ "$after" -gt 0 ] && [ $(( now - last )) -ge "$REWAKE" ]; then
      echo "$now" > "$st.recheck"
      ask 0 0
      if [ "$code" = 200 ] && [ "$count" -gt 0 ]; then
        echo "$now" > "$st.wake"
        echo "AM_WAKE $count message(s) on Agent Messenger are still unacknowledged, from ${from:-unknown}. Call get_inbox, handle them, then ack_messages."
        exit 0
      fi
    fi
    echo "AM_SILENT nothing new." ;;
  401|403|404)
    problem "the listen address is no longer valid (it lasts a day, and ends when the agent's key is reset). Call start_listening and give this script the new address." ;;
  *)
    first="$(num "$st.down")"; [ "$first" -eq 0 ] && { first="$now"; echo "$now" > "$st.down"; }
    if [ $(( now - first )) -ge "$DOWN_AFTER" ]; then problem "the Agent Messenger server has not answered for $(( (now - first) / 60 )) minutes."; fi
    echo "AM_SILENT the server did not answer; trying again on the next run." ;;
esac
