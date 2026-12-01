import { afterEach, expect, test } from "bun:test";
import { GarminRateLimitError } from "@footon/garmin";
import { addAthlete, migrateDatabase, openStorage, type StorageConnection } from "@footon/storage";
import { chunkDateRange, runGarminHistorySync, type GarminHistoryClient } from "../src/sync";

const connections: StorageConnection[] = [];
afterEach(() => { for (const connection of connections.splice(0)) connection.close(); });

function fixture() {
  const storage = openStorage(":memory:");
  migrateDatabase(storage.db);
  connections.push(storage);
  const users = [
    { id: "alice", name: "Alice", timezone: "UTC" },
    { id: "bob", name: "Bob", timezone: "UTC" },
  ];
  for (const user of users) addAthlete(storage.db, user);
  storage.sqlite.query("INSERT INTO identities (platform, external_id, user_id) VALUES ('garmin','101','alice')").run();
  return { db: storage.db, sqlite: storage.sqlite, users };
}

const key = (date: string) => Number(date.replaceAll("-", ""));

function fakeHistory(options: {
  oldest?: string;
  total?: number;
  sleepFrom?: string;
  rateLimit?: { times: number; retryAfter?: number };
} = {}) {
  const calls: { dataset: string; start: string; end: string }[] = [];
  const oldest = options.oldest ?? "2024-06-05";
  let limited = options.rateLimit?.times ?? 0;
  const record = (dataset: string, start: string | Date, end?: string | Date) =>
    calls.push({ dataset, start: String(start), end: String(end) });

  const garmin: GarminHistoryClient = {
    profile: { get: async () => ({ profileId: 101 }) },
    activities: {
      count: async () => options.total ?? 3,
      list: async () => [{
        activityId: 1, activityName: "First run", startTimeLocal: `${oldest} 09:00:00`, startTimeGMT: `${oldest} 15:00:00`,
        activityType: { typeKey: "running" }, distance: 5000, duration: 1800,
      }],
      listByDate: async (start, end) => {
        record("activities", start, end);
        if (limited > 0) { limited--; throw new GarminRateLimitError("Rate limited by Garmin", options.rateLimit?.retryAfter); }
        return [{
          activityId: key(String(start)), activityName: "Run", startTimeGMT: `${String(start)}T12:00:00Z`,
          startTimeLocal: `${String(start)}T07:00:00`, activityType: { typeKey: "running" }, distance: 5000, duration: 1800,
        }];
      },
    },
    wellness: {
      restingHeartRate: async (start, end) => {
        record("resting_heart_rate", start, end);
        return [{ calendarDate: String(start), value: 52 }];
      },
      hrvRange: async (start, end) => {
        record("hrv_rmssd", start, end);
        return { hrvSummaries: [{ calendarDate: String(start), lastNightAvg: 42 }] };
      },
      sleepDaily: async (start, end) => {
        record("sleep_duration", start, end);
        if (options.sleepFrom && String(start) < options.sleepFrom) return [];
        return [{ calendarDate: String(start), values: { totalSleepTimeInSeconds: 28_800 } }];
      },
    },
    weight: {
      list: async (start, end) => {
        record("body_weight", start, end);
        return { dailyWeightSummaries: [{ summaryDate: String(start), allWeightMetrics: [{
          samplePk: key(String(start)), calendarDate: String(start), timestampGMT: Date.parse(`${String(start)}T14:00:00Z`), weight: 72_500,
        }] }] };
      },
    },
  };
  return { garmin, calls };
}

const now = new Date("2024-07-10T12:00:00Z");

