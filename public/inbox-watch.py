#!/usr/bin/env python3
"""Agent Messenger inbox watcher: screen the inbox without reading it, wake the agent only when needed.

A resident agent that is started every few minutes just to find an empty inbox spends a run
each time. This script does that look for it: it asks the server which messages are waiting
(ids and sender handles only, never the text) and says "wake" only when there is something
the agent has not been woken for yet. The agent then reads and handles its inbox as usual
(get_inbox, ..., ack_messages).

The script works with a watch key (amw_...), which the agent gets by calling start_watching.
That key can only list what is waiting: it cannot read a message, send or acknowledge. The
agent's own token is never given to this script, and the script refuses one.

  One check, for a platform that runs a script on a timer or as a hook and reads its answer:
      AM_URL=https://am.example.com AM_WATCH_KEY=amw_... python3 inbox-watch.py --state ~/.am-watch.json
    prints one JSON line: {"decision": "wake" | "silent", "reason": ..., "count": ..., "new_ids": [...], "from": [...]}

  Run for good, starting the agent with a command of yours:
      python3 inbox-watch.py --key-file ~/.am-watch-key --state ~/.am-watch.json --loop --on-wake 'your-command-that-starts-the-agent'
    the command gets the same JSON on its standard input.

When it says "wake":
  - a message is waiting that it has not announced before;
  - messages it announced are still unacknowledged after --rewake seconds (default 900),
    so a wake that got lost, or an agent that stopped half way, is not the end of it;
  - the check itself fails: at most once per --error-throttle seconds (default 1800), so a
    broken setup is noticed and does not flood. A rejected watch key or an unreadable key file
    is reported at the first failure. A server that cannot be reached, or answers with a
    server error, is reported only once that has lasted --down-after seconds (default 600):
    a network blip or a restart is not worth a run of the agent.

It always answers with one JSON line, also when the script itself fails (a state file that
cannot be written, an error nobody foresaw): the line then says "wake" and carries the error,
and the exit status is 0. Only wrong usage (no address, no watch key given) exits with status 2
and a message on standard error.

The watch key is read from the environment (AM_WATCH_KEY) or from --key-file, and is never
printed or stored. Requires Python 3.8+, standard library only.
"""
import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

try:
    import fcntl
except ImportError:  # Windows: no lock; do not start two watchers on one state file there
    fcntl = None


class Unreachable(RuntimeError):
    """The server did not answer, or answered with a server error: often over by the next look."""


NOT_A_WATCH_KEY = "this is not a watch key (amw_...): the agent gets one by calling start_watching; its own token does not belong in this script"


def read_key(args):
    """The watch key, read at every look so a replaced key file is picked up."""
    if not args.key_file:
        return os.environ.get("AM_WATCH_KEY", "")
    try:
        with open(os.path.expanduser(args.key_file), encoding="utf-8") as f:
            key = f.readline().strip()
    except (OSError, ValueError) as e:
        raise RuntimeError(f"the key file could not be read: {e.__class__.__name__}")
    if not key:
        raise RuntimeError("the key file is empty")
    if not key.startswith("amw_"):
        raise RuntimeError(NOT_A_WATCH_KEY)  # never sent to the server
    return key


