export { databaseHealth, migrateDatabase, migrateStorage, openStorage, openStorageReadOnly, resolveDatabasePath } from "./client";
export type { FootonDb, StorageConnection } from "./client";
export { identities, users } from "./schema";
export { syncAttempts, syncState, type SyncOutcome } from "./sync-schema";
export { getSyncWindows, getUncoveredSyncRanges, getSyncFreshness } from "./sync-coverage";
export { addAthlete, addSenderMapping, findSenderAthlete, getAthlete, listAthletes, listSenderMappings, removeAthlete, removeSenderMapping, selectAthlete, updateAthlete, type Athlete } from "./athletes";
export { finalSurgeCredentials, garminTokenPath, loadSettings, resolveFootonHome, saveSettings, type Settings } from "./settings";
