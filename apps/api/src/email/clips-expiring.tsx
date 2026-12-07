/** @jsxImportSource hono/jsx */
import { PLUS_LAPSE_DAYS } from "@hop/shared";
import { Button, EmailDocument, renderEmail, Text, Title } from "./layout";
import type { RenderedEmail } from "./send";

export type ClipsExpiringInput = {
  appUrl: string;
  /** How many clips go… */
  clips: number;
  /** …and how many of them are Highlights, kept with Hop+ (none if left out). */
  highlights?: number;
  /**
   * The days what Hop+ kept stays after it ends, for this athlete
   * (plusLapseDays in src/lib/plans.ts): PLUS_LAPSE_DAYS if left out.
   */
  lapseDays?: number;
  /**
   * The day they go, as midnight UTC (ms since 1970). A calendar day, the
   * same wherever the athlete is: the clips stay until it has ended
   * everywhere (see goesAt in src/expiry.ts).
   */
  day: number;
  /** A week ahead, or the day before. */
  when: "notice" | "reminder";
};

/** "Monday 23 November": the calendar day, which UTC midnight falls on. */
export function expiryDay(day: number): string {
  return new Date(day).toLocaleDateString("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });
}

/** "12 clips", "1 clip". */
function clipCount(clips: number): string {
  return clips === 1 ? "1 clip" : `${clips.toLocaleString("en-GB")} clips`;
}

/**
 * Where the clips leave: the inbox, the athlete's Highlights when they all
 * are, or their Hop when some are.
 */
function from({ clips, highlights = 0 }: Pick<ClipsExpiringInput, "clips" | "highlights">) {
  if (highlights <= 0) return "your inbox";
  return highlights >= clips ? "your Highlights" : "your Hop";
}

/** "12 clips leave your inbox on Monday 23 November", and the reminder's "Last call: …". */
function headline(input: Omit<ClipsExpiringInput, "appUrl">) {
  const { clips, day, when } = input;
  const leave = clips === 1 ? "leaves" : "leave";
  const line = `${clipCount(clips)} ${leave} ${from(input)} on ${expiryDay(day)}`;
  return when === "notice" ? line : `Last call: ${line}`;
}

/** Why they go, and what keeps them. */
function explain({
  clips,
  highlights = 0,
  lapseDays = PLUS_LAPSE_DAYS,
  day,
}: Omit<ClipsExpiringInput, "appUrl" | "when">) {
  const count = clipCount(clips);
  const them = clips === 1 ? "it" : "them";
  const go = clips === 1 ? "goes" : "go";
  if (highlights <= 0) {
    return {
      why: `On the free plan, Hop keeps clips for 30 days. At the end of ${expiryDay(day)}, ${count} ${go} for good.`,
      keep: `To keep ${them}, save ${them} to your phone or computer from your inbox, or get Hop+ in the Hop app, which keeps every clip for good.`,
    };
  }
  const grace = `Highlights stay for ${lapseDays} days after Hop+ ends.`;
  if (highlights >= clips) {
    return {
      why: `Your Hop+ has ended, and ${grace} At the end of ${expiryDay(day)}, ${count} ${go} for good.`,
      keep: `To keep ${them}, get Hop+ again, or save ${them} to your phone or computer from your Highlights.`,
    };
  }
  const ofThem = highlights === 1 ? "1 of them" : `${highlights.toLocaleString("en-GB")} of them`;
  // The same days for both kinds of clip: one rule once Hop+ ends.
  return {
    why: `Your Hop+ has ended. Hop keeps clips for ${lapseDays} days after it ends, then Highlights go, and so do clips older than the free plan’s 30 days. At the end of ${expiryDay(day)}, ${count} go for good, ${ofThem} from your Highlights.`,
    keep: `To keep them, get Hop+ again, which keeps every clip for good, or save them to your phone or computer.`,
  };
}

/**
 * Free-plan clips are about to go: a week ahead, and again the day before.
 * Sent whatever the new-clips setting, as it's about losing them. It points
 * to saving them from the inbox, and to Hop+, which keeps every clip. The
 * day is a calendar day, never "tomorrow": Hop doesn't know where the athlete
 * is, and the email may be read later.
 */
export async function clipsExpiringEmail(input: ClipsExpiringInput): Promise<RenderedEmail> {
  const { appUrl } = input;
  const title = headline(input);
  const { why, keep } = explain(input);
  const inboxUrl = `${appUrl}/app`;
  const footer = `You’re getting this because clips in ${
    from(input) === "your inbox" ? "your Hop inbox" : from(input)
  } are about to be deleted.`;

  const html = await renderEmail(
    <EmailDocument
      appUrl={appUrl}
      title={title}
      preheader={why}
      footer={<p style={{ margin: "0" }}>{footer}</p>}
    >
      <Title>{title}</Title>
      <Text>{why}</Text>
      <Text>{keep}</Text>
      <div style={{ height: "24px", lineHeight: "24px" }}>&nbsp;</div>
      <Button href={inboxUrl}>Save your clips</Button>
    </EmailDocument>,
  );

  const text = [
    title,
    "",
    why,
    "",
    keep,
    "",
    `Save your clips: ${inboxUrl}`,
    "",
    "--",
    footer,
  ].join("\n");
  return { subject: title, html, text };
}

/** The same, for a notification on the phone. */
export function clipsExpiringPush(input: Omit<ClipsExpiringInput, "appUrl">) {
  const them = input.clips === 1 ? "it" : "them";
  const save = input.clips === 1 ? "Save it" : "Save them";
  const onlyHighlights = (input.highlights ?? 0) >= input.clips;
  return {
    title: headline(input),
    body: onlyHighlights
      ? `${save}, or get Hop+ again to keep ${them}.`
      : `${save}, or get Hop+ to keep every clip for good.`,
  };
}
