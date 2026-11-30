import { findSenderAthlete, type FootonDb } from "@footon/storage";

type TrustedSender = {
  platform: "bluebubbles";
  chatType: "dm";
  senderId: string;
};

export function resolveTrustedSender(db: FootonDb, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Trusted iMessage sender metadata is required");
  }

  const { platform, chatType, senderId } = value as Partial<TrustedSender>;
  if (platform !== "bluebubbles" || chatType !== "dm" || typeof senderId !== "string") {
    throw new Error("A trusted direct iMessage sender is required");
  }

  let user: ReturnType<typeof findSenderAthlete>;
  try {
    user = findSenderAthlete(db, senderId);
  } catch {
    throw new Error("Unrecognized iMessage sender");
  }
  if (!user) throw new Error("Unrecognized iMessage sender");
  return user;
}
