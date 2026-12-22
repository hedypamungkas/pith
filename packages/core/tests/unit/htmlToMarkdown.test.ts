import { describe, expect, it } from "vitest";
import { htmlToMarkdown } from "../../src/content/htmlToMarkdown.js";
import { MARKDOWN_FIXTURES, markdownPage } from "../helpers/markdownFixtures.js";
import { SAMPLE_HTML } from "../helpers/testServer.js";

describe("htmlToMarkdown", () => {
  it("strips nav/footer/cookie-banner boilerplate and keeps the article body", () => {
    const { title, markdown } = htmlToMarkdown(
      SAMPLE_HTML,
      "https://example.test/article",
    );

    expect(title).toBe("Sample Article");
    expect(markdown).toContain("real content that should survive extraction");
    expect(markdown).not.toContain("We use cookies");
    expect(markdown).not.toContain("Copyright 2026");
  });

  it("falls back to <main>/<article>/<body> text when Readability finds no article", () => {
    // Only boilerplate, which is stripped first -> Readability sees an empty
    // document -> parse() returns null -> the no-article fallback path runs,
    // preferring a semantic <main>/<article> over the whole <body>.
    const html =
      `<!doctype html><html><head><title>Stub</title></head>` +
      `<body><nav>nav links</nav><footer>foot</footer></body></html>`;
    const { title, markdown } = htmlToMarkdown(html, "https://example.test/stub");
    expect(title).toBe("Stub");
    expect(markdown.trim()).toBe("");
  });

  it.each(MARKDOWN_FIXTURES)("$name", ({ html, contains, excludes = [] }) => {
    const { markdown } = htmlToMarkdown(html, "https://example.test/fixture");
    for (const s of contains) expect(markdown).toContain(s);
    for (const s of excludes) expect(markdown).not.toContain(s);
  });

  it("bounds output for hostile span values", () => {
    const { markdown } = htmlToMarkdown(
      markdownPage(
        `<table><tr><td colspan="999999999" rowspan="999999999">a</td><td>b</td></tr><tr><td>c</td></tr></table>`,
      ),
      "https://example.test/fixture",
    );
    expect(markdown).toContain("| a |");
    expect(markdown.length).toBeLessThan(5_000);
  });

  describe("headline", () => {
    const H = "Harbour Bridge Reopens After Repairs";
    const PROSE = `<p>${"Ordinary prose, with commas, that reads like a genuine article body. ".repeat(8)}</p>`;
    const convert = (title: string, body: string) =>
      htmlToMarkdown(
        `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`,
        "https://example.test/headline",
      );
    const headingsOf = (markdown: string) =>
      markdown.split("\n").filter((line) => line.startsWith("#"));
    const article = (inner: string) => `<main><article>${inner}${PROSE}</article></main>`;

    it.each([
      ["equal to the page title", H, article(`<h1>${H}</h1>`)],
      ["with a very short page title", "News", article(`<h1>${H}</h1>`)],
      [
        "with a site suffix in the title",
        `${H} | Example Site`,
        article(`<h1>${H}</h1>`),
      ],
      [
        "outside the article element",
        H,
        `<main><h1>${H}</h1><article>${PROSE}</article></main>`,
      ],
    ])("is kept once in markdown and text: %s", (_name, title, body) => {
      const { markdown, text } = convert(title, body);
      expect(headingsOf(markdown)).toEqual([`# ${H}`]);
      expect(text.split(H)).toHaveLength(2);
      expect(text.startsWith(`${H}\n\n`)).toBe(true);
    });

    it("is not added again when the article body already has it", () => {
      const { markdown } = convert(H, article(`<h1>${H}</h1><h2>${H}</h2>`));
      expect(headingsOf(markdown)).toEqual([`## ${H}`]);
    });

    it("is not invented for a page without one", () => {
      const { title, markdown, text } = convert(H, article(""));
      expect(title).toBe(H);
      expect(markdown).not.toContain(H);
      expect(text).not.toContain(H);
    });

    it("does not mistake the site name for it", () => {
      const { markdown } = convert(
        "Post title here | Example Site",
        `<div id="masthead"><h1>Example Site</h1></div>${article("<h2>Post title here</h2>")}`,
      );
      expect(headingsOf(markdown)).toEqual(["## Post title here"]);
    });
  });
});
