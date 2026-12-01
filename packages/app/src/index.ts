export { analyzeWorkout, compareWorkouts, findSimilarWorkouts, getTrainingTrends } from "./training-intelligence";
export type {
  AnalyzeWorkoutQuery, CompareWorkoutsQuery, FindSimilarWorkoutsQuery, PublicRun, PublicWeather, QueryCoverage,
  SimilarWorkoutsResult, TrainingTrends, TrainingTrendsQuery, UnsupportedWorkout, WorkoutAnalysis,
  WorkoutAnalysisResult, WorkoutComparisonResult,
} from "./training-intelligence";
export { createFoodClient, getTrainingEvidence, getTrainingPlan } from "./workflows";
export type { AppContext, TrainingPlanQuery } from "./workflows";
export {
  authenticateGarminIntegration,
  bindGarmin,
  checkGarminIntegration,
  checkGarminPersonal,
  resumeDeferredGarminJobs,
  runGarminSync,
  withGarminClaim,
} from "./garmin";
export type { GarminAuthCallback, GarminIntegrationCheck, GarminSyncRequest, GarminSyncResult } from "./garmin";
export { GARMIN_PERSONAL_KEY_SETTINGS, clearPersonalKey, hasPersonalKey, probeGarminPersonal, readPersonalKey, savePersonalKey } from "./garmin-credentials";
export { garminCapabilities, GarminCapabilityError, requireGarminCapability } from "./garmin-capabilities";
export type { GarminCapability, GarminOperation } from "./garmin-capabilities";
export { getSyncStatus } from "./status";
export type { SyncAthleteStatus, SyncCoverageStatus, SyncOperationStatus, SyncScheduleStatus, SyncStatus } from "./status";
export { configureSyncSchedule, runDueSync } from "./run-due";
export type { RunDueJobReport, RunDueOptions, RunDueReport, ScheduleOptions } from "./run-due";
export { updateAppSettings } from "./settings";
