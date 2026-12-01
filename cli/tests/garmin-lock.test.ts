import { afterEach, expect, test } from "bun:test";
import { addAthlete, claimGarmin, migrateDatabase, openStorage, syncClaims, type StorageConnection } from "@footon/storage";
import { withGarminClaim } from "../src/garmin";

let storage: StorageConnection | undefined;
afterEach(() => { storage?.close(); storage = undefined; });

function fixture() {
  storage = openStorage(":memory:");
  migrateDatabase(storage.db);
  addAthlete(storage.db, { id: "alex", name: "Alex", timezone: "UTC" });
  return storage;
}

test("one Garmin operation per athlete and dead-process claims are recovered", async () => {
  const { db } = fixture();
  let finish!: () => void;
  const running = withGarminClaim(db, "alex", () => new Promise<void>(resolve => { finish = resolve; }));
  await Bun.sleep(10);
  await expect(withGarminClaim(db, "alex", async () => "second")).rejects.toThrow("Another Footon Garmin command is running");
  finish();
  expect(await running).toBeUndefined();
  expect(await withGarminClaim(db, "alex", async () => "ok")).toBe("ok");

  expect(claimGarmin(db, "alex", "dead-process")).toBeDefined();
  db.update(syncClaims).set({ pid: 999_999 }).run();
  expect(await withGarminClaim(db, "alex", async () => "reclaimed")).toBe("reclaimed");
});
