"""A real terminal acceptance test, not a prompt-library mock."""
import errno
import json
import os
import pty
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


def interactive(home, steps):
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (24, 100))
    proc = subprocess.Popen(executable, stdin=slave, stdout=slave, stderr=slave,
                            env=dict(base_env, FOOTON_HOME=home), start_new_session=True)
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
            os.write(master, keys)
        assert proc.wait(timeout=5) == 0, captured.decode(errors="replace")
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
        ("Running background", b"\r"),
        ("Semicolon-separated preferences", b"\r"),
        ("Configure a provider now?", b"\r"),
        ("Main menu", b"\x03"),
    ])
    check = subprocess.check_output([*executable,"athlete","show","--json"], env=dict(base_env,FOOTON_HOME=home), text=True)
    assert json.loads(check) == {"id":"casey","name":"Casey Runner","timezone":"America/Chicago"}
    assert not (Path(home) / "settings.json").exists()
    env = dict(base_env, FOOTON_HOME=home)
    subprocess.run([*executable,"profile","edit","--background","Old background", "--preferences", "Keep this"], env=env, check=True, capture_output=True)
    interactive(home, [
        ("Main menu", b"\x1b[B" * 4 + b"\r"),
        ("Edit profile background", b"Edit profile background\r"),
        ("Running background", b":clear\r"),
        ("Semicolon-separated preferences", b"\r"),
        ("Main menu", b"\x03"),
    ])
    profile = json.loads(subprocess.check_output([*executable,"profile","show","--json"], env=env, text=True))
    assert profile["runningBackground"] is None and profile["trainingPreferences"] == ["Keep this"]
print("PTY onboarding and cancellation passed")