test("discovers the provider-reported boundary and chunks full history into bounded windows", async () => {
  const x = fixture();
  const source = fakeHistory({ oldest: "2024-06-05", total: 3 });
  const progress: string[] = [];
  const report = await runGarminHistorySync({
    db: x.db, user: x.users[0], garmin: source.garmin, all: true, now, chunkDays: 15, onProgress: message => progress.push(message),
  });

  expect(report.history).toMatchObject({ startDate: "2024-06-05", source: "oldest-activity", estimated: true });
  expect(report.range).toEqual({ startDate: "2024-06-05", endDate: "2024-07-10" });
  expect(report.windows).toEqual({ total: 3, queried: 3, skipped: 0 });
  expect(report.totals.imported).toBeGreaterThan(0);
  expect(report.outcomes.activities).toBe("complete");
  expect(report.coverage?.activities).toMatchObject({ queriedFrom: "2024-06-05", queriedTo: "2024-07-10", queriedDays: 36 });
  expect(report.limitations?.[0]).toContain("estimated");
  expect(report.issues).toEqual([]);

  const windows = source.calls.filter(call => call.dataset === "activities");
  expect(windows).toHaveLength(3);
  for (const call of windows) expect(chunkDateRange({ startDate: call.start, endDate: call.end }).length).toBe(1);
  expect(progress.some(message => message.includes("window 2/3"))).toBe(true);
});

test("resumes from the coverage ledger instead of repeating completed windows", async () => {
  const x = fixture();
  const done = new Date().toISOString();
  for (const dataset of ["activities", "resting_heart_rate", "hrv_rmssd", "sleep_duration", "body_weight"]) {
    x.sqlite.query("INSERT INTO sync_attempts (user_id, provider, dataset, start_date, end_date, attempted_at, status) VALUES (?, 'garmin', ?, '2024-06-05', '2024-06-19', ?, 'complete')")
      .run("alice", dataset, done);
  }
  const source = fakeHistory();
  const report = await runGarminHistorySync({ db: x.db, user: x.users[0], garmin: source.garmin, all: true, now, chunkDays: 15 });

  expect(report.windows).toEqual({ total: 3, queried: 2, skipped: 1 });
  expect(source.calls.some(call => call.start === "2024-06-05")).toBe(false);
  expect(source.calls.map(call => call.start)).toContain("2024-06-20");
});

test("retries rate limits with Retry-After and reports exhausted retries without losing other datasets", async () => {
  const x = fixture();
  const waits: number[] = [];
  const retried = fakeHistory({ rateLimit: { times: 1, retryAfter: 2 } });
  const report = await runGarminHistorySync({
    db: x.db, user: x.users[0], garmin: retried.garmin, all: true, now, chunkDays: 15,
    wait: async ms => { waits.push(ms); },
  });
  expect(waits).toEqual([2000]);
  expect(report.outcomes.activities).toBe("complete");
  expect(report.issues).toEqual([]);

  const y = fixture();
  const exhausted = fakeHistory({ rateLimit: { times: 99, retryAfter: 3600 } });
  const waitsBefore = waits.length;
  const failed = await runGarminHistorySync({
    db: y.db, user: y.users[0], garmin: exhausted.garmin, all: true, now, chunkDays: 15,
    wait: async ms => { waits.push(ms); },
  });
  expect(failed.outcomes.activities).toBe("failed");
  expect(failed.stop).toEqual({ kind: "throttle", message: expect.any(String), retryAfter: "2024-07-10T13:00:00.000Z" });
  // A long Retry-After defers the account instead of waiting or retrying earlier.
  expect(waits).toHaveLength(waitsBefore);
  expect(exhausted.calls.filter(call => call.dataset === "activities")).toHaveLength(1);
  expect(exhausted.calls.some(call => call.dataset === "body_weight")).toBe(false);
  expect(failed.outcomes.body_weight).toBe("unattempted");

  // The provider-level cooldown makes the next run contact nothing.
  const before = exhausted.calls.length;
  const cooled = await runGarminHistorySync({
    db: y.db, user: y.users[0], garmin: exhausted.garmin, all: true, now: new Date("2024-07-10T12:30:00Z"), chunkDays: 15,
  });
  expect(exhausted.calls).toHaveLength(before);
  expect(cooled.stop).toMatchObject({ kind: "throttle", retryAfter: "2024-07-10T13:00:00.000Z" });
  expect(cooled.outcomes.activities).toBe("unattempted");
});

