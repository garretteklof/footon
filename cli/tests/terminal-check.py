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


def interactive(home, steps, args=(), *, columns=100, no_color=False, extra_env=None, exit_code=0):
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (24, columns))
    env = dict(base_env, FOOTON_HOME=home, **(extra_env or {}))
    if no_color:
        env["NO_COLOR"] = ""
    proc = subprocess.Popen([*executable, *args], stdin=slave, stdout=slave, stderr=slave,
                            env=env, start_new_session=True)
    os.close(slave)
    captured = bytearray()
    escapes = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")
    def screen():
        return escapes.sub(b"", captured)
    try:
        start = 0
        for marker, keys in steps:
            deadline = time.monotonic() + 5
            while marker.encode() not in screen()[start:]:
                if not select.select([master], [], [], max(0, deadline - time.monotonic()))[0]:
                    raise AssertionError(f"Prompt {marker!r} did not appear: {captured.decode(errors='replace')[-3000:]}")
                try:
                    captured.extend(os.read(master, 4096))
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    raise AssertionError(f"Terminal exited before {marker!r}: {captured.decode(errors='replace')[-3000:]}") from error
            start = screen().index(marker.encode(), start) + len(marker.encode())
            if keys:
                os.write(master, keys)
        assert proc.wait(timeout=5) == exit_code, captured.decode(errors="replace")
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
        ("Connect a provider now?", b"\r"),
        ("◆  Main menu", b"\x03"),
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
        ("◆  Main menu", b"athlete\r"),
        ("◆  Choose a command · athlete:", b"background\r"),
        ("Display name", b"\r"),
        ("IANA timezone", b"\r"),
        ("Running background", b":clear\r"),
        ("Semicolon-separated preferences", b"\r"),
        ("◆  Choose a command · athlete:", b"back\r"),
        ("◆  Main menu", b"quit\r"),
    ])
    navigation = interactive(home, [
        ("◆  Main menu", b"athlete\r"),
        ("◆  Choose a command · athlete:", b"identity\r"),
        ("◆  Choose a command · athlete identity:", b"list\r"),
        ("◆  Choose a command · athlete identity:", b"back\r"),
        ("◆  Choose a command · athlete:", b"back\r"),
        ("◆  Main menu", b"quit\r"),
    ])
    assert "No records" in navigation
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
    stale_menu = interactive(home, [("◆  Main menu", b"\x03")], no_color=True)
    assert not sgr.search(stale_menu), repr([stale_menu[max(0, m.start()-14):m.end()+22] for m in sgr.finditer(stale_menu)])
    training_menu = interactive(home, [
        ("◆  Main menu", b"training\r"),
        ("◆  Choose a command · training:", b"\x03"),
        ("◆  Main menu", b"quit\r"),
    ])
    assert "trends" in training_menu and "analyze" in training_menu and "compare" in training_menu
print("PTY onboarding and cancellation passed")

with tempfile.TemporaryDirectory(prefix="footon-pty-personal-") as home:
    env = dict(base_env, FOOTON_HOME=home)
    subprocess.run([*executable, "system", "init", "--json"], env=env, check=True, capture_output=True)
    subprocess.run([*executable, "athlete", "add", "--id", "alex", "--name", "Alex", "--timezone", "UTC", "--json"], env=env, check=True, capture_output=True)
    directory = Path(home) / "garmin" / "alex"
    directory.mkdir(parents=True, mode=0o700)
    sso = directory / "garmin_tokens.json"
    sso.write_text(json.dumps({"access_token":"fixture-access","refresh_token":"fixture-refresh","client_id":"fixture","expires_at":2147483647}))
    sso.chmod(0o600)
    before = sso.read_bytes()
    mock = Path(home) / "mock-personal.ts"
    mock.write_text("""globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== 'personal.connectapi.garmin.com') throw new Error('Unexpected host');
      const header = new Headers(init?.headers).get('authorization');
      if (url.pathname.endsWith('/token')) {
        if (header !== 'ApiKey synthetic-personal-key') return new Response('provider echo secret', { status: 403 });
        return new Response('e30.' + Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 3600 })).toString('base64url') + '.fixture');
      }
      if (url.pathname.endsWith('/settings')) return Response.json({displayName:'private-fixture-name'});
      if (url.pathname.includes('/hrv/')) return Response.json({hrvSummaries:[]});
      if (url.pathname.endsWith('/dailysummaries')) return Response.json({data:[{userProfilePk:123456}]});
      return Response.json([]);
    };""")
    injected = {"BUN_OPTIONS": f"--preload={mock}"}
    text = interactive(home, [
        ("Garmin authentication method", b"\x1b[B\r"),
        ("◆  Create a key in Garmin Connect:", b"synthetic-personal-key\r"),
    ], ("integrations", "garmin", "auth", "--athlete", "alex"), extra_env=injected, columns=120)
    key = directory / "personal-api.key"
    assert key.read_text().strip() == "synthetic-personal-key" and key.stat().st_mode & 0o777 == 0o600
    assert "synthetic-personal-key" not in text and sso.read_bytes() == before
    text = interactive(home, [("◆  Create a key in Garmin Connect:", b"invalid-fixture-key\r")],
                       ("integrations", "garmin", "auth", "--athlete", "alex", "--method", "personal", "--replace"), extra_env=injected, exit_code=1, columns=120)
    assert "HTTP 403" in text and "provider echo secret" not in text and "invalid-fixture-key" not in text
    assert key.read_text().strip() == "synthetic-personal-key" and sso.read_bytes() == before
    status = subprocess.check_output([*executable,"integrations","garmin","auth","--method","sso","--json"], env=env, text=True)
    assert json.loads(status)["status"] == "saved_token_exists" and key.exists()
    text = subprocess.check_output([*executable,"integrations","garmin","probe","--from","2026-01-01","--to","2026-01-02","--json"], env=dict(env, **injected), text=True)
    result = json.loads(text)
    assert result["ok"] and not result["syncEnabled"] and result["accountBinding"] == "unverified"
    assert result["endpoints"]["dailySummaries"]["records"] == 1 and "private-fixture-name" not in text and "123456" not in text
    subprocess.run([*executable,"athlete","remove","--athlete","alex","--yes","--json"], env=env, check=True, capture_output=True)
    assert not key.exists() and not sso.exists()
