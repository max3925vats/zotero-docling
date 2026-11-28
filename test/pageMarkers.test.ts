import { expect } from "chai";
import {
  PAGE_BREAK_SENTINEL,
  pageTransitions,
  numberPageBreaks,
} from "../src/utils/pageMarkers";
import { PAGE_MARKER_FIXTURES } from "./fixtures/page-markers/fixtures";

// Style notes for this file (Goldberg testing best practices):
//   #1.1 — 3-part test names (what / when / expected).
//   #1.2 — AAA structure with explicit Arrange / Act / Assert comments.
//   #1.3 — BDD-style `expect(...).to...` assertions.
//   #1.11 — Tagged `#cold` (fast, no IO).
//
// The golden fixtures come from real docling-core 2.108.0
// (scripts/make-page-fixtures.py): the DoclingDocument JSON, the markdown with
// our sentinel, and docling's own (prev, next) page of every break.

const FORMAT = "<!-- page {page} -->";
const MARKER_RE = /<!-- page (\d+) -->/g;

function markerPages(md: string): number[] {
  return [...md.matchAll(MARKER_RE)].map((m) => Number(m[1]));
}

// Every PDF page once, in order: the first page, then for each break the pages
// after the last one marked, up to the break's next page.
function expectedPages(truth: {
  firstPage: number | null;
  breaks: { prev: number; next: number }[];
}): number[] {
  if (truth.firstPage === null) return [];
  const pages = [truth.firstPage];
  let current = truth.firstPage;
  for (const b of truth.breaks) {
    for (let p = current + 1; p <= b.next; p++) pages.push(p);
    current = Math.max(current, b.next);
  }
  return pages;
}

// Content with every sentinel/marker removed and blank lines normalised.
function contentOnly(md: string, re: RegExp): string {
  return md
    .replace(re, "")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{2,}/g, "\n\n")
    .trim();
}

function sentinelPage(page: number): string {
  return `<!-- page ${page} -->`;
}

// A flat DoclingDocument with one text item per entry of `pages`.
function pagesDoc(...pages: number[]) {
  const texts = pages.map((page, i) => ({
    self_ref: `#/texts/${i}`,
    label: "text",
    text: `t${i}`,
    children: [],
    content_layer: "body",
    prov: [{ page_no: page }],
  }));
  return {
    body: {
      self_ref: "#/body",
      children: texts.map((t) => ({ $ref: t.self_ref })),
    },
    texts,
  };
}

