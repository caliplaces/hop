const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

/** Largest single file a contributor can upload. */
export const MAX_FILE_BYTES = 5 * GiB;

/** Anything smaller can't be a real photo or video. */
export const MIN_FILE_BYTES = 1 * KiB;

/**
 * Size of every multipart part except the last. R2 requires equal-sized parts
 * (min 5 MiB). 10 MiB keeps retries cheap on mobile networks, and a 5 GiB file
 * becomes 512 parts, well under R2's 10,000-part limit.
 */
export const PART_BYTES = 10 * MiB;

/** How many presigned part URLs the client may request in one call. */
export const MAX_PARTS_PER_SIGN_REQUEST = 50;

/** Max size of the client-generated JPEG thumbnail. */
export const MAX_THUMBNAIL_BYTES = 512 * KiB;

/** Max size of a profile photo: a square JPEG the app makes. */
export const MAX_AVATAR_BYTES = 512 * KiB;

/**
 * What each plan includes. Free keeps clips for `retentionDays`; Hop+ keeps
 * them for good (null). See "Free-plan expiry" in the API README.
 */
export const PLANS = {
  free: { storageBytes: 15 * GiB, retentionDays: 30 },
  plus: { storageBytes: 200 * GiB, retentionDays: null },
} as const;

export type PlanId = keyof typeof PLANS;

/**
 * When Hop+ ends, everything it kept stays at least this many days more:
 * Highlights (the clips an athlete chose to keep, which can't be changed
 * without Hop+) and inbox clips past the free plan's retentionDays alike.
 * Then the free plan applies: those clips go, never without an email a week
 * ahead that reached the athlete. One rule for every clip; the plan reports
 * it as `highlights.graceDays`. See "Free-plan expiry" in the API README.
 *
 * This applies to Hop+ that ends from PLUS_LAPSE_CHANGE_AT on. Hop+ that
 * ended by then keeps PLUS_LAPSE_DAYS_BEFORE_CHANGE.
 */
export const PLUS_LAPSE_DAYS = 15;

/**
 * When PLUS_LAPSE_DAYS takes over from the 30 days Hop's terms promised
 * until then: 15 January 2027, 00:00 UTC. Hop+ subscribers are emailed
 * about it at least 30 days before, as the terms say they will be
 * (apps/api/src/terms.ts).
 */
export const PLUS_LAPSE_CHANGE_AT = Date.UTC(2027, 0, 15);

/** PLUS_LAPSE_CHANGE_AT as the terms and the email write it. */
export const PLUS_LAPSE_CHANGE_DATE = "15 January 2027";

/**
 * How many days everything Hop+ kept stays when Hop+ ended by
 * PLUS_LAPSE_CHANGE_AT, as the terms promised then. It stops mattering 30
 * days after the change (14 February 2027), when it and its uses can go.
 */
export const PLUS_LAPSE_DAYS_BEFORE_CHANGE = 30;

/** How many clips one request can add to or remove from Highlights. */
export const MAX_HIGHLIGHTS_PER_REQUEST = 100;

/**
 * Before a free-plan clip expires, its athlete is emailed at least this many
 * days ahead (and told on their phone too, if they turned notifications on),
 * and usually again the day before. No clip goes without that email having
 * been sent to their verified address.
 */
export const EXPIRY_NOTICE_DAYS = 7;

/** App Store product IDs that give Hop+, all in one subscription group. */
export const HOP_PLUS_PRODUCT_IDS = ["hop_plus", "hop_plus_annual"] as const;

/**
 * A pending upload only reserves quota while it's actively uploading, so
 * abandoned uploads can't make a Hop look full.
 */
export const PENDING_RESERVATION_MS = 60 * 60 * 1000;

/** Uploads with no activity for this long are aborted and removed. */
export const PENDING_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * An upload has this long from its start to finish, however busy it keeps,
 * so no one can hold a place on someone's Hop for good by signing a part now
 * and then. The largest file takes hours on a slow connection, not a day.
 */
export const PENDING_UPLOAD_MAX_MS = 24 * 60 * 60 * 1000;

/** Limits per Turnstile pass, so one solved challenge can't flood a Hop. */
export const MAX_ACTIVE_UPLOADS_PER_PASS = 6;
export const MAX_UPLOADS_PER_PASS = 300;

/*
 * Sending from the apps. A signed-in athlete sends clips to someone's
 * @handle without Turnstile, so these limits stand in for it. Sending is
 * free: the clips count against the receiver's storage, which still applies
 * on top. Each limit counts the uploads the sender started from the app (a
 * log of its own, so deleting received clips gives nothing back), over a
 * rolling window, and any still uploading however old. An upload cancelled
 * before it finished gives its bytes back, but still counts as one started.
 */

/** How far back the daily limits look. */
export const SEND_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Uploads an account can start in an hour, to anyone: a burst at an event
 * fits (a coach sending a whole heat), a script doesn't.
 */
export const SEND_UPLOADS_PER_HOUR = 200;

/** Uploads an account can start in a day, to anyone. */
export const SEND_FILES_PER_DAY = 600;

/** Bytes an account can send in a day, to anyone: six maximum-size videos. */
export const SEND_BYTES_PER_DAY = 30 * GiB;

/**
 * Uploads an account can have under way at once, across all its sends: as
 * many as a website visitor gets per pass.
 */
export const SEND_ACTIVE_UPLOADS = MAX_ACTIVE_UPLOADS_PER_PASS;

/** Uploads one account can start to one athlete in a day. */
export const SEND_PER_RECIPIENT_FILES_PER_DAY = 150;

/**
 * Bytes one account can send one athlete in a day: half a free plan's
 * storage, so no one sender can fill someone's Hop in a day, and the
 * athlete has time to notice and block them. Still more than the largest
 * single file.
 */
export const SEND_PER_RECIPIENT_BYTES_PER_DAY = PLANS.free.storageBytes / 2;

/**
 * Media types Hop stores, with the extension used for downloads. The stored
 * type always comes from sniffing the file's bytes, never from the client.
 */
export const MEDIA_TYPES = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-matroska": "mkv",
  "video/3gpp": "3gp",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/avif": "avif",
} as const;

export type MediaType = keyof typeof MEDIA_TYPES;

/**
 * Early check on the browser-reported type, for a friendly error before
 * uploading. Browsers sometimes report nothing (e.g. HEIC on Android), so an
 * empty or generic type is let through and the bytes decide at completion.
 */
export function isAcceptableDeclaredType(type: string): boolean {
  if (type === "" || type === "application/octet-stream") return true;
  if (type.includes("svg") || type.includes("xml")) return false;
  return type.startsWith("video/") || type.startsWith("image/");
}

/** Replace a file's extension with the one matching its real type. */
export function withMediaExtension(name: string, type: MediaType): string {
  const ext = MEDIA_TYPES[type];
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const current = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const aliases: Record<string, string> = { jpeg: "jpg", m4v: "mp4", qt: "mov" };
  if ((aliases[current] ?? current) === ext) return name;
  return `${base || "file"}.${ext}`;
}

export function partCount(size: number, partBytes = PART_BYTES): number {
  return Math.max(1, Math.ceil(size / partBytes));
}

/** Byte length of a given part (the last one is usually shorter). */
export function partLength(size: number, partNumber: number, partBytes = PART_BYTES): number {
  return Math.min(partBytes, size - (partNumber - 1) * partBytes);
}
