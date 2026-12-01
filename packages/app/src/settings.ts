import { loadSettings, saveSettings, type Settings } from "@footon/storage";
import type { AppContext } from "./workflows";

/** Reserve SQLite's writer lock before reading the shared settings file. */
export function updateAppSettings(ctx: AppContext, update: (current: Settings) => Settings): Settings {
  return ctx.db.transaction(() => {
    const next = update(loadSettings(ctx.home));
    saveSettings(next, ctx.home);
    return next;
  }, { behavior: "immediate" });
}
