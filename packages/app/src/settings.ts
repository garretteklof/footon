import { eq, sql } from "drizzle-orm";
import { loadSettings, saveSettings, settingsMutations, type Settings } from "@footon/storage";
import type { AppContext } from "./workflows";

/**
 * Serialize credential settings read/modify/write across processes sharing this
 * SQLite database. Only the short local file operation runs inside the transaction.
 */
export function updateAppSettings(ctx: AppContext, update: (current: Settings) => Settings): Settings {
  return ctx.db.transaction(tx => {
    tx.insert(settingsMutations).values({ id: 1, revision: 0 }).onConflictDoNothing().run();
    tx.update(settingsMutations)
      .set({ revision: sql`${settingsMutations.revision} + 1` })
      .where(eq(settingsMutations.id, 1))
      .run();
    const next = update(loadSettings(ctx.home));
    saveSettings(next, ctx.home);
    return next;
  });
}
