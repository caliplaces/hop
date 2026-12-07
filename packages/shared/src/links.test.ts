import { describe, expect, it } from "vitest";
import { parseHopCode } from "./links";

/*
 * The iPhone and Android apps read QR codes the same way, and can port
 * these cases as they are.
 */

describe("parseHopCode reads Hop's own links", () => {
  it.each([
    ["https://onmyhop.com/alex", { handle: "alex", event: null }],
    ["https://onmyhop.com/alex/", { handle: "alex", event: null }],
    [
      "https://onmyhop.com/alex/street-kings-prague",
      { handle: "alex", event: "street-kings-prague" },
    ],
    [
      "https://onmyhop.com/alex/street-kings-prague/",
      { handle: "alex", event: "street-kings-prague" },
    ],
    // The standing Hop's own link is an event like any other.
    ["https://onmyhop.com/alex/inbox", { handle: "alex", event: "inbox" }],
    ["https://onmyhop.com/leo.flips_23", { handle: "leo.flips_23", event: null }],
    ["https://onmyhop.com/a1/x", { handle: "a1", event: "x" }],
    // Some QR generators write links in capitals; the site reads them alike.
    ["HTTPS://ONMYHOP.COM/ALEX/STREET-KINGS", { handle: "alex", event: "street-kings" }],
    ["https://OnMyHop.com/Alex", { handle: "alex", event: null }],
    // Scanners sometimes add a line break or spaces around the text.
    ["  https://onmyhop.com/alex\n", { handle: "alex", event: null }],
    ["\thttps://onmyhop.com/alex\r\n", { handle: "alex", event: null }],
  ])("%j", (text, code) => {
    expect(parseHopCode(text)).toEqual(code);
  });

  it("reads staging's links only for staging, and production's only for production", () => {
    expect(parseHopCode("https://staging.onmyhop.com/alex", "staging.onmyhop.com")).toEqual({
      handle: "alex",
      event: null,
    });
    expect(parseHopCode("https://staging.onmyhop.com/alex")).toBeNull();
    expect(parseHopCode("https://onmyhop.com/alex", "staging.onmyhop.com")).toBeNull();
  });
});

describe("parseHopCode turns down anything else", () => {
  it.each([
    // Other hosts, and hosts dressed up as Hop's.
    "https://evil.com/alex",
    "https://www.onmyhop.com/alex",
    "https://staging.onmyhop.com/alex",
    "https://onmyhop.com.evil.com/alex",
    "https://evilonmyhop.com/alex",
    "https://evil-onmyhop.com/alex",
    "https://onmyhop.co/alex",
    "https://onmyhop.com./alex",
    "https://evil.com/onmyhop.com/alex",
    "https://evil.com/https://onmyhop.com/alex",
    "https://xn--onmyhp-3ve.com/alex",
    // A Cyrillic о in the host.
    "https://onmyhоp.com/alex",
    // User names and passwords before the host.
    "https://onmyhop.com@evil.com/alex",
    "https://onmyhop.com:pass@evil.com/alex",
    "https://alex@onmyhop.com/alex",
    "https://onmyhop.com\\@evil.com/alex",
    // Other schemes, ports and shapes.
    "http://onmyhop.com/alex",
    "https://onmyhop.com:443/alex",
    "https://onmyhop.com:8443/alex",
    "https:/onmyhop.com/alex",
    "https:onmyhop.com/alex",
    "https:\\\\onmyhop.com\\alex",
    "//onmyhop.com/alex",
    "onmyhop.com/alex",
    "@alex",
    "alex",
    "ftp://onmyhop.com/alex",
    "javascript:alert(1)",
    "javascript://onmyhop.com/%0aalert(1)",
    "data:text/html,https://onmyhop.com/alex",
    // Paths that aren't a handle and an event.
    "https://onmyhop.com",
    "https://onmyhop.com/",
    "https://onmyhop.com//alex",
    "https://onmyhop.com/alex//",
    "https://onmyhop.com/alex/event/more",
    "https://onmyhop.com/alex/event/more/",
    "https://onmyhop.com/./alex",
    "https://onmyhop.com/../alex",
    "https://onmyhop.com/alex/../bea",
    "https://onmyhop.com/alex?ref=qr",
    "https://onmyhop.com/alex/?ref=qr",
    "https://onmyhop.com/alex#top",
    "https://onmyhop.com/alex;bea",
    // Pages of the site, not athletes.
    "https://onmyhop.com/app",
    "https://onmyhop.com/app/events",
    "https://onmyhop.com/privacy",
    "https://onmyhop.com/api/h",
    "https://onmyhop.com/admin",
    // Not a handle, or not an event's link name.
    "https://onmyhop.com/a",
    "https://onmyhop.com/_alex",
    "https://onmyhop.com/alex.",
    "https://onmyhop.com/al..ex",
    "https://onmyhop.com/alex-flips",
    `https://onmyhop.com/${"a".repeat(31)}`,
    "https://onmyhop.com/alex/-event",
    "https://onmyhop.com/alex/event-",
    "https://onmyhop.com/alex/street_kings",
    "https://onmyhop.com/alex/street.kings",
    `https://onmyhop.com/alex/${"e".repeat(41)}`,
    // Encoded characters.
    "https://onmyhop.com/%61lex",
    "https://onmyhop.com/alex%2Fevent",
    "https://onmyhop.com/alex%2fevent",
    "https://onmyhop.com/al%20ex",
    "https://onmyhop.com/alex%00",
    "https://onmyhop.com/alex/%2e%2e",
    "https://onmyhop.com%2Falex",
    "https://onmyhop.com/alex&#47;event",
    // Whitespace and invisible characters inside.
    "https://onmyhop.com/ alex",
    "https://onmyhop.com/al ex",
    "https://onmyhop.com/al\tex",
    "https://onmyhop.com/alex\n/evil",
    "https://onmyhop.com/alex\u0000",
    "https://onmyhop.com/al​ex",
    "https://onmyhop.com/alex‮",
    "https ://onmyhop.com/alex",
    // Unicode that lowercases or folds into ASCII.
    "https://onmyhop.com/Kate",
    "https://onmyhop.com/İlse",
    "https://onmyhop.com/ａlex",
    "https://onmyhop.com/aleх",
    // Nothing at all.
    "",
    "   ",
    "\n",
  ])("%j", (text) => {
    expect(parseHopCode(text)).toBeNull();
  });

  it("doesn't read past a length no Hop link reaches", () => {
    const longest = `https://onmyhop.com/${"a".repeat(30)}/${"e".repeat(40)}/`;
    expect(parseHopCode(longest)).toEqual({ handle: "a".repeat(30), event: "e".repeat(40) });
    expect(parseHopCode(`${" ".repeat(200)}https://onmyhop.com/alex`)).toBeNull();
    expect(parseHopCode(`https://onmyhop.com/alex/${"e".repeat(500)}`)).toBeNull();
    const huge = `https://onmyhop.com/${"a".repeat(5_000_000)}`;
    const started = Date.now();
    expect(parseHopCode(huge)).toBeNull();
    expect(Date.now() - started).toBeLessThan(50);
  });

  it("turns down anything that isn't text", () => {
    for (const value of [null, undefined, 42, {}, ["https://onmyhop.com/alex"]]) {
      expect(parseHopCode(value as unknown as string)).toBeNull();
    }
  });
});
