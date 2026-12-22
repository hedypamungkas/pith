// Synthetic pages only: no copied third-party HTML.
const PROSE = `<p>${"This paragraph is ordinary article prose, with commas, long enough to score as real content. ".repeat(4)}</p>`;

export const markdownPage = (article: string, bodyAttrs = ""): string =>
  `<!doctype html><html><head><title>Fixture Page</title></head><body ${bodyAttrs}>` +
  `<header><p>Site banner text</p></header><main><article>${PROSE}${article}${PROSE}</article></main>` +
  `<footer>Site footer text</footer></body></html>`;

export interface MarkdownFixture {
  name: string;
  html: string;
  contains: string[];
  excludes?: string[];
}

export const MARKDOWN_FIXTURES: MarkdownFixture[] = [
  {
    name: "table with a header row, inline markup and pipes",
    html: markdownPage(
      `<table><caption>Plans</caption><thead><tr><th>Plan</th><th>Price</th></tr></thead>` +
        `<tbody><tr><td><strong>Basic</strong></td><td>5 | month</td></tr>` +
        `<tr><td><p>Pro</p><p>annual</p></td><td>9</td></tr></tbody></table>`,
    ),
    contains: [
      "Plans\n\n| Plan | Price |\n| --- | --- |\n| **Basic** | 5 \\| month |\n| Pro annual | 9 |",
    ],
  },
  {
    name: "headerless table keeps its first row as data",
    html: markdownPage(
      `<table><tr><th>Height</th><td>10 cm</td></tr><tr><th>Width</th><td>4 cm</td></tr></table>`,
    ),
    contains: ["|  |  |\n| --- | --- |\n| Height | 10 cm |\n| Width | 4 cm |"],
  },
  {
    name: "colspan and rowspan keep later columns aligned",
    html: markdownPage(
      `<table><tr><th>Region</th><th>Q1</th><th>Q2</th></tr>` +
        `<tr><td rowspan="2">North</td><td>1</td><td>2</td></tr>` +
        `<tr><td>3</td><td>4</td></tr>` +
        `<tr><td>South</td><td colspan="2">none</td></tr></table>`,
    ),
    contains: [
      "| Region | Q1 | Q2 |\n| --- | --- | --- |\n| North | 1 | 2 |\n|  | 3 | 4 |\n| South | none |  |",
    ],
  },
  {
    name: "header inside the article survives, the site banner does not",
    html: markdownPage(
      `<header id="header" class="entry-header"><h2>In-article headline</h2><p>Standfirst by Example Author.</p></header>`,
    ),
    contains: ["In-article headline", "Standfirst by Example Author."],
    excludes: ["Site banner text", "Site footer text"],
  },
  {
    name: "promotion rules survive, promo and subscribe blocks do not",
    html: markdownPage(
      `<div class="promotion-rules"><h2>Promotion rules</h2><p>One entry per household.</p></div>` +
        `<div class="promo-box"><p>Buy one today</p></div>` +
        `<div class="promotion subscribe"><p>Join our list</p></div>`,
    ),
    contains: ["Promotion rules", "One entry per household."],
    excludes: ["Buy one today", "Join our list"],
  },
  {
    name: "state class on <body> does not delete the page",
    html: markdownPage(`<p>Body survives.</p>`, `class="modal-open"`),
    contains: ["Body survives."],
    excludes: ["Site banner text"],
  },
];
