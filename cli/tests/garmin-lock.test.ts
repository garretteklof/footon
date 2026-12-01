import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withGarminLock } from "../src/garmin";

let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

test("one Garmin job per athlete, and stale locks are reclaimed", async () => {
  directory = mkdtempSync(join(tmpdir(), "footon-lock-"));
  const tokenPath = join(directory, "garmin_tokens.json");

  let release!: () => void;
  const running = withGarminLock(tokenPath, () => new Promise<void>(resolve => { release = resolve; }));
  await Bun.sleep(10);
  await expect(withGarminLock(tokenPath, async () => "second")).rejects.toThrow("Another Footon Garmin command is running");
  release();
  expect(await running).toBeUndefined();
  expect(await withGarminLock(tokenPath, async () => "ok")).toBe("ok");

  // A lock left by a dead process must not block the timer forever.
  writeFileSync(join(directory, "sync.lock"), JSON.stringify({ pid: 999_999, at: new Date().toISOString() }));
  expect(await withGarminLock(tokenPath, async () => "reclaimed")).toBe("reclaimed");
});
