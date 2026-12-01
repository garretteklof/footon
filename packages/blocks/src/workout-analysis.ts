import type { ActivityLap } from "./activity-details";
import { usableMovingSeconds } from "./activities";
import type { RunningInput } from "./training-inputs";

export type IntensityZone = { zone: number; lowBoundary: number; seconds: number; share: number };
export type IntensityScheme = { signature: { zone: number; lowBoundary: number }[]; runs: number; totalZoneSeconds: number; zones: IntensityZone[]; warnings: string[] };
export type IntensityAxis = { runsWithUsableZones: number; runsWithKnownMovingTime: number; usableMovingSeconds: number; totalKnownMovingSeconds: number; schemes: IntensityScheme[]; exclusions: Record<string, number> };
export type IntensitySummary = { eligibleRuns: number; heartRate: IntensityAxis; power: IntensityAxis };

function compareZoneSignatures(a: { zone: number; lowBoundary: number }[], b: { zone: number; lowBoundary: number }[]) {
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const order = a[index].zone - b[index].zone || a[index].lowBoundary - b[index].lowBoundary;
    if (order !== 0) return order;
  }
  return a.length - b.length;
}

function summarizeAxis(inputs: RunningInput[], key: "heartRateZones" | "powerZones"): IntensityAxis {
  const groups = new Map<string, { signature: { zone: number; lowBoundary: number }[]; runs: number; totalZoneSeconds: number; seconds: number[]; warnings: Set<string> }>();
  const exclusions: Record<string, number> = {};
  let runsWithUsableZones = 0;
  let runsWithKnownMovingTime = 0;
  let usableMovingSeconds = 0;
  let totalKnownMovingSeconds = 0;
  const exclude = (reason: string) => { exclusions[reason] = (exclusions[reason] ?? 0) + 1; };
  for (const input of inputs) {
    const moving = input.activity.movingDurationSeconds;
    const knownMoving = moving !== null && moving > 0 && moving <= input.activity.durationSeconds;
    if (knownMoving) { runsWithKnownMovingTime++; totalKnownMovingSeconds += moving; }
    const component = input.detail[key];
    if (component.status !== "available") { exclude(component.status === "missing" ? "missing_zones" : "invalid_zones"); continue; }
    if (!knownMoving) { exclude(moving === null || moving <= 0 ? "missing_moving_time" : "invalid_moving_time"); continue; }
    const zones = component.value;
    const total = zones.reduce((sum, zone) => sum + zone.seconds, 0);
    if (total <= 0) { exclude("zero_zone_time"); continue; }
    if (zones.length < 2 || zones.some((zone, index) => zone.zone !== index + 1 || zone.lowBoundary === undefined || (index > 0 && zone.lowBoundary <= zones[index - 1].lowBoundary!))) {
      exclude("invalid_zone_scheme"); continue;
    }
    if (total < 0.8 * moving) { exclude("low_zone_coverage"); continue; }
    const tolerance = Math.max(5, 0.05 * moving);
    if (total > moving + tolerance) { exclude("zone_time_exceeds_moving"); continue; }
    runsWithUsableZones++;
    usableMovingSeconds += moving;
    const signature = zones.map(({ zone, lowBoundary }) => ({ zone, lowBoundary: lowBoundary! }));
    const signatureKey = JSON.stringify(signature);
    const group = groups.get(signatureKey) ?? { signature, runs: 0, totalZoneSeconds: 0, seconds: zones.map(() => 0), warnings: new Set<string>() };
    group.runs++;
    group.totalZoneSeconds += total;
    zones.forEach((zone, index) => { group.seconds[index] = group.seconds[index] + zone.seconds; });
    if (total > moving) group.warnings.add("zone_time_exceeds_moving");
    groups.set(signatureKey, group);
  }
  const schemes = [...groups.values()].map(group => ({
    signature: group.signature, runs: group.runs, totalZoneSeconds: group.totalZoneSeconds,
    zones: group.signature.map((entry, index) => ({ ...entry, seconds: group.seconds[index], share: group.seconds[index] / group.totalZoneSeconds })),
    warnings: [...group.warnings].sort(),
  })).sort((a, b) => b.runs - a.runs || compareZoneSignatures(a.signature, b.signature));
  return { runsWithUsableZones, runsWithKnownMovingTime, usableMovingSeconds, totalKnownMovingSeconds, schemes, exclusions };
}

