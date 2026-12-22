import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { gfmTables } from "./gfmTables.js";

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
});
turndown.use(gfmTables);

// Readability's density-scoring can misjudge small/ambiguous pages and pull
// boilerplate into the "article" it returns (observed directly: a cookie
// banner sibling to <main> ended up inside Readability's output). Stripping
// known-boilerplate elements first is defense-in-depth, not a workaround for
// this one page — sites reliably mark this content with these patterns.
const BOILERPLATE_SELECTOR =
  "nav, footer, header, aside, [role='banner'], [role='navigation'], " +
  "[class*='cookie'], [id*='cookie'], [class*='consent'], [id*='consent'], " +
  "[class*='modal'], [class*='popup'], [class*='newsletter'], " +
  "[class*='subscribe'], [class*='advertisement'], [class*='promo']";

/**
 * Removes boilerplate, sparing the selector's known false positives. Class
 * names on spared elements (and header ids) are cleared because Readability penalizes the same
 * words ("header", "promo") and would drop the content anyway.
 */
function stripBoilerplate(document: Document): void {
  // "promotion" names real content (e.g. promotion rules), unlike "promo".
  document.querySelectorAll("[class*='promotion']").forEach((el) => {
    el.setAttribute(
      "class",
      (el.getAttribute("class") ?? "").replaceAll("promotion", ""),
    );
  });
  // Inside <article>/<main>, <header> holds the headline and standfirst; only
  // a page-level one is a banner.
  document.querySelectorAll("article header, main header").forEach((el) => {
    el.removeAttribute("class");
    el.removeAttribute("id");
  });

  document.querySelectorAll(BOILERPLATE_SELECTOR).forEach((el) => {
    // Page containers can match through a state class like "modal-open".
    if (el.matches("html, body, main, article")) return;
    if (el.matches("header:not([role='banner'])") && el.closest("article, main")) {
      return;
    }
    el.remove();
  });
}

const normalize = (s: string | null): string => (s ?? "").replace(/\s+/g, " ").trim();

const words = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

interface Heading {
  text: string;
  inContent: boolean;
}

/** Must run before Readability, which rewrites the document. */
function collectHeadings(document: Document): Heading[] {
  return ["h1", "h2"].flatMap((tag) =>
    Array.from(document.querySelectorAll(tag), (el) => ({
      text: normalize(el.textContent),
      inContent: el.closest("article, main") !== null,
    })).filter((h) => h.text !== ""),
  );
}

/**
 * The headline Readability left out, or null if there is none to restore. It
 * drops a heading that resembles the page title, because Reader View prints the
 * title separately, and one outside the element it picks as the article. Our
 * callers read only the body, so either way the headline would be lost.
 */
function missingHeadline(
  headings: Heading[],
  title: string,
  content: Element,
): string | null {
  const titleWords = new Set(words(title));
  const headline = headings.find(({ text, inContent }) => {
    if (text.toLowerCase() === title.toLowerCase()) return true;
    // Outside the content, a partial match is more likely the site's name.
    if (!inContent) return false;
    const w = words(text);
    return w.length > 0 && w.filter((x) => titleWords.has(x)).length / w.length > 0.75;
  })?.text;
  if (!headline) return null;
  const present = Array.from(content.querySelectorAll("h1, h2, h3, h4, h5, h6, p")).some(
    (el) => normalize(el.textContent).toLowerCase() === headline.toLowerCase(),
  );
  return present ? null : headline;
}

/** Built through the DOM so the text is escaped as HTML, then as Markdown. */
function headingHtml(dom: JSDOM, text: string): string {
  const h1 = dom.window.document.createElement("h1");
  h1.textContent = text;
  return h1.outerHTML;
}

export interface ExtractedContent {
  title: string | null;
  markdown: string;
  text: string;
}

/**
 * Strips boilerplate (nav, footers, cookie banners) via Readability, then
 * converts the remaining main content to Markdown. This is the JS equivalent
 * of Trafilatura, chosen so the whole engine stays on one language/runtime.
 */
export function htmlToMarkdown(html: string, url: string): ExtractedContent {
  const dom = new JSDOM(html, { url });
  stripBoilerplate(dom.window.document);

  const headings = collectHeadings(dom.window.document);
  const reader = new Readability<Element>(dom.window.document, {
    serializer: (el) => el as Element,
  });
  const article = reader.parse();

  if (!article || !article.content) {
    // Readability couldn't confidently isolate an article (common on short
    // pages). Prefer a semantic <main>/<article> element over the whole
    // <body> so nav/footer/cookie-banner boilerplate isn't dragged in.
    const fallbackEl =
      dom.window.document.querySelector("main, article") ?? dom.window.document.body;
    const bodyText = fallbackEl?.textContent?.trim() ?? "";
    return {
      title: dom.window.document.title || null,
      markdown: bodyText,
      text: bodyText,
    };
  }

  const headline = missingHeadline(
    headings,
    normalize(article.title ?? ""),
    article.content,
  );
  const markdown = turndown.turndown(article.content.innerHTML).trim();
  const text = (article.textContent ?? "").trim();
  return {
    title: article.title ?? null,
    markdown: headline
      ? `${turndown.turndown(headingHtml(dom, headline))}\n\n${markdown}`
      : markdown,
    text: headline ? `${headline}\n\n${text}` : text,
  };
}
