import type { Observation } from "./observations";
import { type VitalsMetric, type VitalsUnit } from "./schema";

export type BaselinePeriod = { sampleDays: number; median: number | null; iqr: number | null; lastDate: string | null };
export type VitalBaseline = {
  metric: VitalsMetric;
  source: string | null;
  unit: VitalsUnit;
  referenceDate: string;
  status: "available" | "insufficient_data";
  baseline: BaselinePeriod;
  recent: BaselinePeriod;
  delta: number | null;
};
export type DailyBaselineQuery = { referenceDate: string; metrics?: readonly VitalsMetric[] };

type Series = { source: string; unit: VitalsUnit; baseline: Map<string, Observation>; recent: Map<string, Observation> };

const DEFAULT_METRICS: VitalsMetric[] = ["resting_heart_rate", "hrv_rmssd", "sleep_duration", "body_weight", "vo2max", "training_readiness"];
const unitFor: Record<VitalsMetric, VitalsUnit> = {
  body_weight: "kg", resting_heart_rate: "bpm", hrv_rmssd: "ms", sleep_duration: "minutes",
  vo2max: "ml/kg/min", training_readiness: "score_0_100", fatigue: "score_0_10", soreness: "score_0_10", recovery: "score_0_10",
};
const median = (values: readonly number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const position = p * (sorted.length - 1);
  const lower = Math.floor(position), upper = Math.ceil(position);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}
function period(observations: Map<string, Observation>): BaselinePeriod {
  const values = [...observations.values()].map(row => row.value);
  const q1 = percentile(values, 0.25), q3 = percentile(values, 0.75);
  return {
    sampleDays: observations.size,
    median: median(values),
    iqr: q1 === null || q3 === null ? null : q3 - q1,
    lastDate: observations.size ? [...observations.keys()].sort().at(-1)! : null,
  };
}
function rank(a: Series, b: Series) {
  return b.baseline.size - a.baseline.size || b.recent.size - a.recent.size || a.source.localeCompare(b.source) || a.unit.localeCompare(b.unit);
}

/** Pure, same-source daily physiology summaries; same-day/future observations are excluded. */
export function summarizeDailyBaselines(observations: readonly Observation[], query: DailyBaselineQuery): VitalBaseline[] {
  const reference = Temporal.PlainDate.from(query.referenceDate);
  const baselineStart = reference.subtract({ days: 35 }).toString();
  const baselineEnd = reference.subtract({ days: 8 }).toString();
  const recentEnd = reference.subtract({ days: 1 }).toString();
  const requested = query.metrics ?? DEFAULT_METRICS;
  return requested.map(metric => {
    const groups = new Map<string, Series>();
    for (const row of observations) {
      if (row.metric !== metric || row.localDate < baselineStart || row.localDate > recentEnd) continue;
      const key = JSON.stringify([row.source, row.unit]);
      let series = groups.get(key);
      if (!series) {
        series = { source: row.source, unit: row.unit, baseline: new Map(), recent: new Map() };
        groups.set(key, series);
      }
      const days = row.localDate <= baselineEnd ? series.baseline : series.recent;
      const existing = days.get(row.localDate);
      if (!existing || row.observedAt > existing.observedAt || (row.observedAt === existing.observedAt && row.id.localeCompare(existing.id) < 0)) {
        days.set(row.localDate, row);
      }
    }
    const series = [...groups.values()].sort(rank);
    const selected = series.find(item => item.baseline.size >= 14 && item.recent.size >= 3) ?? series[0];
    const baseline = period(selected?.baseline ?? new Map());
    const recent = period(selected?.recent ?? new Map());
    const status = selected !== undefined && selected.baseline.size >= 14 && selected.recent.size >= 3 ? "available" : "insufficient_data";
    return {
      metric,
      source: selected?.source ?? null,
      unit: selected?.unit ?? unitFor[metric],
      referenceDate: reference.toString(),
      status,
      baseline,
      recent,
      delta: status === "available" ? recent.median! - baseline.median! : null,
    };
  });
}
