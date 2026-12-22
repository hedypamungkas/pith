import { BENCHMARK_FIXTURES } from "../../src/benchmark/benchmarkFixtures.js";

/**
 * Synthetic pages with hand-checked answers. Never paste real pages or model
 * output here: the "model responses" are hand-written, not recorded.
 */
export interface ReplayPage {
  name: string;
  html: string;
  schema: Record<string, unknown>;
  expected: Record<string, unknown>;
  /** The visible page text that supports each expected field. */
  quotes: Record<string, string>;
  /** Snippets the Markdown must contain / must not contain. */
  keeps: string[];
  drops: string[];
}

// Pages under 200 characters of text escalate to a headless browser.
const FILLER = `<p>${"Ordinary supporting prose, with commas, that keeps this page on the static tier. ".repeat(4)}</p>`;

const page = (title: string, article: string): string =>
  `<!doctype html><html><head><title>${title}</title></head><body>` +
  `<header><a href="/">Example Site Home</a></header><nav>Site navigation links</nav>` +
  `<div id="cookie-banner">We use cookies on this site.</div>` +
  `<main><article>${article}${FILLER}</article></main>` +
  `<aside>Related stories sidebar</aside><footer>Example Site footer</footer></body></html>`;

const CHROME = [
  "Example Site Home",
  "Site navigation links",
  "We use cookies",
  "Related stories sidebar",
  "Example Site footer",
];

const schemaOf = (props: Record<string, string>): Record<string, unknown> => ({
  type: "object",
  properties: Object.fromEntries(Object.entries(props).map(([k, type]) => [k, { type }])),
  required: Object.keys(props),
});

const BENCHMARK_QUOTES: Record<string, Record<string, string>> = {
  "product-listing": {
    productName: "Adjustable Desk Lamp",
    priceUsd: "Price: $34.99",
    inStock: "In stock, ships in 2 business days",
  },
  "article-metadata": {
    headline: "City Council Approves New Transit Line",
    author: "By Jamie Rivera",
  },
  "contact-info": {
    email: "Email: support@example.test",
    phone: "Phone: (555) 123-4567",
  },
  "event-details": {
    eventName: "Annual Backend Engineering Summit",
    location: "Location: Austin, TX",
    priceUsd: "Ticket price: $199",
  },
  "job-posting": { title: "Senior Backend Engineer", remote: "Location: Remote" },
};

export const PRICING_PAGE: ReplayPage = {
  name: "pricing-table",
  html: page(
    "Plans | Example Site",
    `<h1>Plans and limits</h1><table><thead><tr><th>Plan</th><th>Monthly price</th><th>Requests</th></tr></thead>
     <tbody><tr><td>Starter</td><td>$19</td><td>10,000</td></tr>
     <tr><td>Growth</td><td>$99</td><td>50,000</td></tr></tbody></table>
     <p>The Growth plan includes email support with a 12 hour response time.</p>`,
  ),
  schema: schemaOf({
    planName: "string",
    monthlyPriceUsd: "number",
    supportHours: "number",
  }),
  expected: { planName: "Growth", monthlyPriceUsd: 99, supportHours: 12 },
  quotes: {
    planName: "Growth",
    monthlyPriceUsd: "$99",
    supportHours: "email support with a 12 hour response time",
  },
  keeps: [
    "Plans and limits",
    "| Plan | Monthly price | Requests |",
    "| Growth | $99 | 50,000 |",
  ],
  drops: CHROME,
};

export const REPLAY_PAGES: ReplayPage[] = [
  ...BENCHMARK_FIXTURES.map((f) => ({
    name: f.name,
    html: f.html.replace("</article>", `${FILLER}</article>`),
    schema: f.schema,
    expected: f.expectedData,
    quotes: BENCHMARK_QUOTES[f.name]!,
    keeps: Object.values(BENCHMARK_QUOTES[f.name]!),
    drops: [],
  })),
  PRICING_PAGE,
  {
    name: "article-header",
    html: page(
      "Harbour news",
      `<header class="entry-header"><h1>Harbour bridge reopens after repairs</h1>
       <p class="byline">By Rowan Tester, 4 May 2026</p></header>
       <p>The bridge carried its first traffic at 6:30 AM on Monday.</p>`,
    ),
    schema: schemaOf({ headline: "string", author: "string", openedAt: "string" }),
    expected: {
      headline: "Harbour bridge reopens after repairs",
      author: "Rowan Tester",
      openedAt: "6:30 AM",
    },
    quotes: {
      headline: "Harbour bridge reopens after repairs",
      author: "By Rowan Tester",
      openedAt: "first traffic at 6:30 AM",
    },
    keeps: ["Harbour bridge reopens after repairs", "By Rowan Tester, 4 May 2026"],
    drops: CHROME,
  },
  {
    name: "promotion-rules",
    html: page(
      "Spring draw",
      `<h1>Spring prize draw</h1><p>Win one of 25 garden sets.</p>
       <div class="promotion-rules"><h2>Promotion rules</h2>
       <ul><li>Entries close on 30 April 2026.</li><li>One entry per household.</li></ul></div>
       <div class="promo-box"><p>Buy a mower today</p></div>`,
    ),
    schema: schemaOf({ prizes: "number", closingDate: "string" }),
    expected: { prizes: 25, closingDate: "30 April 2026" },
    quotes: {
      prizes: "Win one of 25 garden sets",
      closingDate: "Entries close on 30 April 2026",
    },
    keeps: [
      "Promotion rules",
      "Entries close on 30 April 2026",
      "One entry per household",
    ],
    drops: [...CHROME, "Buy a mower today"],
  },
  {
    name: "entities-and-spacing",
    html: page(
      "Specifications",
      `<h1>Caf&eacute; table &amp; chairs</h1><p>Height:&nbsp;74&nbsp;cm.</p><p>Weight
          (boxed):   12.5&nbsp;kg &mdash; ships   flat.</p><p>Assembly required: <em>no</em>.</p>`,
    ),
    schema: schemaOf({ heightCm: "number", weightKg: "number", assembly: "boolean" }),
    expected: { heightCm: 74, weightKg: 12.5, assembly: false },
    quotes: {
      heightCm: "Height: 74 cm",
      weightKg: "Weight (boxed): 12.5 kg — ships flat",
      assembly: "Assembly required: no",
    },
    keeps: ["Café table & chairs", "Assembly required: _no_"],
    drops: CHROME,
  },
];

