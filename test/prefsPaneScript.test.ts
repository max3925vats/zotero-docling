import { assert } from "chai";
import { config } from "../package.json";

// Zotero 11's content security policy blocks inline event handlers, so the
// pane must be wired up by a pane script (`scripts:` in register()) rather
// than `<vbox onload="…">`.

const PREFIX = config.prefsPrefix;

async function waitFor<T>(
  get: () => T | null | undefined | false,
  timeoutMs: number,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = get();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await Zotero.Promise.delay(100);
  }
}

describe("prefs pane script", function () {
  this.timeout(60000);

  it("ships preferences.xhtml without inline on* handlers", async function () {
    const url = `chrome://${config.addonRef}/content/preferences.xhtml`;
    const src: string = await Zotero.File.getContentsFromURLAsync(url);
    assert.notMatch(src, /\son[a-z]+\s*=/i);
  });

  describe("opening the pane", function () {
    let win: Window | null = null;

    afterEach(function () {
      win?.close();
      win = null;
      Zotero.Prefs.clear(`${PREFIX}.vlmPreset`, true);
      Zotero.Prefs.clear(`${PREFIX}.vlmPresetCustom`, true);
      Zotero.Prefs.clear(`${PREFIX}.pageMarkers`, true);
    });

    it("runs onPrefsEvent('load') so script-filled fields show prefs", async function () {
      // The preset detail line is filled only by preferenceScript.ts (no
      // native preference="" binding), so its text proves the hook ran.
      Zotero.Prefs.set(`${PREFIX}.vlmPreset`, "__custom__", true);
      Zotero.Prefs.set(`${PREFIX}.vlmPresetCustom`, "zd_pane_test", true);

      const pane = Zotero.PreferencePanes.pluginPanes.find(
        (p) => p.pluginID === config.addonID,
      );
      assert.isOk(pane?.id, "plugin pane is registered");
      win = await waitFor(
        () => Zotero.Utilities.Internal.openPreferences(pane!.id!),
        10000,
      );
      const detail = await waitFor(() => {
        const el = win!.document.getElementById(
          "zotero-docling-vlm-preset-detail",
        );
        return el?.textContent ? el : null;
      }, 45000);
      assert.include(detail.textContent, 'Custom preset "zd_pane_test"');
      // Page markers are off by default, so their format field is disabled.
      const format = win.document.getElementById(
        "zotero-docling-page-marker-format",
      ) as HTMLInputElement | null;
      assert.isOk(format, "page marker format field is in the pane");
      assert.isTrue(format!.disabled, "format field disabled while off");
    });
  });
});
