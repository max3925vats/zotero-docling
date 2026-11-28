import { assert } from "chai";
import { buildConvertForm, pageMarkersActive } from "../src/modules/convert";
import { PAGE_BREAK_SENTINEL } from "../src/utils/pageMarkers";
import { config } from "../package.json";

const PREFIX = config.prefsPrefix;

// Snapshot/restore the prefs we touch so tests don't leak into each other or
// into a live user's profile if someone runs them against a real install.
const TOUCHED_KEYS = [
  "pipeline",
  "doOcr",
  "forceOcr",
  "tableMode",
  "excludeImages",
  "doFormulaEnrichment",
  "doCodeEnrichment",
  "doChartExtraction",
  "doPictureClassification",
  "vlmPreset",
  "doPictureDescription",
  "pictureDescriptionPreset",
  "ocrLang",
  "advancedJson",
  "pageMarkers",
  "pageMarkerFormat",
];

function setPref(key: string, value: unknown): void {
  Zotero.Prefs.set(`${PREFIX}.${key}`, value as never, true);
}

function clearPref(key: string): void {
  Zotero.Prefs.clear(`${PREFIX}.${key}`, true);
}

function defaultPrefs(): void {
  setPref("pipeline", "standard");
  setPref("doOcr", true);
  setPref("forceOcr", false);
  setPref("tableMode", "accurate");
  setPref("excludeImages", false);
  setPref("doFormulaEnrichment", false);
  setPref("doCodeEnrichment", false);
  setPref("doChartExtraction", false);
  setPref("doPictureClassification", false);
  setPref("vlmPreset", "default");
  setPref("doPictureDescription", false);
  setPref("pictureDescriptionPreset", "default");
  setPref("ocrLang", "");
  setPref("advancedJson", "");
  setPref("pageMarkers", false);
}

function getApi(): { FormData: typeof FormData; Blob: typeof Blob } {
  const g = globalThis as any;
  const win = (Zotero as any).getMainWindow?.();
  return {
    FormData: g.FormData ?? win?.FormData,
    Blob: g.Blob ?? win?.Blob,
  };
}

