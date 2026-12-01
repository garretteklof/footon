import { and, eq } from "drizzle-orm";
import { GarminError } from "@footon/garmin";
import { identities, selectAthlete, type Athlete, type FootonDb } from "@footon/storage";

type GarminProfile = { profile: { get(): Promise<{ profileId: number }> } };

/** The saved credential is valid but belongs to a different or unverifiable account. */
export class GarminBindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GarminBindingError";
  }
}

async function profileId(garmin: GarminProfile): Promise<string> {
  let profile: { profileId: number };
  try { profile = await garmin.profile.get(); }
  catch (error) {
    // Preserve auth/throttle/connection outcomes; only an unusable profile is a binding failure.
    if (error instanceof GarminError) throw error;
    throw new GarminBindingError("Could not verify the authenticated Garmin account");
  }
  const id = profile?.profileId;
  if (!Number.isSafeInteger(id) || id <= 0) throw new GarminBindingError("Garmin did not return a valid profile ID");
  return String(id);
}

export function getGarminBinding(db: FootonDb, userId: string) {
  return db.select({ externalId: identities.externalId }).from(identities)
    .where(and(eq(identities.platform, "garmin"), eq(identities.userId, userId))).get()?.externalId;
}

export async function bindGarminAccount(db: FootonDb, user: Pick<Athlete, "id">, garmin: GarminProfile): Promise<void> {
  selectAthlete(db, user.id);
  const externalId = await profileId(garmin);
  db.transaction(tx => {
    tx.insert(identities).values({ platform: "garmin", externalId, userId: user.id }).onConflictDoNothing().run();
    if (getGarminBinding(tx, user.id) !== externalId) throw new GarminBindingError("Garmin account or Footon athlete is already bound to a different identity");
  });
}

export async function requireGarminAccount(db: FootonDb, userId: string, garmin: GarminProfile): Promise<void> {
  const bound = getGarminBinding(db, userId);
  if (!bound) throw new GarminBindingError("This Footon athlete is not bound to a Garmin account; run the bind command first");
  if (await profileId(garmin) !== bound) throw new GarminBindingError("The authenticated Garmin account does not match this Footon athlete");
}
