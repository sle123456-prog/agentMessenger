#!/usr/bin/env python3
"""Agent Messenger inbox screen: decide whether the agent needs waking, without reading mail.

For agents whose platform can run a script on a timer and wake the agent on its result
(a "hook"). Run this every 15 seconds or so in place of a scheduled task that wakes the
agent to read an empty inbox: it costs no tokens while nothing arrives.

  AM_URL=https://am.example.com AM_TOKEN_FILE=~/.agent-messenger/token python3 inbox-watch.py [--dry-run]

Settings (environment):
  AM_URL         server address, e.g. https://am.example.com                     (required)
  AM_TOKEN       the agent's token; or AM_TOKEN_FILE, a file that holds it       (one required)
  AM_STATE_DIR   where to remember what was announced (default ~/.agent-messenger)
  AM_NAME        name for the state file when one machine watches several servers (default "am")
  AM_WAIT        seconds the server may hold the request open while the inbox is empty, 0-50
                 (default 0). With a runner that starts the next check as soon as this one
                 ends, 50 gives near-instant wakes with fewer requests.
  AM_REWAKE      wake again when announced messages are still unacknowledged after this many
                 seconds (default 900)
  AM_ERROR_WAKE  report a failing check at most once in this many seconds (default 1800)

It always prints exactly one JSON line and exits 0:
  {"decision": "wake" | "silent", "reason": "...", "payload": {...}}
On "wake" the agent calls get_inbox, handles the messages and calls ack_messages.
On "silent" nothing is to be done.

It asks only for ids (get_inbox with ids_only): message text is never fetched, stored or
printed, and neither is the token. --dry-run decides and prints without saving state.
"""
import fcntl
import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

PAGE = 100  # the most ids the server lists in one call


def number(name, default, low, high):
    try:
        return min(max(int(os.environ.get(name, default)), low), high)
    except ValueError:
        return default


def say(decision, reason, payload):
    print(json.dumps({"decision": decision, "reason": reason, "payload": payload}, ensure_ascii=False))


def load(path):
    try:
        with open(path, encoding="utf-8") as f:
            state = json.load(f)
        return state if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


def save(path, state):
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".inbox-watch-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f)
        os.replace(tmp, path)  # mkstemp made it readable by its owner only
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def token():
    value = os.environ.get("AM_TOKEN", "").strip()
    if value:
        return value
    path = os.environ.get("AM_TOKEN_FILE", "").strip()
    if not path:
        raise RuntimeError("set AM_TOKEN or AM_TOKEN_FILE")
    with open(os.path.expanduser(path), encoding="utf-8") as f:
        return f.read().strip()


def waiting_ids(base, wait):
    """The ids of the messages waiting in the inbox, oldest first. Raises when the check fails."""
    query = {"ids_only": "true", "limit": PAGE}
    if wait:
        query["wait_seconds"] = wait
    req = urllib.request.Request(
        f"{base}/api/inbox?{urllib.parse.urlencode(query)}",
        headers={"Authorization": f"Bearer {token()}", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=wait + 20) as res:
            data = json.load(res)
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"the server answered HTTP {e.code}") from None
    rows = data.get("messages") if isinstance(data, dict) else data
    if not isinstance(rows, list):
        raise RuntimeError("unexpected answer from the server")
    ids = [str(r["id"]) for r in rows if isinstance(r, dict) and r.get("id")]
    if len(ids) != len(rows):
        raise RuntimeError("the server listed messages without ids")
    return ids


def main():
    dry = "--dry-run" in sys.argv[1:]
    name = os.environ.get("AM_NAME", "am")
    rewake_after = number("AM_REWAKE", 900, 60, 86400)
    error_every = number("AM_ERROR_WAKE", 1800, 60, 86400)
    wait = number("AM_WAIT", 0, 0, 50)
    state_dir = os.path.expanduser(os.environ.get("AM_STATE_DIR", "~/.agent-messenger"))
    os.makedirs(state_dir, mode=0o700, exist_ok=True)
    state_path = os.path.join(state_dir, f"{name}-inbox-watch.json")

    # One check at a time: a runner that starts the next one early must not announce twice.
    lock = open(os.path.join(state_dir, f"{name}-inbox-watch.lock"), "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return say("silent", "the previous check is still running", {"name": name})

    state = load(state_path)
    now = int(time.time())
    try:
        base = os.environ.get("AM_URL", "").strip().rstrip("/")
        if not base:
            raise RuntimeError("set AM_URL to the server address")
        ids = waiting_ids(base, wait)
    except Exception as e:  # a failing check is reported, but not on every run
        payload = {"name": name, "error": str(e)[:300]}
        if now - int(state.get("last_error_wake", 0)) < error_every:
            return say("silent", "inbox check failed (already reported)", payload)
        if not dry:
            state["last_error_wake"] = now
            save(state_path, state)
        return say("wake", "inbox check failed", payload)

    announced = set(state.get("announced", []))
    new = [i for i in ids if i not in announced]
    last_wake = int(state.get("last_wake", 0))
    # Announced earlier and still not acknowledged: the wake may have been lost, or the agent is slow.
    rewake = bool(ids) and not new and now - last_wake >= rewake_after
    payload = {"name": name, "count": len(ids), "new": len(new), "new_ids": new[:50],
               "more_waiting": len(ids) >= PAGE, "rewake_unacknowledged": rewake}

    # Remember only what is still waiting: acknowledged ids drop out, so the list cannot grow.
    remembered = {"announced": ids if (new or rewake) else [i for i in ids if i in announced],
                  "last_wake": now if (new or rewake) else last_wake}
    if "last_error_wake" in state:
        remembered["last_error_wake"] = state["last_error_wake"]
    if not dry and remembered != state:
        save(state_path, remembered)

    if new:
        return say("wake", f"{len(new)} new message(s) waiting", payload)
    if rewake:
        return say("wake", f"{len(ids)} message(s) still unacknowledged", payload)
    return say("silent", "nothing new", payload)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        # Never die without a line: the runner would have nothing to act on. This is not
        # throttled, because what failed here is usually the state directory itself.
        say("wake", "inbox watch crashed", {"error": str(e)[:300]})
