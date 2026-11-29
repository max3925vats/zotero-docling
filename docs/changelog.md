# Changelog

The full notes for each version are on the
[Releases page](https://github.com/max3925vats/zotero-docling/releases).

## 0.6.0 (2026-11-29)

Requires Zotero 8.0 – 10.0.x. Zotero 7 users stay on 0.4.0.

- **Remote vision APIs for picture descriptions** (#17): OpenAI, Anthropic,
  OpenRouter, Ollama, LM Studio, vLLM or any OpenAI-compatible endpoint. Off by
  default. **Test Remote API** lists the provider's models for free; paid
  providers ask first. See [Remote vision APIs](remote-vision.md).
- **Secrets in Zotero's login manager** (#18/#27): the docling-serve
  credential and provider keys are no longer kept in plain-text prefs.
  Existing credentials move on first start.
- **Page-number markers** (#76), off by default. See
  [Page numbers](converting.md#page-numbers).
- **Parallel conversions work as described** (#79–#84, thanks to Brian Keegan):
  the help names `DOCLING_SERVE_ENG_LOC_NUM_WORKERS`, the sync endpoint is
  capped at 2 at once, async status checks use long-polling, **Tools → Docling:
  Stop after the PDFs in progress** ends a batch early, export-folder files are
  written atomically, and the summary shows elapsed time.
- Settings pane ready for Zotero 11's stricter security policy.
- Clearer errors when docling-serve 1.36 hides the details.

**Downgrading:** after 0.6.0 moves the docling-serve credential, 0.5.0 and
0.4.0 send requests without it (HTTP 401) until you re-enter it.

## 0.5.0 (2026-10-09)

Requires Zotero 8.0 – 10.0.

- Menus use Zotero's official menu API (`Zotero.MenuManager`). Entries appear at
  the bottom of the item menu and in the Tools menu.
- Menu actions apply to the items in the window where the menu was opened.
- Built on zotero-plugin-toolkit 6.0, for Firefox 140.
- Updating from 0.4.x without restarting Zotero no longer shows untranslated
  menu labels.

## 0.4.0 (2026-10-09)

The last release for **Zotero 7** (runs on 7.0 – 10.0).

- **Safer Re-convert:** the new Markdown is attached before the old one goes to
  the Zotero trash, and a PDF without a `.pdf` extension can no longer be
  mistaken for its own Markdown.
- **Adjustable timeouts** for every request to docling-serve. Async max wait
  keeps its 240-minute default, and 0 now means no limit.
- **No more blocked batches:** conversions, auto-convert and Remove Images share
  one lock.
- Fixes: zip export (#56), server URLs with a base path (#44), progress popup
  flicker on Linux/X11 (#45), notifications on Zotero 10, menus after reopening
  the main window, settings pane labels and presets, async polling through
  proxy errors, non-ASCII Basic auth, frontmatter YAML and authors, zip
  overwrite prompt, export-folder errors reported.
- Translatable dialogs and messages, with a Serbian (Latin) translation (#55).

## 0.3.3 (2026-06-19)

- Fixed malformed XML comments that blanked the preferences pane.

## 0.3.2 (2026-06-11)

- Maintenance release.

## 0.3.1 (2026-05-24)

- A workaround hint for the Apple Silicon MPS + float64 error (#37).

## 0.3.0 (2026-05-22)

- Optional authentication for docling-serve: Bearer, Basic or custom header
  (#27).
- Export Markdown to `.zip` (#33).
- Confirmation dialog for Re-convert (#26, #35).
- First-run hint and a remembered Test Connection result (#29).
- Async polling warns when the server stops answering, and an optional max
  wait (#25).
- Processing time in the completion message (#28).
- Preferences reorganized into collapsible sections with inline help (#31).

## 0.2.1 (2026-05-21)

- Consistent "zotero-docling" naming; README badges.

## 0.2.0 (2026-05-21)

- Re-convert (replace), YAML frontmatter, export folder, parallel conversions,
  OS notifications, Reset to defaults, and per-parent status tags.

## 0.1.0 (2026-05-19)

- First public release: PDF to Markdown conversion through docling-serve,
  sync and async endpoints, the full set of Docling options, auto-convert on
  import, and skip-if-exists.