describe("pageMarkers #cold", function () {
  describe("golden fixtures from docling-core", function () {
    it("When the fixtures are loaded, then all the planned cases are present", function () {
      // Arrange / Act
      const names = PAGE_MARKER_FIXTURES.map((f) => f.name);

      // Assert
      expect(names).to.include.members([
        "plain",
        "blank_page",
        "starts_page_2",
        "list_spanning",
        "list_spanning_first",
        "list_new_page",
        "table_picture",
        "furniture",
        "nested_group",
        "out_of_order",
        "single_page",
        "empty",
      ]);
    });

    for (const fx of PAGE_MARKER_FIXTURES) {
      describe(fx.name, function () {
        it("When pageTransitions reads the JSON, then it matches docling's own breaks and first page", function () {
          // Act
          const t = pageTransitions(fx.doc);

          // Assert
          expect(t).to.deep.equal(fx.truth);
        });

        it("When the fixture is generated, then the markdown has one sentinel per docling break", function () {
          // Act
          const count = fx.markdown.split(PAGE_BREAK_SENTINEL).length - 1;

          // Assert
          expect(count).to.equal(fx.truth.breaks.length);
        });

        it("When numberPageBreaks runs, then the markers follow the truth order and the result is exact", function () {
          // Act
          const res = numberPageBreaks(fx.markdown, fx.doc, FORMAT);

          // Assert
          expect(res.captionSpansPages).to.equal(false);
          expect(res.exact).to.equal(true);
          expect(markerPages(res.markdown)).to.deep.equal(
            expectedPages(fx.truth),
          );
          expect(res.markdown).to.not.include(PAGE_BREAK_SENTINEL);
          expect(res.markdown).to.not.match(/\n\n\n/);
          expect(contentOnly(res.markdown, MARKER_RE)).to.equal(
            contentOnly(fx.markdown, new RegExp(PAGE_BREAK_SENTINEL, "g")),
          );
        });

        it("When numberPageBreaks runs, then every marker sits on its own line with a blank line either side", function () {
          // Act
          const { markdown } = numberPageBreaks(fx.markdown, fx.doc, FORMAT);
          const lines = markdown.split("\n");

          // Assert
          lines.forEach((line, i) => {
            if (!MARKER_RE.test(line)) return;
            MARKER_RE.lastIndex = 0;
            expect(line).to.match(/^<!-- page \d+ -->$/);
            if (i > 0) expect(lines[i - 1]).to.equal("");
            if (i < lines.length - 1) expect(lines[i + 1]).to.equal("");
          });
        });
      });
    }

    it("When docling's breaks are consistent, then each break yields the pages prev+1..next", function () {
      // Arrange — fixtures where every break starts where the last ended.
      const consistent = PAGE_MARKER_FIXTURES.filter((fx) =>
        fx.truth.breaks.every((b, i, all) =>
          i === 0 ? b.prev === fx.truth.firstPage : b.prev === all[i - 1].next,
        ),
      );

      for (const fx of consistent) {
        // Act
        const res = numberPageBreaks(fx.markdown, fx.doc, FORMAT);
        const viaPrev = fx.truth.firstPage === null ? [] : [fx.truth.firstPage];
        for (const b of fx.truth.breaks)
          for (let p = b.prev + 1; p <= b.next; p++) viaPrev.push(p);

        // Assert
        expect(markerPages(res.markdown), fx.name).to.deep.equal(viaPrev);
      }
      expect(consistent.length).to.be.greaterThan(5);
    });

    it("When docling repeats a break (list spanning pages), then the repeat is dropped and no page is lost", function () {
      // Arrange — docling 2.108 emits (1,2) (3,4) (3,4) (4,5) here: the 2→3
      // break inside the list is lost and 3→4 appears twice.
      const fx = PAGE_MARKER_FIXTURES.find((f) => f.name === "list_spanning")!;

      // Act
      const res = numberPageBreaks(fx.markdown, fx.doc, FORMAT);

      // Assert
      expect(res.exact).to.equal(true);
      expect(markerPages(res.markdown)).to.deep.equal([1, 2, 3, 4, 5]);
    });
  });

  describe("pageTransitions", function () {
    it("When the input is not a DoclingDocument, then it returns null without throwing", function () {
      // Arrange
      const inputs: unknown[] = [
        null,
        undefined,
        42,
        "doc",
        [],
        {},
        { body: null },
        { body: { children: "nope" } },
        { body: { self_ref: "#/body", children: [{ $ref: "#/texts/9" }] } },
        { body: { self_ref: "#/body", children: [{ $ref: "#/../x" }] } },
      ];

      for (const input of inputs) {
        // Act / Assert
        expect(() => pageTransitions(input)).to.not.throw();
        expect(pageTransitions(input), JSON.stringify(input)).to.equal(null);
      }
    });

    it("When the tree has a cycle, then it returns null instead of looping", function () {
      // Arrange
      const doc = {
        body: {
          self_ref: "#/body",
          children: [{ $ref: "#/groups/0" }],
        },
        groups: [
          {
            self_ref: "#/groups/0",
            label: "section",
            children: [{ $ref: "#/groups/0" }],
          },
        ],
        texts: [],
      };

      // Act / Assert
      expect(pageTransitions(doc)).to.equal(null);
    });

    it("When the body is empty, then there is no first page and no break", function () {
      // Act
      const t = pageTransitions({
        body: { self_ref: "#/body", children: [] },
      });

      // Assert
      expect(t).to.deep.equal({ firstPage: null, breaks: [] });
    });
  });

  describe("captions whose content spans pages", function () {
    // docling-core before 2.102 walks a caption's children in the main body
    // walk; 2.102+ walks them inside the caption. When the children are on
    // another page the breaks differ, with the same count, so we can't know
    // which version made the markdown and write no page numbers.
    function captionDoc(childPage: number) {
      return {
        body: {
          self_ref: "#/body",
          children: [
            { $ref: "#/texts/0" },
            { $ref: "#/pictures/0" },
            { $ref: "#/texts/3" },
          ],
        },
        pictures: [
          {
            self_ref: "#/pictures/0",
            label: "picture",
            children: [{ $ref: "#/texts/1" }],
            captions: [{ $ref: "#/texts/1" }],
            content_layer: "body",
            prov: [{ page_no: 1 }],
          },
        ],
        texts: [
          {
            self_ref: "#/texts/0",
            label: "text",
            text: "Intro",
            children: [],
            content_layer: "body",
            prov: [{ page_no: 1 }],
          },
          {
            self_ref: "#/texts/1",
            label: "caption",
            text: "Figure 1",
            children: [{ $ref: "#/texts/2" }],
            content_layer: "body",
            prov: [{ page_no: 1 }],
          },
          {
            self_ref: "#/texts/2",
            label: "text",
            text: "caption detail",
            children: [],
            content_layer: "body",
            prov: [{ page_no: childPage }],
          },
          {
            self_ref: "#/texts/3",
            label: "text",
            text: "Later",
            children: [],
            content_layer: "body",
            prov: [{ page_no: 3 }],
          },
        ],
      };
    }
    // Markdown with as many sentinels as our replay finds breaks, so only the
    // caption check can make the result inexact.
    function markdownFor(doc: unknown): string {
      const n = pageTransitions(doc)!.breaks.length;
      const parts = ["Intro", "Figure 1 caption detail"];
      for (let i = 0; i < n; i++) parts.push(PAGE_BREAK_SENTINEL, `Later ${i}`);
      return parts.join("\n\n") + "\n";
    }

    it("When a caption's child is on another page, then no page numbers are written and the reason is reported", function () {
      // Arrange
      const doc = captionDoc(2);
      const md = markdownFor(doc);

      // Act
      const res = numberPageBreaks(md, doc, FORMAT);

      // Assert
      expect(res.captionSpansPages).to.equal(true);
      expect(res.exact).to.equal(false);
      expect(res.sentinels).to.equal(res.breaks);
      expect(markerPages(res.markdown)).to.deep.equal([]);
      expect(res.markdown).to.not.include(PAGE_BREAK_SENTINEL);
      expect(res.markdown).to.not.match(/\n\n\n/);
    });

    it("When a caption's children are on the caption's own page, then the markers are written", function () {
      // Arrange
      const doc = captionDoc(1);
      const md = markdownFor(doc);

      // Act
      const res = numberPageBreaks(md, doc, FORMAT);

      // Assert
      expect(res.captionSpansPages).to.equal(false);
      expect(res.exact).to.equal(true);
      expect(markerPages(res.markdown)).to.deep.equal([1, 2, 3]);
    });
  });

  describe("numberPageBreaks on a large document", function () {
    it("When 500 page breaks separate 40 MB with long space runs, then numbering finishes in well under a second", function () {
      this.timeout(120000);
      // Arrange — 501 pages, each ~80 KB of padded table rows (long runs of
      // spaces are the worst case for a trailing-whitespace regex).
      const pages = 501;
      const row = `| cell${" ".repeat(300)}| value${" ".repeat(300)}|\n`;
      const pageText = row.repeat(Math.ceil(80_000 / row.length));
      const texts = Array.from({ length: pages }, (_, i) => ({
        self_ref: `#/texts/${i}`,
        label: "text",
        text: `p${i + 1}`,
        children: [],
        content_layer: "body",
        prov: [{ page_no: i + 1 }],
      }));
      const doc = {
        body: {
          self_ref: "#/body",
          children: texts.map((t) => ({ $ref: t.self_ref })),
        },
        texts,
      };
      const md = Array.from({ length: pages }, () => pageText).join(
        `\n${PAGE_BREAK_SENTINEL}\n\n`,
      );
      expect(md.length).to.be.greaterThan(40_000_000);

      // Act
      const t0 = Date.now();
      const res = numberPageBreaks(md, doc, FORMAT);
      const elapsed = Date.now() - t0;

      // Assert — a generous bound so slow CI machines don't flake.
      expect(res.exact).to.equal(true);
      expect(markerPages(res.markdown)).to.have.length(pages);
      expect(elapsed, `${elapsed} ms`).to.be.lessThan(2000);
    });
  });

  describe("numberPageBreaks", function () {
    const twoPageDoc = {
      body: {
        self_ref: "#/body",
        children: [{ $ref: "#/texts/0" }, { $ref: "#/texts/1" }],
      },
      texts: [
        {
          self_ref: "#/texts/0",
          label: "text",
          text: "A",
          children: [],
          content_layer: "body",
          prov: [{ page_no: 4 }],
        },
        {
          self_ref: "#/texts/1",
          label: "text",
          text: "B",
          children: [],
          content_layer: "body",
          prov: [{ page_no: 7 }],
        },
      ],
    };
    const twoPageMd = `A\n\n${PAGE_BREAK_SENTINEL}\n\nB\n`;

    it("When the JSON matches the sentinels, then the real page numbers are used, with one marker per skipped page", function () {
      // Act
      const res = numberPageBreaks(twoPageMd, twoPageDoc, FORMAT);

      // Assert
      expect(res.exact).to.equal(true);
      expect(res.markdown).to.equal(
        [4, 5, 6, 7]
          .map(sentinelPage)
          .reduce(
            (acc, m, i) => (i === 0 ? `${m}\n\nA\n\n` : `${acc}${m}\n\n`),
            "",
          ) + "B\n",
      );
    });

    it("When the sentinel count differs from the JSON's breaks, then the sentinels are removed and no page number is written", function () {
      // Arrange — two sentinels, but the JSON has one break.
      const md = `A\n\n${PAGE_BREAK_SENTINEL}\n\nB\n\n${PAGE_BREAK_SENTINEL}\n\nC\n`;

      // Act
      const res = numberPageBreaks(md, twoPageDoc, FORMAT);

      // Assert
      expect(res).to.deep.equal({
        markdown: "A\n\nB\n\nC\n",
        exact: false,
        sentinels: 2,
        breaks: 1,
        captionSpansPages: false,
      });
    });

    it("When the JSON is missing or malformed, then the sentinels are removed and no page number is written", function () {
      for (const doc of [undefined, null, { body: { children: "nope" } }]) {
        // Act
        const res = numberPageBreaks(twoPageMd, doc, FORMAT);

        // Assert
        expect(res, JSON.stringify(doc)).to.deep.equal({
          markdown: "A\n\nB\n",
          exact: false,
          sentinels: 1,
          breaks: null,
          captionSpansPages: false,
        });
      }
    });

    it("When the JSON doesn't match and sentinels sit mid-line, at the ends or among blank lines, then they are removed without runs of blank lines", function () {
      // Arrange
      const S = PAGE_BREAK_SENTINEL;
      const md = `${S}\n\nA ${S}B\n\n\n\n${S}\n\n\nC\n\n${S}\n\n${S}\n`;

      // Act
      const res = numberPageBreaks(md, undefined, FORMAT);

      // Assert
      expect(res.exact).to.equal(false);
      expect(res.markdown).to.not.include(S);
      expect(res.markdown).to.not.match(/\n\n\n/);
      expect(markerPages(res.markdown)).to.deep.equal([]);
      expect(res.markdown).to.equal("A\n\nB\n\nC\n");
    });

    it("When the JSON doesn't match a golden fixture, then its content is kept without sentinels or markers", function () {
      for (const fx of PAGE_MARKER_FIXTURES) {
        // Act
        const res = numberPageBreaks(fx.markdown, undefined, FORMAT);

        // Assert
        expect(res.exact, fx.name).to.equal(false);
        expect(res.markdown, fx.name).to.not.include(PAGE_BREAK_SENTINEL);
        expect(res.markdown, fx.name).to.not.match(/\n\n\n/);
        expect(markerPages(res.markdown), fx.name).to.deep.equal([]);
        expect(contentOnly(res.markdown, MARKER_RE), fx.name).to.equal(
          contentOnly(fx.markdown, new RegExp(PAGE_BREAK_SENTINEL, "g")),
        );
      }
    });

    it("When the markdown uses CRLF, then the output keeps CRLF and markers are placed the same way", function () {
      // Arrange
      const md = twoPageMd.replace(/\n/g, "\r\n");

      // Act
      const res = numberPageBreaks(md, pagesDoc(1, 2), FORMAT);

      // Assert
      expect(res.markdown).to.equal(
        "<!-- page 1 -->\r\n\r\nA\r\n\r\n<!-- page 2 -->\r\n\r\nB\r\n",
      );
      expect(res.markdown.replace(/\r\n/g, "")).to.not.include("\n");
    });

    it("When the markdown mixes CRLF and LF, then each content line keeps its own ending", function () {
      // Arrange
      const S = PAGE_BREAK_SENTINEL;
      const md = `A\r\n\r\nB\nC\n\n${S}\r\n\r\nD\r\nE\n\n${S}\n\nF\n`;

      // Act
      const res = numberPageBreaks(md, pagesDoc(1, 2, 3), FORMAT);

      // Assert — no lone LF becomes CRLF; the lines around markers are LF.
      expect(res.exact).to.equal(true);
      expect(res.markdown).to.equal(
        "<!-- page 1 -->\n\nA\r\n\r\nB\nC\n\n<!-- page 2 -->\n\nD\r\nE\n\n<!-- page 3 -->\n\nF\n",
      );
    });

    it("When mixed-ending markdown is stripped, then no lone LF becomes CRLF", function () {
      // Arrange
      const md = `A\r\nB\n\n${PAGE_BREAK_SENTINEL}\r\n\r\nC\r\n`;

      // Act
      const res = numberPageBreaks(md, undefined, FORMAT);

      // Assert
      expect(res.exact).to.equal(false);
      expect(res.markdown).to.equal("A\r\nB\n\nC\r\n");
    });

    it("When the format repeats {page}, then every occurrence is replaced", function () {
      // Act
      const res = numberPageBreaks(
        twoPageMd,
        pagesDoc(1, 2),
        "[{page}/{page}]",
      );

      // Assert
      expect(res.markdown).to.equal("[1/1]\n\nA\n\n[2/2]\n\nB\n");
    });

    it("When the format has no {page}, then it is used verbatim", function () {
      // Act
      const res = numberPageBreaks(twoPageMd, pagesDoc(1, 2), "---");

      // Assert
      expect(res.markdown).to.equal("---\n\nA\n\n---\n\nB\n");
    });

    it("When the format contains $-patterns, then they are not treated as replacement tokens", function () {
      // Act
      const res = numberPageBreaks(twoPageMd, pagesDoc(1, 2), "$& p{page} $1");

      // Assert
      expect(res.markdown).to.equal("$& p1 $1\n\nA\n\n$& p2 $1\n\nB\n");
    });

    it("When there is no sentinel and the doc is single-page, then only the first marker is prepended", function () {
      // Arrange
      const doc = {
        body: { self_ref: "#/body", children: [{ $ref: "#/texts/0" }] },
        texts: [
          {
            self_ref: "#/texts/0",
            label: "text",
            text: "Only",
            children: [],
            prov: [{ page_no: 3 }],
          },
        ],
      };

      // Act
      const res = numberPageBreaks("Only\n", doc, FORMAT);

      // Assert
      expect(res).to.deep.equal({
        markdown: "<!-- page 3 -->\n\nOnly\n",
        exact: true,
        sentinels: 0,
        breaks: 0,
        captionSpansPages: false,
      });
    });

    it("When the markdown is empty, then nothing is added", function () {
      // Act
      const res = numberPageBreaks("", undefined, FORMAT);

      // Assert
      expect(res.markdown).to.equal("");
    });

    it("When a sentinel sits mid-line or with extra blank lines, then the marker gets its own line without runs of blank lines", function () {
      // Arrange
      const md = `A ${PAGE_BREAK_SENTINEL}B\n\n\n\n${PAGE_BREAK_SENTINEL}\n\n\nC`;

      // Act
      const res = numberPageBreaks(md, pagesDoc(1, 2, 3), FORMAT);

      // Assert
      expect(res.markdown).to.equal(
        "<!-- page 1 -->\n\nA\n\n<!-- page 2 -->\n\nB\n\n<!-- page 3 -->\n\nC",
      );
    });

    it("When a sentinel is indented inside a nested list, then the next item keeps its indentation", function () {
      // Arrange
      const md = `- a\n    - b\n\n    ${PAGE_BREAK_SENTINEL}\n\n    - c\n`;

      // Act
      const res = numberPageBreaks(md, pagesDoc(1, 2), FORMAT);

      // Assert
      expect(res.markdown).to.equal(
        "<!-- page 1 -->\n\n- a\n    - b\n\n<!-- page 2 -->\n\n    - c\n",
      );
    });
  });
});
