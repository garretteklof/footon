export { migrateDatabase, migrateStorage, openStorage, openStorageReadOnly, resolveDatabasePath, upsertUsers } from "./client";
export type { FootonDb, StorageConnection } from "./client";
export { identities, users } from "./schema";
export { syncAttempts, syncState, type SyncOutcome } from "./sync-schema";
export { getSyncWindows, getUncoveredSyncRanges, getSyncFreshness } from "./sync-coverage";
