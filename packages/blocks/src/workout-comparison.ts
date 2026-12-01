import { describeWorkout, type WorkoutDescription } from "./workout-analysis";
import { usableMovingSeconds, paceSecondsPerKm } from "./activities";
import type { RunningInput } from "./training-inputs";
import type { ActivityZones } from "./activity-details";
import { addDays } from "./time";

type NumericSummary = { median: number; lowerQuartile: number; upperQuartile: number; delta: number | null };
export type RunningPaceSummary = { medianSecondsPerKm: number; lowerQuartileSecondsPerKm: number; upperQuartileSecondsPerKm: number; deltaSecondsPerKm: number | null };
export type RunningHeartRateSummary = { medianBpm: number; lowerQuartileBpm: number; upperQuartileBpm: number; deltaBpm: number | null };
export type RunningBaseline =
  | { status: "available"; source: string; matches: number; distinctDates: number; dates: string[]; activityIds: string[]; heartRateMatches: number; heartRateDistinctDates: number; heartRateDates: string[]; terrain: "matched" | "terrain_unmatched"; pace: RunningPaceSummary; averageHeartRateBpm: RunningHeartRateSummary | null }
  | { status: "insufficient_data"; reason: "invalid_target_pace" | "insufficient_matches"; source: string | null; matches: number; distinctDates: number; dates: string[]; activityIds: string[]; heartRateMatches: number; heartRateDistinctDates: number; heartRateDates: string[]; terrain: "matched" | "terrain_unmatched"; pace: null; averageHeartRateBpm: null };
export type SimilarWorkout = { activity: RunningInput["activity"]; score: number; distancePenalty: number; terrainPenalty: number; shapePenalty: number; paceSecondsPerKm: number; pattern: WorkoutDescription["label"] };
export type SimilarWorkouts = { status: "available" | "insufficient_data"; reason?: "invalid_target_pace"; candidateCount: number; matches: SimilarWorkout[] };
export type WorkoutComparison = {
  target: RunningInput["activity"]; reference: RunningInput["activity"];
  structures: { target: WorkoutDescription; reference: WorkoutDescription };
  differences: { distanceMeters: number | null; movingSeconds: number | null; paceSecondsPerKm: number | null; averageHeartRateBpm: number | null };
  similarityGates: { priorDay: boolean; sameSource: boolean; validPace: boolean; distance: boolean; movingTime: boolean };
  comparisonQuality: string[];
  context: { terrain: "matched" | "different" | "unknown"; climbingDensityMetersPerKm: [number | null, number | null]; temperatureC: [number | null, number | null]; windSpeedKph: [number | null, number | null]; flags: string[] };
  zoneShareDifferences: { heartRate: number[] | null; power: number[] | null } | null;
};

function pace(input: RunningInput): number | null {
  return paceSecondsPerKm(input.activity);
}
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
}
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const pos = p * (sorted.length - 1);
  const lower = Math.floor(pos); const upper = Math.ceil(pos);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (pos - lower);
}
function summary(values: number[], target: number | null): NumericSummary {
  const center = median(values);
  return { median: center, lowerQuartile: percentile(values, 0.25), upperQuartile: percentile(values, 0.75), delta: target === null ? null : target - center };
}

function paceSummary(values: number[], target: number): RunningPaceSummary {
  const value = summary(values, target);
  return { medianSecondsPerKm: value.median, lowerQuartileSecondsPerKm: value.lowerQuartile, upperQuartileSecondsPerKm: value.upperQuartile, deltaSecondsPerKm: value.delta };
}
function heartRateSummary(values: number[], target: number | null): RunningHeartRateSummary {
  const value = summary(values, target);
  return { medianBpm: value.median, lowerQuartileBpm: value.lowerQuartile, upperQuartileBpm: value.upperQuartile, deltaBpm: value.delta };
}

