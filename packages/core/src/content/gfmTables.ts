import type TurndownService from "turndown";

// Spans come from untrusted HTML; the cap keeps output proportional to input.
const MAX_SPAN = 50;

const childrenByTag = (el: Element, ...tags: string[]): Element[] =>
  Array.from(el.children).filter((c) => tags.includes(c.nodeName));

function span(cell: Element, attr: "colspan" | "rowspan"): number {
  const n = Number.parseInt(cell.getAttribute(attr) ?? "1", 10);
  return Number.isNaN(n) ? 1 : Math.min(Math.max(n, 1), MAX_SPAN);
}

/**
 * Renders data tables as GFM pipe tables (Turndown has no table support and
 * emits each cell as a loose paragraph). Nested and single-column tables are
 * almost always page layout, so they keep Turndown's default rendering.
 */
export function gfmTables(service: TurndownService): void {
  const inline = (el: Element): string =>
    service.turndown(el.innerHTML).replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();

  service.addRule("gfmTable", {
    filter: "table",
    replacement: (content, node) => {
      const table = node as unknown as Element;
      const fallback = `\n\n${content}\n\n`;
      if (table.querySelector("table")) return fallback;

      const rowEls = Array.from(table.children).flatMap((c) =>
        c.nodeName === "TR"
          ? [c]
          : ["THEAD", "TBODY", "TFOOT"].includes(c.nodeName)
            ? childrenByTag(c, "TR")
            : [],
      );

      // Spanned positions become empty cells so later columns stay aligned.
      const occupied: number[] = []; // column -> rows still covered by a rowspan
      const rows: { el: Element; cells: string[] }[] = [];
      for (const el of rowEls) {
        const cells: string[] = [];
        const skipOccupied = () => {
          while ((occupied[cells.length] ?? 0) > 0) {
            occupied[cells.length]!--;
            cells.push("");
          }
        };
        for (const cell of childrenByTag(el, "TH", "TD")) {
          skipOccupied();
          const text = inline(cell);
          const rowspan = span(cell, "rowspan");
          for (let i = 0; i < span(cell, "colspan"); i++) {
            occupied[cells.length] = rowspan - 1;
            cells.push(i === 0 ? text : "");
          }
        }
        skipOccupied();
        if (cells.length > 0) rows.push({ el, cells });
      }

      const width = rows.reduce((max, r) => Math.max(max, r.cells.length), 0);
      if (width < 2) return fallback;

      // GFM requires a header row. Leave it blank when the source has none
      // rather than promoting a data row.
      const first = rows[0]!.el;
      const hasHeader =
        first.parentElement?.nodeName === "THEAD" ||
        childrenByTag(first, "TD").length === 0;
      const header = hasHeader ? rows.shift()!.cells : [];
      while (header.length < width) header.push("");

      const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
      const caption = childrenByTag(table, "CAPTION")[0];
      const lines = [
        line(header),
        line(header.map(() => "---")),
        ...rows.map((r) => line(r.cells)),
      ];
      return `\n\n${caption ? `${inline(caption)}\n\n` : ""}${lines.join("\n")}\n\n`;
    },
  });
}
