import { and, eq } from "drizzle-orm";
import { identities, upsertUsers, users, type FootonDb } from "@footon/storage";
import type { SyncUser } from "./config";

type GarminProfile = { profile: { get(): Promise<{ profileId: number }> } };

async function profileId(garmin: GarminProfile): Promise<string> {
  const profile = await garmin.profile.get().catch(() => {
    throw new Error("Could not verify the authenticated Garmin account");
  });
  const id = profile?.profileId;
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("Garmin did not return a valid profile ID");
  return String(id);
}

function getBinding(db: FootonDb, userId: string) {
  return db.select({ externalId: identities.externalId }).from(identities)
    .where(and(eq(identities.platform, "garmin"), eq(identities.userId, userId))).get()?.externalId;
}

export async function bindGarminAccount(db: FootonDb, user: SyncUser, garmin: GarminProfile): Promise<void> {
  const externalId = await profileId(garmin);
  db.transaction(tx => {
    if (!tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).get()) upsertUsers(tx, [user]);
    tx.insert(identities).values({ platform: "garmin", externalId, userId: user.id }).onConflictDoNothing().run();
    if (getBinding(tx, user.id) !== externalId) throw new Error("Garmin account or Footon athlete is already bound to a different identity");
  });
}

export async function requireGarminAccount(db: FootonDb, userId: string, garmin: GarminProfile): Promise<void> {
  const bound = getBinding(db, userId);
  if (!bound) throw new Error("This Footon athlete is not bound to a Garmin account; run the bind command first");
  if (await profileId(garmin) !== bound) throw new Error("The authenticated Garmin account does not match this Footon athlete");
}