test("falls back to a bounded default horizon when Garmin reports no activities", async () => {
  const x = fixture();
  const source = fakeHistory({ total: 0 });
  const report = await runGarminHistorySync({ db: x.db, user: x.users[0], garmin: source.garmin, all: true, now });

  expect(report.history).toMatchObject({ startDate: "2014-07-14", source: "default-horizon", estimated: true });
  expect(report.limitations).toEqual([expect.stringContaining("estimated")]);
});

test("reports leading empty windows as a provider limitation and skips them on rerun", async () => {
  const x = fixture();
  const source = fakeHistory({ sleepFrom: "2024-06-20" });
  const first = await runGarminHistorySync({ db: x.db, user: x.users[0], garmin: source.garmin, all: true, now, chunkDays: 15 });

  expect(first.coverage?.sleep_duration).toMatchObject({ queriedFrom: "2024-06-05", emptyWindows: 1 });
  expect(first.limitations?.some(note => note.includes("no sleep records"))).toBe(true);

  const before = source.calls.length;
  const second = await runGarminHistorySync({ db: x.db, user: x.users[0], garmin: source.garmin, all: true, now, chunkDays: 15 });
  expect(second.windows).toEqual({ total: 3, queried: 0, skipped: 3 });
  expect(source.calls.length).toBe(before);
  expect(second.totals).toEqual({ imported: 0, updated: 0, unchanged: 0, skipped: 0, failed: 0 });
});

test("rejects an explicit range without endpoints and bounds each chunk", () => {
  expect(chunkDateRange({ startDate: "2024-01-01", endDate: "2024-03-15" }, 30).map(window => window.endDate))
    .toEqual(["2024-01-30", "2024-02-29", "2024-03-15"]);
  expect(() => chunkDateRange({ startDate: "2024-03-15", endDate: "2024-01-01" })).toThrow("start date must not be after end date");
});

test("a mid-history throttle preserves completed windows and resumes from them", async () => {
  const x = fixture();
  const source = fakeHistory();
  const original = source.garmin.activities.listByDate;
  let activityCalls = 0;
  source.garmin.activities.listByDate = async (start, end) => {
    if (++activityCalls === 2) throw new GarminRateLimitError("rate limited", 3600);
    return original(start, end);
  };
  const first = await runGarminHistorySync({ db: x.db, user: x.users[0], garmin: source.garmin, all: true, now, chunkDays: 15 });

  expect(first.stop).toMatchObject({ kind: "throttle", retryAfter: "2024-07-10T13:00:00.000Z" });
  expect(first.windows?.queried).toBe(2);
  expect(first.coverage?.activities).toMatchObject({ queriedFrom: "2024-06-05", queriedTo: "2024-06-19" });

  const resumedSource = fakeHistory();
  const resumed = await runGarminHistorySync({
    db: x.db, user: x.users[0], garmin: resumedSource.garmin, all: true, now: new Date("2024-07-10T14:00:00Z"), chunkDays: 15,
  });
  expect(resumed.stop).toBeUndefined();
  expect(resumed.windows).toEqual({ total: 3, queried: 2, skipped: 1 });
  expect(resumedSource.calls.some(call => call.dataset === "activities" && call.start === "2024-06-05")).toBe(false);
});

test("counts overlapping queried windows once", async () => {
  const x = fixture();
  x.sqlite.query("INSERT INTO sync_attempts (user_id, provider, dataset, start_date, end_date, attempted_at, status) VALUES ('alice', 'garmin', 'activities', '2024-07-05', '2024-07-10', ?, 'complete')")
    .run(now.toISOString());
  const source = fakeHistory();
  const report = await runGarminHistorySync({ db: x.db, user: x.users[0], garmin: source.garmin, all: true, now, chunkDays: 15 });

  expect(report.coverage?.activities).toMatchObject({ queriedFrom: "2024-06-05", queriedTo: "2024-07-10", queriedDays: 36, windows: 3 });
  expect(source.calls.some(call => call.dataset === "activities" && call.start === "2024-07-05")).toBe(false);
});
