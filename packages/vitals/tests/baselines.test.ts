import { expect, test } from "bun:test";
import { summarizeDailyBaselines, type Observation } from "../src/index";

const date = (month: string, day: number) => "2026-" + month + "-" + String(day).padStart(2, "0");
function observation(id: string, metric: Observation["metric"], value: number, localDate: string, source = "garmin", unit: Observation["unit"] = "bpm", observedAt = localDate + "T12:00:00.000Z"): Observation {
  return { id, userId: "alice", metric, value, unit, localDate, observedAt, source, sourceKey: null, timezone: "UTC", note: "must not escape" };
}

test("daily baselines use seven recent and 28 non-overlapping prior dates with medians and interpolated IQR", () => {
  const rows = [
    ...Array.from({ length: 14 }, (_, i) => observation("b" + i, "resting_heart_rate", i + 1, Temporal.PlainDate.from("2026-09-20").add({ days: i * 2 }).toString())),
    ...[10, 20, 30, 40].map((value, i) => observation("r" + i, "resting_heart_rate", value, date("10", 18 + i * 2))),
    observation("same-day", "resting_heart_rate", 900, date("10", 25)),
    observation("future", "resting_heart_rate", 901, date("10", 26)),
  ];
  const [result] = summarizeDailyBaselines(rows, { referenceDate: date("10", 25), metrics: ["resting_heart_rate"] });
  expect(result).toMatchObject({
    metric: "resting_heart_rate", source: "garmin", unit: "bpm", status: "available",
    baseline: { sampleDays: 14, median: 7.5, iqr: 6.5 },
    recent: { sampleDays: 4, median: 25, iqr: 15 },
    delta: 17.5,
  });
});

test("latest reading wins within each source and local day; exact timestamp ties use UUID ascending", () => {
  const rows = [
    ...Array.from({ length: 14 }, (_, i) => observation("b" + i, "hrv_rmssd", 40, date("09", i + 1), "device", "ms")),
    ...[80, 80, 90].map((value, i) => observation("r" + i, "hrv_rmssd", value, date("10", i + 1), "device", "ms")),
    observation("z-late", "hrv_rmssd", 99, date("10", 1), "device", "ms", date("10", 1) + "T13:00:00.000Z"),
    observation("a-tie", "hrv_rmssd", 60, date("10", 1), "device", "ms", date("10", 1) + "T13:00:00.000Z"),
    observation("other-source", "hrv_rmssd", 7, date("10", 1), "manual", "ms"),
  ];
  const [result] = summarizeDailyBaselines(rows, { referenceDate: date("10", 4), metrics: ["hrv_rmssd"] });
  expect(result).toMatchObject({ source: "device", baseline: { sampleDays: 14, median: 40 }, recent: { sampleDays: 3, median: 80 }, status: "available" });
});

test("sparse readiness abstains, reports sample days and does not merge source series", () => {
  const rows = [
    ...Array.from({ length: 13 }, (_, i) => observation("b" + i, "training_readiness", 40, date("09", i + 1), "garmin", "score_0_100")),
    ...Array.from({ length: 3 }, (_, i) => observation("r" + i, "training_readiness", 50, date("10", i + 1), "garmin", "score_0_100")),
    ...Array.from({ length: 14 }, (_, i) => observation("m" + i, "training_readiness", 60, date("09", i + 1), "manual", "score_0_100")),
  ];
  const [result] = summarizeDailyBaselines(rows, { referenceDate: date("10", 4), metrics: ["training_readiness"] });
  expect(result).toMatchObject({ source: "manual", status: "insufficient_data", baseline: { sampleDays: 14 }, recent: { sampleDays: 0 }, delta: null });
});

test("qualifying source series rank by sample days then lexical source without pooling", () => {
  const rows = [
    ...Array.from({ length: 14 }, (_, i) => observation("z-b" + i, "resting_heart_rate", 40, date("09", i + 1), "zeta")),
    ...Array.from({ length: 4 }, (_, i) => observation("z-r" + i, "resting_heart_rate", 50, date("10", i + 1), "zeta")),
    ...Array.from({ length: 14 }, (_, i) => observation("a-b" + i, "resting_heart_rate", 60, date("09", i + 1), "alpha")),
    ...Array.from({ length: 4 }, (_, i) => observation("a-r" + i, "resting_heart_rate", 70, date("10", i + 1), "alpha")),
  ];
  const [result] = summarizeDailyBaselines(rows, { referenceDate: date("10", 5), metrics: ["resting_heart_rate"] });
  expect(result).toMatchObject({ source: "alpha", baseline: { sampleDays: 14 }, recent: { sampleDays: 4 }, status: "available" });
});

test("even-sized medians and empty metrics remain unavailable instead of becoming zero", () => {
  const rows = [
    ...Array.from({ length: 14 }, (_, i) => observation("b" + i, "sleep_duration", 100 + i, date("09", i + 1), "manual", "minutes")),
    ...Array.from({ length: 4 }, (_, i) => observation("r" + i, "sleep_duration", 200 + i * 2, date("10", i + 1), "manual", "minutes")),
  ];
  const [sleep, weight] = summarizeDailyBaselines(rows, { referenceDate: date("10", 5), metrics: ["sleep_duration", "body_weight"] });
  expect(sleep).toMatchObject({ baseline: { median: 106.5, iqr: 6.5 }, recent: { median: 203, iqr: 3 }, delta: 96.5 });
  expect(weight).toMatchObject({ source: null, status: "insufficient_data", baseline: { sampleDays: 0, median: null }, recent: { sampleDays: 0, median: null }, delta: null });
});