/** Summarizes provider-reported zone time without inferring from average HR or merging schemes. */
export function summarizeIntensity(inputs: RunningInput[]): IntensitySummary {
  return { eligibleRuns: inputs.length, heartRate: summarizeAxis(inputs, "heartRateZones"), power: summarizeAxis(inputs, "powerZones") };
}

export type WorkoutRole = "faster" | "slower" | "early" | "middle" | "late" | "steady";
export type WorkoutSegment = { startLap: number; endLap: number; role: WorkoutRole; distanceMeters: number; movingSeconds: number };
export type WorkoutDescription = {
  label: "unknown" | "repeated_efforts" | "progression" | "steady" | "variable";
  reason?: "missing_laps" | "invalid_laps" | "too_few_laps" | "lap_coverage_mismatch";
  lapPattern: "distance_grid" | "variable" | "unknown";
  lapCount: number;
  segments: WorkoutSegment[];
  evidence: { lapCoverageDistance: number | null; lapCoverageMovingTime: number | null; gridPresetMeters: number | null; rule: string | null; provenance: "fact" | "derived" | "inferred" };
  thresholds: { lapCountAtLeast4: boolean; orderedAndValidLaps: boolean; distanceCoverageWithin90To110: boolean | null; movingCoverageWithin90To110: boolean | null; gridMatchRatio: number | null; repeatedEffortsMatched: boolean | null; progressionLateToEarlyRatio: number | null; progressionStrictlyIncreasing: boolean | null; weightedSpeedCoefficientVariation: number | null };
};

type PreparedLap = ActivityLap & { movingSeconds: number; speed: number };
const grids = [1000, 1609.344, 500, 804.672];

function gridMatch(lapRows: readonly { distanceMeters: number }[]) {
  if (!lapRows.length) return { ratio: 0, preset: null };
  const ratios = grids.map(grid => lapRows.filter(lap => Math.abs(lap.distanceMeters / grid - 1) <= 0.05).length / lapRows.length);
  return { ratio: Math.max(...ratios), preset: grids.find((_grid, index) => ratios[index] >= 0.8) ?? null };
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
}
function segment(laps: PreparedLap[], start: number, end: number, role: WorkoutRole): WorkoutSegment {
  const selected = laps.slice(start, end);
  return {
    startLap: selected[0].index, endLap: selected[selected.length - 1].index, role,
    distanceMeters: selected.reduce((sum, lap) => sum + lap.distanceMeters, 0),
    movingSeconds: selected.reduce((sum, lap) => sum + lap.movingSeconds, 0),
  };
}
function speed(laps: PreparedLap[]) {
  return laps.reduce((sum, lap) => sum + lap.distanceMeters, 0) / laps.reduce((sum, lap) => sum + lap.movingSeconds, 0);
}

