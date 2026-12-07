import { HANDLE_PATTERN, HOP_SLUG_PATTERN, RESERVED_HANDLES } from "./handles";

/**
 * Hop's sites. Production, and staging, which the apps' staging builds talk
 * to. An athlete's link is https://<host>/<handle>, and an event's is
 * https://<host>/<handle>/<event>; their QR codes hold exactly that.
 */
export const HOP_HOSTS = ["onmyhop.com", "staging.onmyhop.com"] as const;
export type HopHost = (typeof HOP_HOSTS)[number];

/** What a Hop QR code names: an athlete's handle, and one of their events, if it names one. */
export type HopCode = { handle: string; event: string | null };

/** Far longer than any link Hop makes (100 characters at most), so longer text isn't one. */
const MAX_CODE_LENGTH = 200;

/** Printable ASCII, no spaces: nothing in a Hop link is anything else. */
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

/** The path after the host: a handle, maybe an event, maybe a trailing slash. */
const PATH = /^([a-z0-9._]+)(?:\/([a-z0-9-]+))?\/?$/;

/**
 * Reads a scanned QR code as a link to someone's Hop on `host`, the site
 * this app talks to, or null if it isn't one. Strict on purpose, so a code
 * can only ever name someone on Hop's own site:
 *
 * - https only, exactly this host: no other host or subdomain, no port, no
 *   user name or password before it, no trailing dot;
 * - a handle, then at most an event, and nothing else: no query, fragment,
 *   percent-encoding or backslashes;
 * - printable ASCII only, checked before anything is lowercased, so no
 *   Unicode lookalike (a Kelvin sign for a k, say) can turn into a handle;
 * - spaces and line breaks only around it, as scanners sometimes add.
 *
 * Scheme, host and path are read case-insensitively, as the site reads
 * them, and the handle and event come back lowercase. Hosts are never
 * mixed: a staging link means nothing to production, where the same handle
 * may be someone else's.
 *
 * The server never takes links: the app sends it the handle and event.
 */
export function parseHopCode(text: string, host: HopHost = "onmyhop.com"): HopCode | null {
  if (typeof text !== "string" || text.length > MAX_CODE_LENGTH) return null;
  const code = text.trim();
  if (!PRINTABLE_ASCII.test(code)) return null;
  const lower = code.toLowerCase();
  const origin = `https://${host}/`;
  if (!lower.startsWith(origin)) return null;
  const match = PATH.exec(lower.slice(origin.length));
  const handle = match?.[1];
  if (!match || !handle) return null;
  if (!HANDLE_PATTERN.test(handle) || handle.includes("..") || RESERVED_HANDLES.has(handle)) {
    return null;
  }
  const event = match[2] ?? null;
  if (event !== null && !HOP_SLUG_PATTERN.test(event)) return null;
  return { handle, event };
}
