/** @jsxImportSource hono/jsx */
import {
  PLANS,
  PLUS_LAPSE_CHANGE_DATE,
  PLUS_LAPSE_DAYS,
  PLUS_LAPSE_DAYS_BEFORE_CHANGE,
} from "@hop/shared";
import { Button, EmailDocument, renderEmail, Subtitle, Text, Title } from "./layout";
import type { RenderedEmail } from "./send";

const SUBJECT = `Hop’s terms change on ${PLUS_LAPSE_CHANGE_DATE}`;
const TITLE = `When Hop+ ends, clips stay ${PLUS_LAPSE_DAYS} days`;

/**
 * Tells an athlete with Hop+ that, from PLUS_LAPSE_CHANGE_AT, what Hop+
 * kept stays PLUS_LAPSE_DAYS after it ends instead of 30. Sent once, at
 * least 30 days ahead, as Hop's terms promise for a change that matters
 * (src/terms.ts). It says what changes, what doesn't, what they can do if
 * they don't agree, and links the terms.
 */
export async function plusLapseChangeEmail({ appUrl }: { appUrl: string }): Promise<RenderedEmail> {
  const termsUrl = `${appUrl}/terms`;
  const change = `From ${PLUS_LAPSE_CHANGE_DATE}, when Hop+ ends, Hop keeps your clips for ${PLUS_LAPSE_DAYS} days instead of ${PLUS_LAPSE_DAYS_BEFORE_CHANGE}, Highlights included. Then the free plan applies again: your Highlights go, and so do clips older than its ${PLANS.free.retentionDays} days. As now, none go without an email a week ahead, so you can save them or get Hop+ again.`;
  const same = "Nothing changes while you have Hop+: it keeps every clip for good.";
  const before = `If your Hop+ ends before ${PLUS_LAPSE_CHANGE_DATE}, you still get the ${PLUS_LAPSE_DAYS_BEFORE_CHANGE} days.`;
  const disagree = `If you don’t agree, you can cancel Hop+ or delete your account before ${PLUS_LAPSE_CHANGE_DATE}.`;
  const footer = `You’re getting this because you have Hop+, and Hop’s terms say it tells you by email of changes that matter to you, at least ${PLUS_LAPSE_DAYS_BEFORE_CHANGE} days ahead.`;

  const html = await renderEmail(
    <EmailDocument
      appUrl={appUrl}
      title={TITLE}
      preheader={change}
      footer={<p style={{ margin: "0" }}>{footer}</p>}
    >
      <Title>{TITLE}</Title>
      <Text>{change}</Text>
      <Subtitle>What stays the same</Subtitle>
      <Text>{same}</Text>
      <Text>{before}</Text>
      <Subtitle>If you don’t agree</Subtitle>
      <Text>{disagree}</Text>
      <div style={{ height: "24px", lineHeight: "24px" }}>&nbsp;</div>
      <Button href={termsUrl}>Read the terms</Button>
    </EmailDocument>,
  );

  const text = [
    TITLE,
    "",
    change,
    "",
    "What stays the same",
    same,
    before,
    "",
    "If you don’t agree",
    disagree,
    "",
    `Read the terms: ${termsUrl}`,
    "",
    "--",
    footer,
  ].join("\n");

  return { subject: SUBJECT, html, text };
}