describe("buildConvertForm", function () {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // %PDF

  beforeEach(function () {
    defaultPrefs();
  });

  afterEach(function () {
    for (const key of TOUCHED_KEYS) {
      try {
        clearPref(key);
      } catch {
        /* ignore */
      }
    }
  });

  it("produces the expected base set of fields with defaults", function () {
    const form = buildConvertForm(bytes, "paper.pdf", getApi());
    assert.strictEqual(form.get("to_formats"), "md");
    assert.strictEqual(form.get("abort_on_error"), "false");
    assert.strictEqual(form.get("pipeline"), "standard");
    assert.strictEqual(form.get("do_ocr"), "true");
    assert.strictEqual(form.get("force_ocr"), "false");
    assert.strictEqual(form.get("table_mode"), "accurate");
    assert.strictEqual(form.get("image_export_mode"), "embedded");
    assert.strictEqual(form.get("do_picture_description"), "false");
    // Picture-description preset is suppressed when doPictureDescription is off.
    assert.isNull(form.get("picture_description_preset"));
  });

  it("attaches the PDF as `files` with its filename", function () {
    const form = buildConvertForm(bytes, "paper.pdf", getApi());
    const file = form.get("files") as File | null;
    assert.ok(file, "files part must be present");
    assert.strictEqual(file?.name, "paper.pdf");
  });

  it("maps each enrichment checkbox to its form field", function () {
    setPref("doFormulaEnrichment", true);
    setPref("doCodeEnrichment", true);
    setPref("doChartExtraction", true);
    setPref("doPictureClassification", true);
    const form = buildConvertForm(bytes, "p.pdf", getApi());
    assert.strictEqual(form.get("do_formula_enrichment"), "true");
    assert.strictEqual(form.get("do_code_enrichment"), "true");
    assert.strictEqual(form.get("do_chart_extraction"), "true");
    assert.strictEqual(form.get("do_picture_classification"), "true");
  });

  it("excludeImages switches image_export_mode to placeholder", function () {
    setPref("excludeImages", true);
    const form = buildConvertForm(bytes, "p.pdf", getApi());
    assert.strictEqual(form.get("image_export_mode"), "placeholder");
  });

  it("advancedJson image_export_mode beats the excludeImages checkbox", function () {
    setPref("excludeImages", true);
    setPref("advancedJson", '{"image_export_mode": "referenced"}');
    const form = buildConvertForm(bytes, "p.pdf", getApi());
    assert.deepStrictEqual(form.getAll("image_export_mode"), ["referenced"]);
  });

  it("emits ocr_lang as repeated fields, not comma-joined", function () {
    setPref("ocrLang", "en, fr,  de");
    const form = buildConvertForm(bytes, "p.pdf", getApi());
    const langs = form.getAll("ocr_lang");
    assert.deepStrictEqual(langs, ["en", "fr", "de"]);
  });

  it("advancedJson overrides earlier fields and wins", function () {
    setPref("advancedJson", '{"pipeline": "vlm", "do_ocr": false}');
    const form = buildConvertForm(bytes, "p.pdf", getApi());
    assert.strictEqual(form.get("pipeline"), "vlm");
    assert.strictEqual(form.get("do_ocr"), "false");
  });

  it("advancedJson nested-object value is JSON-stringified, not flattened", function () {
    setPref("advancedJson", '{"picture_description_api": {"url": "u"}}');
    const form = buildConvertForm(bytes, "p.pdf", getApi());
    const v = form.get("picture_description_api");
    assert.strictEqual(typeof v, "string");
    assert.strictEqual(v, '{"url":"u"}');
  });

  it("advancedJson array value emits multiple form entries", function () {
    setPref("advancedJson", '{"my_list": ["a", "b", "c"]}');
    const form = buildConvertForm(bytes, "p.pdf", getApi());
    assert.deepStrictEqual(form.getAll("my_list"), ["a", "b", "c"]);
  });

  it("throws a typed error on invalid advancedJson", function () {
    setPref("advancedJson", "{not valid");
    assert.throws(
      () => buildConvertForm(bytes, "p.pdf", getApi()),
      /advancedJson preference is not valid JSON/,
    );
  });

  it("throws when advancedJson is a non-object JSON value", function () {
    setPref("advancedJson", "[1, 2, 3]");
    assert.throws(
      () => buildConvertForm(bytes, "p.pdf", getApi()),
      /advancedJson must be a JSON object/,
    );
  });

  describe("remote picture API field", function () {
    const remote = {
      name: "picture_description_api" as const,
      value: '{"url":"http://x/v1/chat/completions"}',
    };

    it("leaves the form unchanged when no remote field is passed", function () {
      const f = buildConvertForm(bytes, "a.pdf", getApi());
      assert.isNull(f.get("picture_description_api"));
      assert.isNull(f.get("picture_description_custom_config"));
    });

    it("adds the field, forces description on and drops the preset", function () {
      setPref("doPictureDescription", false);
      setPref("pictureDescriptionPreset", "smolvlm");
      const f = buildConvertForm(bytes, "a.pdf", getApi(), remote);
      assert.strictEqual(f.get("picture_description_api"), remote.value);
      assert.strictEqual(f.get("do_picture_description"), "true");
      assert.isNull(f.get("picture_description_preset"));
    });

    it("keeps it when Advanced JSON sets a remote field to null (null means not set)", function () {
      setPref(
        "advancedJson",
        JSON.stringify({ picture_description_custom_config: null }),
      );
      const f = buildConvertForm(bytes, "a.pdf", getApi(), remote);
      assert.strictEqual(f.get("picture_description_api"), remote.value);
      assert.isNull(f.get("picture_description_custom_config"));
    });

    it("lets Advanced JSON replace it, and never sends both fields", function () {
      setPref(
        "advancedJson",
        JSON.stringify({ picture_description_custom_config: { a: 1 } }),
      );
      const f = buildConvertForm(bytes, "a.pdf", getApi(), remote);
      assert.isNull(f.get("picture_description_api"));
      assert.strictEqual(f.get("picture_description_custom_config"), '{"a":1}');
    });
  });

  describe("page markers (#76)", function () {
    function entries(form: FormData): string[] {
      const out: string[] = [];
      form.forEach((v, k) => {
        if (k !== "files") out.push(`${k}=${String(v)}`);
      });
      return out;
    }

    it("When page markers are off, then the form is exactly today's form", function () {
      // Arrange: the same prefs, once with the pref unset and once off.
      clearPref("pageMarkers");
      const unset = entries(buildConvertForm(bytes, "p.pdf", getApi()));
      setPref("pageMarkers", false);
      setPref("pageMarkerFormat", "[p{page}]");
      // Act
      const off = buildConvertForm(bytes, "p.pdf", getApi());
      // Assert
      assert.deepStrictEqual(entries(off), unset);
      assert.deepStrictEqual(off.getAll("to_formats"), ["md"]);
      assert.isNull(off.get("md_page_break_placeholder"));
      assert.isFalse(pageMarkersActive());
    });

    it("When page markers are on, then it asks for md and json and sends the private sentinel", function () {
      // Arrange
      setPref("pageMarkers", true);
      setPref("pageMarkerFormat", "[p{page}]");
      // Act
      const form = buildConvertForm(bytes, "p.pdf", getApi());
      // Assert
      assert.deepStrictEqual(form.getAll("to_formats"), ["md", "json"]);
      assert.deepStrictEqual(form.getAll("md_page_break_placeholder"), [
        PAGE_BREAK_SENTINEL,
      ]);
      // The user's format is applied by the plugin, never sent.
      assert.notInclude(entries(form).join("\n"), "[p{page}]");
      assert.isTrue(pageMarkersActive());
    });

    it("When Advanced JSON sets md_page_break_placeholder, then only its value is sent and numbering is off", function () {
      // Arrange
      setPref("pageMarkers", true);
      setPref("advancedJson", '{"md_page_break_placeholder": "---PB---"}');
      // Act
      const form = buildConvertForm(bytes, "p.pdf", getApi());
      // Assert
      assert.deepStrictEqual(form.getAll("md_page_break_placeholder"), [
        "---PB---",
      ]);
      assert.deepStrictEqual(form.getAll("to_formats"), ["md"]);
      assert.isFalse(pageMarkersActive());
    });

    it("When Advanced JSON sets to_formats, then only its formats are sent and numbering is off", function () {
      // Arrange
      setPref("pageMarkers", true);
      setPref("advancedJson", '{"to_formats": ["md", "text"]}');
      // Act
      const form = buildConvertForm(bytes, "p.pdf", getApi());
      // Assert
      assert.deepStrictEqual(form.getAll("to_formats"), ["md", "text"]);
      assert.isNull(form.get("md_page_break_placeholder"));
      assert.isFalse(pageMarkersActive());
    });

    for (const key of ["to_formats", "md_page_break_placeholder"]) {
      it(`When Advanced JSON sets ${key} to null, then it counts as not set and page markers still apply`, function () {
        // Arrange — buildConvertForm skips null values, so null must not
        // switch numbering off either.
        setPref("pageMarkers", true);
        setPref("advancedJson", JSON.stringify({ [key]: null }));
        // Act
        const form = buildConvertForm(bytes, "p.pdf", getApi());
        // Assert
        assert.isTrue(pageMarkersActive());
        assert.deepStrictEqual(form.getAll("to_formats"), ["md", "json"]);
        assert.strictEqual(
          form.get("md_page_break_placeholder"),
          PAGE_BREAK_SENTINEL,
        );
      });
    }

    it("When Advanced JSON sets other fields, then page markers still apply", function () {
      // Arrange
      setPref("pageMarkers", true);
      setPref("advancedJson", '{"do_ocr": false}');
      // Act
      const form = buildConvertForm(bytes, "p.pdf", getApi());
      // Assert
      assert.deepStrictEqual(form.getAll("to_formats"), ["md", "json"]);
      assert.strictEqual(
        form.get("md_page_break_placeholder"),
        PAGE_BREAK_SENTINEL,
      );
      assert.isTrue(pageMarkersActive());
    });
  });
});
