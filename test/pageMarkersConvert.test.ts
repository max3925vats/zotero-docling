import { assert } from "chai";
import { config } from "../package.json";
import {
  convertAttachment,
  setFetchOverrideForTests,
} from "../src/modules/convert";
import { buildFrontmatter } from "../src/utils/frontmatter";
import {
  numberPageBreaks,
  PAGE_BREAK_SENTINEL,
} from "../src/utils/pageMarkers";
import { findMatchingMdChild } from "../src/utils/zotero";
import { PAGE_MARKER_FIXTURES } from "./fixtures/page-markers/fixtures";
import {
  cleanupTestItems,
  makeFileAttachment,
  makeParentItem,
} from "./_zoteroItems";

// Issue #76 end to end: a scripted docling-serve returns the markdown with our
// sentinel plus the DoclingDocument JSON, and the attached .md carries exact
// page markers — sync and async, frontmatter first, export copy identical.
//
// Style: 3-part names, Arrange / Act / Assert.

const P = config.prefsPrefix;
const TOUCHED = [
  "serverUrl",
  "useAsyncEndpoint",
  "addFrontmatter",
  "attachToItem",
  "exportFolderPath",
  "advancedJson",
  "pageMarkers",
  "pageMarkerFormat",
];
const set = (k: string, v: unknown) =>
  Zotero.Prefs.set(`${P}.${k}`, v as never, true);

const FORMAT = "<!-- page {page} -->";
const MARKER_RE = /<!-- page (\d+) -->/g;
const markerPages = (md: string) =>
  [...md.matchAll(MARKER_RE)].map((m) => Number(m[1]));

function fixture(name: string) {
  const fx = PAGE_MARKER_FIXTURES.find((f) => f.name === name);
  if (!fx) throw new Error(`missing fixture ${name}`);
  return fx;
}

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200 });

/**
 * A scripted docling-serve. `body` is the convert result; the form of the
 * (sync or async) convert request is recorded in `seen`.
 */
function server(
  body: unknown,
  seen: { form?: FormData; urls: string[] },
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.urls.push(url);
    if (url.endsWith("/v1/convert/file/async")) {
      seen.form = init?.body as FormData;
      return json({ task_id: "t-pages", task_status: "pending" });
    }
    if (url.includes("/v1/status/poll/")) {
      return json({ task_id: "t-pages", task_status: "success" });
    }
    if (url.endsWith("/v1/convert/file")) {
      seen.form = init?.body as FormData;
      return json(body);
    }
    if (url.includes("/v1/result/")) return json(body);
    return json({ status: "ok" });
  }) as typeof fetch;
}