function repeatedEfforts(laps: PreparedLap[]): WorkoutSegment[] | undefined {
  const matches: { fastCount: number; start: number; span: number; segments: WorkoutSegment[] }[] = [];
  for (let start = 0; start < laps.length; start++) {
    for (let end = start + 5; end <= laps.length; end++) {
      const span = laps.slice(start, end);
      if (gridMatch(span).preset) continue;
      const fast = span.filter((_lap, offset) => offset % 2 === 0);
      const slow = span.filter((_lap, offset) => offset % 2 === 1);
      const paired = fast.every((lap, offset) => {
        const index = start + offset * 2;
        return (index === start || lap.speed >= laps[index - 1].speed * 1.12)
          && (index + 1 >= end || lap.speed >= laps[index + 1].speed * 1.12);
      });
      if (fast.length < 3 || !paired || median(fast.map(lap => lap.speed)) < median(slow.map(lap => lap.speed)) * 1.15) continue;
      const consistent = (values: number[]) => values.every(value => Math.abs(value / median(values) - 1) <= 0.25);
      if (!consistent(fast.map(lap => lap.distanceMeters)) && !consistent(fast.map(lap => lap.movingSeconds))) continue;
      const segments: WorkoutSegment[] = [];
      for (let offset = 0; offset < span.length;) {
        const role = offset % 2 === 0 ? "faster" : "slower";
        let next = offset + 1;
        while (next < span.length && (next % 2 === 0 ? "faster" : "slower") === role) next++;
        segments.push(segment(laps, start + offset, start + next, role));
        offset = next;
      }
      matches.push({ fastCount: fast.length, start, span: end - start, segments });
    }
  }
  matches.sort((a, b) => b.fastCount - a.fastCount || a.start - b.start || b.span - a.span);
  return matches[0]?.segments;
}

function base(label: WorkoutDescription["label"], lapCount: number, reason?: WorkoutDescription["reason"]): WorkoutDescription {
  return { label, ...(reason ? { reason } : {}), lapPattern: "unknown", lapCount, segments: [],
    evidence: { lapCoverageDistance: null, lapCoverageMovingTime: null, gridPresetMeters: null, rule: null, provenance: "fact" },
    thresholds: { lapCountAtLeast4: lapCount >= 4, orderedAndValidLaps: false, distanceCoverageWithin90To110: null, movingCoverageWithin90To110: null, gridMatchRatio: null, repeatedEffortsMatched: null, progressionLateToEarlyRatio: null, progressionStrictlyIncreasing: null, weightedSpeedCoefficientVariation: null } };
}