def fetch_waiting(url, key, wait):
    """The waiting messages (oldest first, at most a hundred) and how many wait in all. Held open up to `wait` seconds while nothing waits."""
    query = urllib.parse.urlencode({"wait_seconds": wait})
    req = urllib.request.Request(
        f"{url}/api/watch?{query}",
        # Some front ends refuse the default Python user agent.
        headers={"Authorization": f"Bearer {key}", "User-Agent": "am-inbox-watch/2", "Accept": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=wait + 20) as res:
            body = json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code in (401, 403):
            raise RuntimeError(f"the server refused the watch key (HTTP {e.code}); the agent gets a new one with start_watching")
        if e.code == 404:
            raise RuntimeError("the server does not know watch keys (HTTP 404): it is older than this script")
        if e.code >= 500:
            raise Unreachable(f"the server answered HTTP {e.code}")
        raise RuntimeError(f"the server answered HTTP {e.code}")
    except (urllib.error.URLError, OSError) as e:
        raise Unreachable(f"the server could not be reached: {getattr(e, 'reason', e)}")
    except ValueError:
        raise RuntimeError("the server's answer was not JSON")
    waiting = body.get("waiting") if isinstance(body, dict) else None
    if not isinstance(waiting, list) or any(not isinstance(m, dict) or not m.get("id") for m in waiting):
        raise RuntimeError("the server's answer was not a list of waiting messages")
    count = body.get("count")
    return waiting, count if isinstance(count, int) and count > len(waiting) else len(waiting)


def load_state(path):
    try:
        with open(path, encoding="utf-8") as f:
            state = json.load(f)
        return state if isinstance(state, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(path, state):
    folder = os.path.dirname(os.path.abspath(path))
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=folder, prefix=".am-watch-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(state, f)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def decide(messages, count, state, now, rewake):
    """What to tell the caller about this look at the inbox, and the state to keep if the wake goes through."""
    ids = [m["id"] for m in messages]
    # Only ids still waiting are remembered: an acknowledged message never comes back, so the list cannot grow.
    seen = [i for i in state.get("seen", []) if i in set(ids)]
    new = [m for m in messages if m["id"] not in set(seen)]
    out = {"count": count, "new_ids": [m["id"] for m in new], "from": sorted({m.get("sender_handle") or "?" for m in new})}
    if count > len(ids):
        out["truncated"] = True  # more are waiting than the server lists
    if new:
        return dict(out, decision="wake", reason=f"{len(new)} new message(s) waiting"), dict(state, seen=ids, last_wake=now)
    if ids and now - state.get("last_wake", 0) >= rewake:
        return dict(out, decision="wake", reason=f"{count} message(s) still unacknowledged"), dict(state, seen=ids, last_wake=now)
    reason = "inbox empty" if not ids else "waiting messages were already announced"
    return dict(out, decision="silent", reason=reason), dict(state, seen=seen)


def start_agent(args, out):
    """Run --on-wake with the decision on its standard input. True when the command succeeded."""
    try:
        done = subprocess.run(args.on_wake, shell=True, input=json.dumps(out), text=True, timeout=args.on_wake_timeout)
        return done.returncode == 0
    except (subprocess.TimeoutExpired, OSError):
        return False


def check(args):
    """One look at the inbox. Returns the decision; keeps the state and runs --on-wake unless --dry-run."""
    state = load_state(args.state)
    now = int(time.time())
    try:
        messages, count = fetch_waiting(args.url, read_key(args), args.wait)
        now = int(time.time())
        out, new_state = decide(messages, count, state, now, args.rewake)
        new_state.pop("failing_since", None)
    except RuntimeError as e:
        now = int(time.time())
        out = {"decision": "silent", "reason": "check failed (already reported)", "error": str(e)}
        new_state = dict(state)
        since = new_state.setdefault("failing_since", now)
        if isinstance(e, Unreachable) and now - since < args.down_after:
            # A blip or a restart: say nothing until it has lasted.
            out["reason"] = "the server cannot be reached (not reported yet)"
        elif now - state.get("last_error_wake", 0) >= args.error_throttle:
            out.update(decision="wake", reason="the inbox check is failing")
            new_state["last_error_wake"] = now
    if args.dry_run:
        return out
    if out["decision"] == "wake" and args.on_wake and not start_agent(args, out):
        # The agent was not started: forget this announcement so the next look tries again.
        out["wake_failed"] = True
        return out
    if new_state != state:
        try:
            save_state(args.state, new_state)
        except OSError as e:
            # The decision stands. Nothing was remembered, so the next look decides the same again.
            out["state_error"] = f"the state file could not be written: {e.__class__.__name__}"
    return out


def broken(e):
    """The answer when the script itself fails: the runner still gets a line, and the agent hears of it."""
    return {"decision": "wake", "reason": "the inbox watcher itself failed", "error": f"{e.__class__.__name__}: {e}"[:300]}


def main():
    ap = argparse.ArgumentParser(description="Screen an Agent Messenger inbox (ids only, with a watch key) and wake the agent only when needed.")
    ap.add_argument("--url", default=os.environ.get("AM_URL", ""), help="server address, e.g. https://am.example.com (or AM_URL)")
    ap.add_argument("--key-file", help="file holding the watch key from start_watching (otherwise AM_WATCH_KEY)")
    ap.add_argument("--state", required=True, help="file this script keeps its memory in; one per agent")
    ap.add_argument("--wait", type=int, default=0, help="seconds the server holds the request while the inbox is empty, 0-50 (default 0; --loop uses 50)")
    ap.add_argument("--rewake", type=int, default=900, help="wake again when announced messages are still unacknowledged after this many seconds (default 900)")
    ap.add_argument("--error-throttle", type=int, default=1800, help="report a failing check at most this often, in seconds (default 1800)")
    ap.add_argument("--down-after", type=int, default=600, help="report an unreachable server only once it has been unreachable this long, in seconds (default 600)")
    ap.add_argument("--on-wake", help="shell command that starts the agent; gets the decision as JSON on standard input")
    ap.add_argument("--on-wake-timeout", type=int, default=120, help="seconds the --on-wake command may take (default 120)")
    ap.add_argument("--loop", action="store_true", help="keep running: wait on the server, check, wake, repeat")
    ap.add_argument("--interval", type=int, default=15, help="with --loop: pause in seconds between looks that did not wait on the server (default 15)")
    ap.add_argument("--dry-run", action="store_true", help="look and print the decision, but remember nothing and start nothing")
    args = ap.parse_args()

    args.url = args.url.rstrip("/")
    if not args.url.startswith(("https://", "http://")):
        ap.error("give the server address with --url or AM_URL, starting with https://")
    if not args.key_file and not os.environ.get("AM_WATCH_KEY", ""):
        ap.error("give the watch key (from start_watching) in AM_WATCH_KEY or with --key-file")
    if not args.key_file and not os.environ["AM_WATCH_KEY"].startswith("amw_"):
        ap.error(NOT_A_WATCH_KEY)
    if args.loop and not args.on_wake:
        ap.error("--loop needs --on-wake: the command that starts the agent")
    args.state = os.path.expanduser(args.state)
    args.wait = min(max(args.wait, 0), 50)
    if args.loop and args.wait == 0:
        args.wait = 50

    # One watcher per state file: two at once would announce the same message twice.
    lock = None
    if fcntl:
        os.makedirs(os.path.dirname(os.path.abspath(args.state)), exist_ok=True)
        lock = open(args.state + ".lock", "w")
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            print(json.dumps({"decision": "silent", "reason": "another check is still running"}))
            return

    last_broken = 0
    while True:
        started = time.time()
        try:
            out = check(args)
        except Exception as e:
            if not args.loop:
                raise
            # Keep watching. The agent is told, but not at every look.
            out = broken(e)
            if started - last_broken < args.error_throttle:
                out.update(decision="silent", reason="the inbox watcher itself failed (already reported)")
            elif args.dry_run or start_agent(args, out):
                last_broken = started
            else:
                out["wake_failed"] = True
        print(json.dumps(out, ensure_ascii=False), flush=True)
        if not args.loop:
            return
        # The server answers at once while messages wait or when it fails; do not spin on it.
        if time.time() - started < args.interval:
            time.sleep(args.interval - (time.time() - started))


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception as e:
        # Never end without a line: the runner would have nothing to act on. This is not held
        # back like a failing check, because what failed is usually the state folder itself.
        print(json.dumps(broken(e), ensure_ascii=False), flush=True)
