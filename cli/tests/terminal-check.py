"""A real terminal acceptance test, not a prompt-library mock."""
import errno
import json
import os
import pty
import re
import select
import subprocess
import sys
import termios
import tempfile
import time
from pathlib import Path

executable = sys.argv[1:]
base_env = dict(os.environ, TERM="xterm-256color")
for key in ("CI", "FOOTON_DB_PATH", "NO_COLOR"):
    base_env.pop(key, None)


def interactive(home, steps, args=(), *, columns=100, no_color=False):
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (24, columns))
    env = dict(base_env, FOOTON_HOME=home)
    if no_color:
        env["NO_COLOR"] = ""
    proc = subprocess.Popen([*executable, *args], stdin=slave, stdout=slave, stderr=slave,
                            env=env, start_new_session=True)
    os.close(slave)
    captured = bytearray()
    try:
        for marker, keys in steps:
            start = len(captured)
            deadline = time.monotonic() + 5
            while marker.encode() not in captured[start:]:
                if not select.select([master], [], [], max(0, deadline - time.monotonic()))[0]:
                    raise AssertionError(f"Prompt {marker!r} did not appear: {captured.decode(errors='replace')[-3000:]}")
                try:
                    captured.extend(os.read(master, 4096))
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    raise AssertionError(f"Terminal exited before {marker!r}: {captured.decode(errors='replace')[-3000:]}") from error
            if keys:
                os.write(master, keys)
        assert proc.wait(timeout=5) == 0, captured.decode(errors="replace")
        while select.select([master], [], [], 0)[0]:
            try:
                captured.extend(os.read(master, 4096))
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
        return captured.decode(errors="replace")
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        os.close(master)


with tempfile.TemporaryDirectory(prefix="footon-pty-cancel-") as home:
    interactive(home, [("Initialize the Footon database?", b"\x03")])
    assert not (Path(home) / "foot.sqlite").exists()

with tempfile.TemporaryDirectory(prefix="footon-pty-onboard-") as home:
    interactive(home, [
        ("Initialize the Footon database?", b"\r"),
        ("Stable identifier", b"casey\r"),
        ("Display name", b"Casey Runner\r"),
        ("IANA timezone", b"America/Chicago\r"),
        ("Set up your profile now?", b"\x1b[D\r"),
        ("Display name", b"\r"),
        ("IANA timezone", b"\r"),
        ("Running background", b"\r"),
        ("Semicolon-separated preferences", b"\r"),
        ("Configure a provider now?", b"\r"),
        ("Main menu", b"\x03"),
    ])
    check = subprocess.check_output([*executable,"athlete","show","--json"], env=dict(base_env,FOOTON_HOME=home), text=True)
    assert json.loads(check) == {
        "id":"casey","name":"Casey Runner","timezone":"America/Chicago",
        "runningBackground":None,"trainingPreferences":[],"goals":[],"personalRecords":[],"targetRaces":[],
    }
    assert not (Path(home) / "settings.json").exists()
    env = dict(base_env, FOOTON_HOME=home)
    subprocess.run([*executable,"athlete","edit","--background","Old background", "--preferences", "Keep this"], env=env, check=True, capture_output=True)
    interactive(home, [
        ("Main menu", b"\x1b[B" * 2 + b"\r"),
        ("Choose a command · athlete", b"background\r"),
        ("Display name", b"\r"),
        ("IANA timezone", b"\r"),
        ("Running background", b":clear\r"),
        ("Semicolon-separated preferences", b"\r"),
        ("Main menu", b"\x03"),
    ])
    profile = json.loads(subprocess.check_output([*executable,"athlete","show","--json"], env=env, text=True))
    assert profile["runningBackground"] is None and profile["trainingPreferences"] == ["Keep this"]
    subprocess.run([*executable,"athlete","add","--id","sam","--name","Sam Runner","--timezone","UTC"], env=env, check=True, capture_output=True)
    interactive(home, [("Select an athlete", b"Sam\r")], ("athlete", "use"))
    active = json.loads(subprocess.check_output([*executable,"athlete","current","--json"], env=env, text=True))
    assert active["active"]["id"] == "sam"
    interactive(home, [("Active athlete: Sam Runner (sam)", b"\x03")])
    interactive(home, [("Select an athlete", b"\x03")], ("athlete", "use"))
    assert json.loads(subprocess.check_output([*executable,"athlete","current","--json"], env=env, text=True)) == active
    sgr = re.compile(r"\x1b\[[0-9;]*m")
    colored = interactive(home, [], ("athlete", "goal", "add", "--help"), columns=42)
    plain = interactive(home, [], ("athlete", "goal", "add", "--help"), columns=42, no_color=True)
    assert sgr.search(colored) and not sgr.search(plain)
    assert all(len(line) <= 42 for line in plain.splitlines()), plain
    plain_picker = interactive(home, [("Select an athlete", b"\x03")], ("athlete", "use"), no_color=True)
    assert not sgr.search(plain_picker), plain_picker
    preference, = (Path(home) / "cli").glob("*.active-athlete")
    preference.write_text("\x1b[31mremoved\x1b[0m\n")
    stale_menu = interactive(home, [("Main menu", b"\x03")], no_color=True)
    assert not sgr.search(stale_menu), repr([stale_menu[max(0, m.start()-14):m.end()+22] for m in sgr.finditer(stale_menu)])
print("PTY onboarding and cancellation passed")