describe("page markers in conversions (#76)", function () {
  this.timeout(20000);
  let exportDir: string | null = null;

  before(function () {
    const g = globalThis as any;
    g.addon = (Zotero as any)[config.addonInstance];
    // A getter, not a snapshot: window loads replace addon.data.ztoolkit.
    Object.defineProperty(g, "ztoolkit", {
      configurable: true,
      get: () => g.addon.data.ztoolkit,
    });
  });

  beforeEach(function () {
    set("serverUrl", "http://docling.test");
    set("useAsyncEndpoint", false);
    set("addFrontmatter", true);
    set("attachToItem", true);
    set("pageMarkers", true);
    set("pageMarkerFormat", FORMAT);
  });

  afterEach(async function () {
    setFetchOverrideForTests(null);
    for (const k of TOUCHED) Zotero.Prefs.clear(`${P}.${k}`, true);
    await cleanupTestItems();
    if (exportDir) {
      await IOUtils.remove(exportDir, { recursive: true, ignoreAbsent: true });
      exportDir = null;
    }
  });

  async function convertOne(): Promise<{
    parent: Zotero.Item;
    result: Awaited<ReturnType<typeof convertAttachment>>;
    md: string | null;
  }> {
    const parent = await makeParentItem("Page markers paper");
    const pdf = await makeFileAttachment(
      parent,
      "paper.pdf",
      "application/pdf",
      "%PDF-1.4",
    );
    const result = await convertAttachment(pdf);
    const child = findMatchingMdChild(parent.id, "paper.pdf");
    const path = child ? child.getFilePath() : null;
    const md = path ? await IOUtils.readUTF8(path as string) : null;
    return { parent, result, md };
  }

  for (const mode of ["sync", "async"] as const) {
    it(`When a ${mode} conversion returns markdown and JSON, then the attached .md has exact page markers after the frontmatter`, async function () {
      // Arrange: blank_page jumps 3 → 5, so page 4 must appear too.
      set("useAsyncEndpoint", mode === "async");
      const fx = fixture("blank_page");
      const seen: { form?: FormData; urls: string[] } = { urls: [] };
      setFetchOverrideForTests(
        server(
          {
            status: "success",
            document: { md_content: fx.markdown, json_content: fx.doc },
          },
          seen,
        ),
      );

      // Act
      const { parent, result, md } = await convertOne();

      // Assert
      assert.strictEqual(result.status, "ok");
      assert.deepStrictEqual(seen.form!.getAll("to_formats"), ["md", "json"]);
      assert.strictEqual(
        seen.form!.get("md_page_break_placeholder"),
        PAGE_BREAK_SENTINEL,
      );
      const expectedBody = numberPageBreaks(fx.markdown, fx.doc, FORMAT);
      assert.isTrue(expectedBody.exact);
      assert.strictEqual(
        md,
        `${buildFrontmatter(parent)}\n${expectedBody.markdown}`,
      );
      assert.isTrue(md!.startsWith("---\n"), "frontmatter stays first");
      assert.deepStrictEqual(markerPages(md!), [1, 2, 3, 4, 5]);
      assert.notInclude(md!, PAGE_BREAK_SENTINEL);
    });
  }

  it("When a page spans a list, then the markers stay in order and every page appears once", async function () {
    // Arrange
    set("addFrontmatter", false);
    const fx = fixture("list_spanning");
    setFetchOverrideForTests(
      server(
        {
          status: "success",
          document: { md_content: fx.markdown, json_content: fx.doc },
        },
        { urls: [] },
      ),
    );

    // Act
    const { result, md } = await convertOne();

    // Assert
    assert.strictEqual(result.status, "ok");
    assert.deepStrictEqual(markerPages(md!), [1, 2, 3, 4, 5]);
    assert.isTrue(md!.startsWith("<!-- page 1 -->"));
  });

  it("When the JSON doesn't match the markdown, then the .md is still attached without page numbers and a warning is logged", async function () {
    // Arrange: blank_page markdown (3 breaks) with list_spanning JSON (4).
    const fx = fixture("blank_page");
    const other = fixture("list_spanning");
    setFetchOverrideForTests(
      server(
        {
          status: "success",
          document: { md_content: fx.markdown, json_content: other.doc },
        },
        { urls: [] },
      ),
    );
    const lines: string[] = [];
    const z = Zotero as any;
    const origDebug = z.debug;
    z.debug = (msg: unknown, ...rest: unknown[]) => {
      lines.push(String(msg));
      return origDebug.call(Zotero, msg, ...rest);
    };

    // Act
    let out: Awaited<ReturnType<typeof convertOne>>;
    try {
      out = await convertOne();
    } finally {
      z.debug = origDebug;
    }

    // Assert
    assert.strictEqual(out.result.status, "ok");
    assert.deepStrictEqual(markerPages(out.md!), []);
    assert.notInclude(out.md!, PAGE_BREAK_SENTINEL);
    assert.notMatch(out.md!, /\n\n\n/);
    assert.include(out.md!, "Five.");
    assert.isTrue(
      lines.some(
        (l) =>
          /page markers/i.test(l) &&
          /no page numbers/i.test(l) &&
          /3 page breaks/.test(l) &&
          /4/.test(l),
      ),
      "a warning that no page numbers were written, and why, is logged",
    );
  });

  it("When the JSON is missing, then the .md is still attached without page numbers or sentinels", async function () {
    // Arrange
    set("addFrontmatter", false);
    const fx = fixture("blank_page");
    setFetchOverrideForTests(
      server(
        { status: "success", document: { md_content: fx.markdown } },
        { urls: [] },
      ),
    );

    // Act
    const { result, md } = await convertOne();

    // Assert
    assert.strictEqual(result.status, "ok");
    assert.deepStrictEqual(markerPages(md!), []);
    assert.notInclude(md!, PAGE_BREAK_SENTINEL);
    assert.notMatch(md!, /\n\n\n/);
    assert.strictEqual(
      md,
      numberPageBreaks(fx.markdown, undefined, FORMAT).markdown,
    );
  });

  it("When page markers are off, then nothing extra is requested and the markdown is unchanged", async function () {
    // Arrange
    set("pageMarkers", false);
    set("addFrontmatter", false);
    const plain = "# Title\n\nOne.\n\nTwo.\n";
    const seen: { form?: FormData; urls: string[] } = { urls: [] };
    setFetchOverrideForTests(
      server({ status: "success", document: { md_content: plain } }, seen),
    );

    // Act
    const { result, md } = await convertOne();

    // Assert
    assert.strictEqual(result.status, "ok");
    assert.deepStrictEqual(seen.form!.getAll("to_formats"), ["md"]);
    assert.isNull(seen.form!.get("md_page_break_placeholder"));
    assert.strictEqual(md, plain);
  });

  it("When Advanced JSON sets its own placeholder, then the markdown is left as the server sent it", async function () {
    // Arrange
    set("addFrontmatter", false);
    set("advancedJson", '{"md_page_break_placeholder": "---PB---"}');
    const raw = "One.\n\n---PB---\n\nTwo.\n";
    setFetchOverrideForTests(
      server(
        { status: "success", document: { md_content: raw } },
        {
          urls: [],
        },
      ),
    );

    // Act
    const { result, md } = await convertOne();

    // Assert
    assert.strictEqual(result.status, "ok");
    assert.strictEqual(md, raw);
  });

  it("When an export folder is set, then its copy has the same page markers", async function () {
    // Arrange
    exportDir = PathUtils.join(
      PathUtils.tempDir,
      `zd-pages-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    set("exportFolderPath", exportDir);
    const fx = fixture("blank_page");
    setFetchOverrideForTests(
      server(
        {
          status: "success",
          document: { md_content: fx.markdown, json_content: fx.doc },
        },
        { urls: [] },
      ),
    );

    // Act
    const { parent, result, md } = await convertOne();

    // Assert
    assert.strictEqual(result.status, "ok");
    const exported = await IOUtils.readUTF8(
      PathUtils.join(exportDir, `${parent.key}.md`),
    );
    assert.strictEqual(exported, md);
    assert.deepStrictEqual(markerPages(exported), [1, 2, 3, 4, 5]);
  });
});