/** Uses only same-source, prior, distance-matched runs from the 56-day as-of window. */
export function buildRunningBaseline(target: RunningInput, inputs: RunningInput[]): RunningBaseline {
  const targetPace = pace(target);
  const targetDistance = target.activity.distanceMeters;
  const terrainKnown = targetDistance !== null && targetDistance > 0 && target.activity.elevationGainMeters !== null;
  const candidates = targetPace === null || targetDistance === null || targetDistance <= 0 ? [] : inputs.filter(input => {
    const distance = input.activity.distanceMeters;
    if (input.activity.source !== target.activity.source || input.activity.localDate < addDays(target.activity.localDate, -56) || input.activity.localDate >= target.activity.localDate || pace(input) === null || distance === null || distance < targetDistance * 0.75 || distance > targetDistance * 1.25) return false;
    if (!terrainKnown) return true;
    const gain = input.activity.elevationGainMeters;
    return gain !== null && Math.abs(gain / distance * 1000 - target.activity.elevationGainMeters! / targetDistance * 1000) <= 10;
  });
  const dates = [...new Set(candidates.map(input => input.activity.localDate))].sort();
  const enough = candidates.length >= 5 && dates.length >= 4;
  const terrain = terrainKnown && candidates.length > 0 ? "matched" : "terrain_unmatched";
  const heartRateCandidates = candidates.filter(input => input.activity.averageHeartRateBpm !== null);
  const heartRateDates = [...new Set(heartRateCandidates.map(input => input.activity.localDate))].sort();
  if (!enough || targetPace === null) return {
    status: "insufficient_data", reason: targetPace === null ? "invalid_target_pace" : "insufficient_matches",
    source: target.activity.source, matches: candidates.length, distinctDates: dates.length, dates, activityIds: candidates.map(input => input.activity.id),
    heartRateMatches: heartRateCandidates.length, heartRateDistinctDates: heartRateDates.length, heartRateDates, terrain, pace: null, averageHeartRateBpm: null,
  };
  const candidatePaces = candidates.map(input => pace(input)!);
  const heartRates = heartRateCandidates.map(input => input.activity.averageHeartRateBpm!);
  return {
    status: "available", source: target.activity.source, matches: candidates.length, distinctDates: dates.length, dates,
    activityIds: candidates.map(input => input.activity.id),
    heartRateMatches: heartRateCandidates.length, heartRateDistinctDates: heartRateDates.length, heartRateDates,
    terrain,
    pace: paceSummary(candidatePaces, targetPace),
    averageHeartRateBpm: heartRateCandidates.length >= 5 && heartRateDates.length >= 4 ? heartRateSummary(heartRates, target.activity.averageHeartRateBpm) : null,
  };
}

function climbDensity(input: RunningInput) {
  const distance = input.activity.distanceMeters; const gain = input.activity.elevationGainMeters;
  return distance !== null && distance > 0 && gain !== null ? gain / distance * 1000 : null;
}
function similarityShapePenalty(targetLabel: WorkoutDescription["label"], candidateLabel: WorkoutDescription["label"]) {
  if (["unknown", "variable"].includes(targetLabel) || ["unknown", "variable"].includes(candidateLabel)) return 0.06;
  return targetLabel === candidateLabel ? 0 : 0.12;
}

/** Ranks hard-gated prior runs without using pace, HR, or recency as score components. */
export function rankSimilarWorkouts(target: RunningInput, inputs: RunningInput[], limit = 5): SimilarWorkouts {
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error("limit must be an integer from 1 to 20");
  const targetPace = pace(target); const distance = target.activity.distanceMeters; const moving = target.activity.movingDurationSeconds;
  if (targetPace === null || distance === null || moving === null || moving <= 0) return { status: "insufficient_data", reason: "invalid_target_pace", candidateCount: 0, matches: [] };
  const oldestDate = addDays(target.activity.localDate, -365);
  const targetPattern = describeWorkout(target).label;
  const candidates = inputs.flatMap(input => {
    const candidateDistance = input.activity.distanceMeters; const candidateMoving = input.activity.movingDurationSeconds;
    const candidatePace = pace(input);
    if (input.activity.localDate < oldestDate || input.activity.localDate >= target.activity.localDate || input.activity.source !== target.activity.source || candidatePace === null || candidateDistance === null || candidateMoving === null || candidateDistance < distance * 0.75 || candidateDistance > distance * 1.25 || candidateMoving < moving * 0.60 || candidateMoving > moving * 1.65) return [];
    const distancePenalty = Math.abs(candidateDistance / distance - 1);
    const targetClimb = climbDensity(target); const candidateClimb = climbDensity(input);
    const terrainPenalty = targetClimb !== null && candidateClimb !== null ? Math.min(0.30, Math.abs(candidateClimb - targetClimb) / 100) : 0.15;
    const pattern = describeWorkout(input).label;
    const shapePenalty = similarityShapePenalty(targetPattern, pattern);
    return [{ activity: input.activity, distancePenalty, terrainPenalty, shapePenalty, score: distancePenalty + terrainPenalty + shapePenalty, paceSecondsPerKm: candidatePace, pattern }];
  }).sort((a, b) => a.score - b.score || b.activity.startedAt.localeCompare(a.activity.startedAt) || a.activity.id.localeCompare(b.activity.id));
  return { status: "available", candidateCount: candidates.length, matches: candidates.slice(0, limit) };
}