/** Describes only supported split-level structure; all intervals remain inferences, not workout intent. */
export function describeWorkout(input: RunningInput): WorkoutDescription {
  const detail = input.detail.laps;
  if (detail.status === "missing") return base("unknown", 0, "missing_laps");
  if (detail.status === "invalid") return base("unknown", 0, "invalid_laps");
  const raw = detail.value;
  if (raw.length < 4) return base("unknown", raw.length, "too_few_laps");
  const valid = raw.every((lap, index) => lap.index === index + 1 && lap.distanceMeters > 0 && lap.movingDurationSeconds !== undefined && lap.movingDurationSeconds > 0 && lap.movingDurationSeconds <= lap.durationSeconds + 1);
  if (!valid) return base("unknown", raw.length, "invalid_laps");
  const totalDistance = input.activity.distanceMeters;
  const totalMoving = usableMovingSeconds(input.activity);
  const prepared = raw.map(lap => ({ ...lap, movingSeconds: lap.movingDurationSeconds!, speed: lap.distanceMeters / lap.movingDurationSeconds! }));
  const interiors = prepared.slice(1, -1);
  const typicalDistance = median(interiors.map(lap => lap.distanceMeters));
  const firstTrim = prepared[0].distanceMeters < typicalDistance * 0.5;
  const lastTrim = prepared[prepared.length - 1].distanceMeters < typicalDistance * 0.5;
  const laps = prepared.slice(firstTrim ? 1 : 0, lastTrim ? -1 : undefined);
  const grid = gridMatch(laps);
  const gridPreset = grid.preset;
  const lapPattern = gridPreset ? "distance_grid" as const : "variable" as const;
  if (!(totalDistance && totalDistance > 0) || totalMoving === null) return {
    ...base("unknown", raw.length, "lap_coverage_mismatch"), lapPattern,
    evidence: { lapCoverageDistance: null, lapCoverageMovingTime: null, gridPresetMeters: gridPreset, rule: null, provenance: "fact" },
    thresholds: { ...base("unknown", raw.length).thresholds, lapCountAtLeast4: laps.length >= 4, orderedAndValidLaps: true, gridMatchRatio: grid.ratio },
  };
  const lapDistance = raw.reduce((sum, lap) => sum + lap.distanceMeters, 0);
  const lapMoving = raw.reduce((sum, lap) => sum + lap.movingDurationSeconds!, 0);
  const distanceCoverage = lapDistance / totalDistance;
  const movingCoverage = lapMoving / totalMoving;
  const coverageThresholds = {
    lapCountAtLeast4: laps.length >= 4, orderedAndValidLaps: true,
    distanceCoverageWithin90To110: distanceCoverage >= 0.9 && distanceCoverage <= 1.1,
    movingCoverageWithin90To110: movingCoverage >= 0.9 && movingCoverage <= 1.1,
  };
  if (!coverageThresholds.distanceCoverageWithin90To110 || !coverageThresholds.movingCoverageWithin90To110) return {
    ...base("unknown", raw.length, "lap_coverage_mismatch"), lapPattern,
    evidence: { lapCoverageDistance: distanceCoverage, lapCoverageMovingTime: movingCoverage, gridPresetMeters: gridPreset, rule: null, provenance: "fact" },
    thresholds: { ...base("unknown", raw.length).thresholds, ...coverageThresholds, gridMatchRatio: grid.ratio },
  };
  if (laps.length < 4) return {
    ...base("unknown", raw.length, "too_few_laps"), lapPattern,
    evidence: { lapCoverageDistance: distanceCoverage, lapCoverageMovingTime: movingCoverage, gridPresetMeters: gridPreset, rule: null, provenance: "fact" },
    thresholds: { ...base("unknown", raw.length).thresholds, ...coverageThresholds, gridMatchRatio: grid.ratio },
  };
  const totalTime = laps.reduce((sum, lap) => sum + lap.movingSeconds, 0);
  const mean = laps.reduce((sum, lap) => sum + lap.speed * lap.movingSeconds, 0) / totalTime;
  const sd = Math.sqrt(laps.reduce((sum, lap) => sum + lap.movingSeconds * (lap.speed - mean) ** 2, 0) / totalTime);
  const weightedSpeedCoefficientVariation = sd / mean;
  const third = Math.floor(laps.length / 3);
  const early = laps.slice(0, third); const middle = laps.slice(third, laps.length - third); const late = laps.slice(laps.length - third);
  const progressionStrictlyIncreasing = early.length > 0 && middle.length > 0 && late.length > 0 && speed(early) < speed(middle) && speed(middle) < speed(late);
  const progressionLateToEarlyRatio = early.length > 0 ? speed(late) / speed(early) : null;
  const progressionMatched = progressionStrictlyIncreasing && progressionLateToEarlyRatio !== null && progressionLateToEarlyRatio >= 1.08;
  let label: WorkoutDescription["label"] = "variable";
  let rule: string | null = null;
  let segments: WorkoutSegment[] = [];
  const repeats = repeatedEfforts(laps);
  if (repeats) { label = "repeated_efforts"; rule = "repeated_efforts"; segments = repeats; }
  else if (progressionMatched) {
    label = "progression"; rule = "progression"; segments = [segment(laps, 0, third, "early"), segment(laps, third, laps.length - third, "middle"), segment(laps, laps.length - third, laps.length, "late")];
  } else if (weightedSpeedCoefficientVariation <= 0.06) {
    label = "steady"; rule = "steady"; segments = [segment(laps, 0, laps.length, "steady")];
  }
  return { label, lapPattern, lapCount: raw.length, segments,
    evidence: { lapCoverageDistance: distanceCoverage, lapCoverageMovingTime: movingCoverage, gridPresetMeters: gridPreset, rule, provenance: rule ? "inferred" : "derived" },
    thresholds: { ...coverageThresholds, gridMatchRatio: grid.ratio, repeatedEffortsMatched: gridPreset ? null : repeats !== undefined, progressionLateToEarlyRatio, progressionStrictlyIncreasing, weightedSpeedCoefficientVariation } };
}
