import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateStorage } from "@footon/storage";

test("concurrent app credential updates preserve fields from both processes", async () => {
  const directory = mkdtempSync(join(tmpdir(), "footon-settings-race-"));
  try {
    const home = join(directory, "home"), database = join(directory, "footon.sqlite"), gate = join(directory, "go");
    mkdirSync(home, { mode: 0o700 });
    migrateStorage(database);
    const source = `
      import { existsSync, writeFileSync } from "node:fs";
      import { openStorage } from "@footon/storage";
      import { updateAppSettings } from "@footon/app";
      const storage = openStorage(process.env.TEST_DB_PATH);
      const ctx = { db: storage.db, home: process.env.TEST_HOME, now: () => new Date() };
      writeFileSync(process.env.TEST_READY, "ready");
      while (!existsSync(process.env.TEST_GATE)) await Bun.sleep(2);
      const kind = process.env.TEST_KIND;
      if (kind === "fdc") updateAppSettings(ctx, settings => ({ ...settings, fdcApiKey: "fixture-fdc" }));
      else updateAppSettings(ctx, settings => ({ ...settings, finalSurge: { ...settings.finalSurge, athlete: { email: "fixture@example.invalid", password: "fixture-password" } } }));
      storage.close();
    `;
    const children = (["fdc", "final-surge"] as const).map(kind => {
      const ready = join(directory, `${kind}.ready`);
      return Bun.spawn([process.execPath, "--eval", source], {
        env: { ...process.env, TEST_DB_PATH: database, TEST_HOME: home, TEST_GATE: gate, TEST_READY: ready, TEST_KIND: kind },
        stdout: "pipe", stderr: "pipe",
      });
    });
    for (const kind of ["fdc", "final-surge"]) {
      const ready = join(directory, `${kind}.ready`);
      for (let attempt = 0; attempt < 500 && !existsSync(ready); attempt++) await Bun.sleep(2);
      expect(existsSync(ready)).toBe(true);
    }
    writeFileSync(gate, "go");
    const results = await Promise.all(children.map(async child => ({
      code: await child.exited,
      stdout: await new Response(child.stdout).text(),
      stderr: await new Response(child.stderr).text(),
    })));
    expect(results.map(result => result.code)).toEqual([0, 0]);

    const { loadSettings } = await import("@footon/storage");
    const settings = loadSettings(home);
    expect(settings.fdcApiKey).toBe("fixture-fdc");
    expect(settings.finalSurge.athlete).toEqual({ email: "fixture@example.invalid", password: "fixture-password" });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
