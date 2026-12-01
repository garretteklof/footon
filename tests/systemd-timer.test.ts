import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

function quoteSystemd(value: string) {
  return value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("%", "%%");
}

function fakeBins(root: string) {
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["footon", "bun"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return bin;
}

test("renders an escaped per-install timer for sync run without touching systemd", () => {
  const root = mkdtempSync(join(tmpdir(), "footon timer \"%"));
  temporary.push(root);
  const bin = fakeBins(root), home = join(root, "state \"%"), db = join(root, "database \"%.sqlite");
  writeFileSync(join(bin, "systemctl"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
  const child = Bun.spawnSync(["bash", "scripts/install-systemd-timer.sh", "--render"], {
    cwd: process.cwd(),
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: join(root, "xdg"), FOOTON_HOME: home, FOOTON_DB_PATH: db },
    stdout: "pipe", stderr: "pipe",
  });
  const output = child.stdout.toString();
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(output).toContain(`Environment="FOOTON_HOME=${quoteSystemd(home)}"`);
  expect(output).toContain(`Environment="FOOTON_DB_PATH=${quoteSystemd(db)}"`);
  expect(output).toContain('sync run-due --json');
  expect(output).not.toContain("--athlete");
  expect(output).not.toContain("enable --now");
  expect(existsSync(join(root, "xdg", "systemd", "user"))).toBe(false);
});

test("refuses a second database under one credential home and never starts or enables the timer", () => {
  const root = mkdtempSync(join(tmpdir(), "footon timer install "));
  temporary.push(root);
  const bin = fakeBins(root), home = join(root, "state"), unitHome = join(root, "xdg"), log = join(root, "systemctl.log");
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$SYSTEMCTL_LOG"\n`, { mode: 0o755 });
  const run = (database: string) => Bun.spawnSync(["bash", "scripts/install-systemd-timer.sh"], {
    cwd: process.cwd(), env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, XDG_CONFIG_HOME: unitHome, FOOTON_HOME: home, FOOTON_DB_PATH: database, SYSTEMCTL_LOG: log },
    stdout: "pipe", stderr: "pipe",
  });
  const first = run(join(root, "first.sqlite"));
  expect(first.exitCode, first.stderr.toString()).toBe(0);
  expect(first.stdout.toString()).toContain("systemctl --user disable --now footon-sync.timer");
  const second = run(join(root, "second.sqlite"));
  expect(second.exitCode).toBe(1);
  expect(second.stderr.toString()).toContain("different database");
  const systemctlCalls = existsSync(log) ? readFileSync(log, "utf8") : "";
  expect(systemctlCalls).toContain("daemon-reload");
  expect(systemctlCalls).not.toMatch(/\b(start|enable)\b/);
});