/**
 * Real pipeline gaps, asserted exactly so a fix or a new gap both turn the run
 * red. Readability drops an <h1> that it uses as the page title (it repeats
 * <title>, or <title> is very short), so the headline never reaches the model
 * and a citation of it cannot verify.
 */
export const KNOWN_HEADLINE_GAPS = [
  "product-listing.productName",
  "article-metadata.headline",
  "event-details.eventName",
  "job-posting.title",
  "article-header.headline",
];

export interface ToolArguments {
  data: unknown;
  confidence?: Record<string, unknown>;
  citations?: Record<string, unknown>;
}

export function correctResponse(p: ReplayPage): ToolArguments {
  return {
    data: p.expected,
    confidence: Object.fromEntries(Object.keys(p.expected).map((f) => [f, 0.95])),
    citations: Object.fromEntries(
      Object.entries(p.quotes).map(([f, quote]) => [f, { quote, supportScore: 0.95 }]),
    ),
  };
}

export interface BadResponse {
  name: string;
  /** Body the replay server returns; a string is sent as the raw tool arguments. */
  reply: ToolArguments | string | { status: number } | { noToolCall: true };
  /** "reject": extract() must throw. Otherwise the field that must be flagged. */
  mustCatch: "reject" | { flags: string; quoteUnverified?: boolean };
}

const good = correctResponse(PRICING_PAGE);
const withCitation = (citation: unknown): ToolArguments => ({
  ...good,
  citations: { ...good.citations, monthlyPriceUsd: citation },
});
const withConfidence = (value: unknown): ToolArguments => ({
  ...good,
  confidence: { ...good.confidence, monthlyPriceUsd: value },
});
const badQuote = (quote: string): Pick<BadResponse, "reply" | "mustCatch"> => ({
  reply: withCitation({ quote, supportScore: 0.99 }),
  mustCatch: { flags: "monthlyPriceUsd", quoteUnverified: true },
});
const without = (field: string, from: Record<string, unknown> | undefined) =>
  Object.fromEntries(Object.entries(from ?? {}).filter(([k]) => k !== field));

/** Every response is for PRICING_PAGE and wrong in exactly one way. */
export const BAD_RESPONSES: BadResponse[] = [
  { name: "fabricated quote", ...badQuote("Growth costs $99 when billed yearly") },
  {
    name: "quote with an altered number",
    ...badQuote("email support with a 24 hour response time"),
  },
  {
    name: "quote taken from stripped boilerplate",
    ...badQuote("We use cookies on this site"),
  },
  { name: "quote copied from Markdown syntax", ...badQuote("| Growth | $99 | 50,000 |") },
  { name: "empty quote", ...badQuote("") },
  {
    name: "citation missing",
    reply: { ...good, citations: without("monthlyPriceUsd", good.citations) },
    mustCatch: { flags: "monthlyPriceUsd", quoteUnverified: true },
  },
  {
    name: "real quote with weak support",
    reply: withCitation({ quote: "Starter", supportScore: 0.2 }),
    mustCatch: { flags: "monthlyPriceUsd" },
  },
  {
    name: "support score out of range",
    reply: withCitation({ quote: "$99", supportScore: 95 }),
    mustCatch: { flags: "monthlyPriceUsd" },
  },
  {
    name: "low confidence",
    reply: withConfidence(0.3),
    mustCatch: { flags: "monthlyPriceUsd" },
  },
  {
    name: "confidence missing",
    reply: { ...good, confidence: without("monthlyPriceUsd", good.confidence) },
    mustCatch: { flags: "monthlyPriceUsd" },
  },
  {
    name: "confidence is not a number",
    reply: withConfidence("high"),
    mustCatch: { flags: "monthlyPriceUsd" },
  },
  {
    name: "confidence out of range",
    reply: withConfidence(95),
    mustCatch: { flags: "monthlyPriceUsd" },
  },
  {
    name: "malformed JSON",
    reply: JSON.stringify(good).slice(0, -20),
    mustCatch: "reject",
  },
  {
    name: "required field missing",
    reply: { ...good, data: without("monthlyPriceUsd", PRICING_PAGE.expected) },
    mustCatch: "reject",
  },
  {
    name: "wrong value type",
    reply: { ...good, data: { ...PRICING_PAGE.expected, monthlyPriceUsd: "$99" } },
    mustCatch: "reject",
  },
  { name: "null data", reply: { ...good, data: null }, mustCatch: "reject" },
  { name: "no tool call", reply: { noToolCall: true }, mustCatch: "reject" },
  { name: "provider error", reply: { status: 500 }, mustCatch: "reject" },
];
