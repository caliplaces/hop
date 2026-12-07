/**
 * Upload passes: what lets someone start uploads to one Hop for a while.
 *
 * The website's pass proves the sender solved Turnstile for this Hop
 * recently (routes/uploads.ts). It names the sender by their browser key,
 * hashed (lib/senders.ts), so every upload under it counts as theirs.
 * Passes from before had none.
 *
 * The apps' pass (routes/send.ts) names an account instead, which must be
 * signed in to the app for each upload, and which the sender's limits and
 * blocks by account then apply to (lib/sending.ts).
 */
export type HopPass = {
  purpose: "hop-pass";
  exp: number;
  hopId: string;
  passId: string;
  sender?: string;
  account?: string;
};

export const HOP_PASS_TTL_MS = 2 * 60 * 60 * 1000;

/** What a blocked sender hears: plainly, without saying who or why. */
export const BLOCKED_MESSAGE = "You can't send clips to this Hop.";

export const HOP_CLOSED_MESSAGE = "This Hop isn't accepting uploads.";