function usableZones(input: RunningInput, key: "heartRateZones" | "powerZones") {
  const component = input.detail[key]; const moving = usableMovingSeconds(input.activity);
  if (component.status !== "available" || moving === null) return null;
  const zones: ActivityZones["heartRate"] = component.value;
  const total = zones.reduce((sum, zone) => sum + zone.seconds, 0);
  if (zones.length < 2 || total <= 0 || total < 0.8 * moving || total > moving + Math.max(5, 0.05 * moving) || zones.some((zone, index) => zone.zone !== index + 1 || zone.lowBoundary === undefined || (index > 0 && zone.lowBoundary <= zones[index - 1].lowBoundary!))) return null;
  return zones;
}
function zoneDifferences(target: RunningInput, reference: RunningInput, key: "heartRateZones" | "powerZones") {
  const left = usableZones(target, key); const right = usableZones(reference, key);
  if (!left || !right || JSON.stringify(left.map(({ zone, lowBoundary }) => [zone, lowBoundary])) !== JSON.stringify(right.map(({ zone, lowBoundary }) => [zone, lowBoundary]))) return null;
  const share = (zones: typeof left) => { const total = zones.reduce((sum, zone) => sum + zone.seconds, 0); return zones.map(zone => zone.seconds / total); };
  return share(left).map((value, index) => value - share(right)[index]);
}
function weather(input: RunningInput, field: "temperatureC" | "windSpeedKph") {
  return input.detail.weather.status === "available" ? input.detail.weather.value[field] ?? null : null;
}

/** Builds a descriptive signed comparison; a later reference is never treated as historical baseline evidence. */
export function compareRunningWorkouts(target: RunningInput, reference: RunningInput): WorkoutComparison {
  const targetPace = pace(target); const referencePace = pace(reference);
  const targetGain = climbDensity(target); const referenceGain = climbDensity(reference);
  const terrain = targetGain === null || referenceGain === null ? "unknown" : Math.abs(targetGain - referenceGain) > 10 ? "different" : "matched";
  const targetTemperature = weather(target, "temperatureC"); const referenceTemperature = weather(reference, "temperatureC");
  const targetWind = weather(target, "windSpeedKph"); const referenceWind = weather(reference, "windSpeedKph");
  const flags: string[] = [];
  if (terrain === "different") flags.push("terrain_difference");
  if (targetTemperature !== null && referenceTemperature !== null && Math.abs(targetTemperature - referenceTemperature) > 5) flags.push("temperature_difference");
  const quality: string[] = [];
  if (reference.activity.localDate >= target.activity.localDate) quality.push("descriptive_later_reference");
  if (terrain === "unknown") quality.push("terrain_unknown");
  if (targetTemperature === null || referenceTemperature === null || targetWind === null || referenceWind === null) quality.push("weather_unknown");
  const targetDistance = target.activity.distanceMeters; const referenceDistance = reference.activity.distanceMeters;
  const targetMoving = usableMovingSeconds(target.activity); const referenceMoving = usableMovingSeconds(reference.activity);
  const hrComparable = target.activity.source === reference.activity.source && target.activity.averageHeartRateBpm !== null && reference.activity.averageHeartRateBpm !== null;
  const hrZones = zoneDifferences(target, reference, "heartRateZones"); const powerZones = zoneDifferences(target, reference, "powerZones");
  const gates = {
    priorDay: reference.activity.localDate < target.activity.localDate,
    sameSource: target.activity.source === reference.activity.source,
    validPace: targetPace !== null && referencePace !== null,
    distance: targetDistance !== null && referenceDistance !== null && referenceDistance >= targetDistance * 0.75 && referenceDistance <= targetDistance * 1.25,
    movingTime: targetMoving !== null && referenceMoving !== null && referenceMoving >= targetMoving * 0.60 && referenceMoving <= targetMoving * 1.65,
  };
  return {
    target: target.activity, reference: reference.activity,
    structures: { target: describeWorkout(target), reference: describeWorkout(reference) },
    differences: {
      distanceMeters: targetDistance !== null && targetDistance > 0 && referenceDistance !== null && referenceDistance > 0 ? targetDistance - referenceDistance : null,
      movingSeconds: targetMoving !== null && referenceMoving !== null ? targetMoving - referenceMoving : null,
      paceSecondsPerKm: targetPace !== null && referencePace !== null ? targetPace - referencePace : null,
      averageHeartRateBpm: hrComparable ? target.activity.averageHeartRateBpm! - reference.activity.averageHeartRateBpm! : null,
    },
    similarityGates: gates,
    comparisonQuality: quality,
    context: { terrain, climbingDensityMetersPerKm: [targetGain, referenceGain], temperatureC: [targetTemperature, referenceTemperature], windSpeedKph: [targetWind, referenceWind], flags },
    zoneShareDifferences: hrZones || powerZones ? { heartRate: hrZones, power: powerZones } : null,
  };
}
