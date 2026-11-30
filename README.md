# zotero-docling

A Zotero plugin (Zotero 8 – 10) that converts PDF attachments to structured
Markdown using the [Docling](https://github.com/docling-project/docling)
document-understanding pipeline, and attaches the resulting `.md` file back to
the same parent item.

[![Release](https://img.shields.io/github/v/release/max3925vats/zotero-docling?style=flat-square)](https://github.com/max3925vats/zotero-docling/releases/latest)
[![License](https://img.shields.io/github/license/max3925vats/zotero-docling?style=flat-square)](LICENSE)
[![Downloads](https://img.shields.io/github/downloads/max3925vats/zotero-docling/total?style=flat-square)](https://github.com/max3925vats/zotero-docling/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/max3925vats/zotero-docling/ci.yml?style=flat-square&label=CI)](https://github.com/max3925vats/zotero-docling/actions)
[![Using Zotero Plugin Template](https://img.shields.io/badge/Using-Zotero%20Plugin%20Template-blue?style=flat-square&logo=github)](https://github.com/windingwind/zotero-plugin-template)
[![Powered by Docling](https://img.shields.io/badge/Powered%20by-Docling-052FAD?style=flat-square)](https://github.com/docling-project/docling)
[![Zotero Plugins grade](https://zoteroplugins.org/badge/zotero-docling.svg)](https://zoteroplugins.org/p/zotero-docling)

---

Markdown is plain text, so converted papers drop straight into note apps like
Obsidian, AI/RAG pipelines, citation extraction, summarisation, literature
reviews, or anything that prefers text over PDFs.

**📖 Documentation: <https://max3925vats.github.io/zotero-docling/>**

<table>
  <tr>
    <td valign="top"><img src="docs/images/context-menu.png" alt="Right-click a PDF attachment and choose Convert with Docling" width="270"></td>
    <td valign="top"><img src="docs/images/preferences.png" alt="The zotero-docling preferences pane" width="420"></td>
  </tr>
  <tr>
    <td align="center"><em>Convert from the right-click menu</em></td>
    <td align="center"><em>Preferences pane</em></td>
  </tr>
</table>

---

## Quick start

You need two things: a [docling-serve](https://github.com/docling-project/docling-serve)
server, which does the conversion, and this plugin, which connects Zotero to it.

1. **Start docling-serve** (with [uv](https://docs.astral.sh/uv/getting-started/installation/);
   pipx and Docker also work, see [Setting up docling-serve](https://max3925vats.github.io/zotero-docling/docling-serve/)):

   ```bash
   uv tool install "docling-serve[ui]"   # one-time install
   docling-serve run                     # leave this terminal open
   ```

2. **Install the plugin.** Download the latest `.xpi` from the
   [Releases page](https://github.com/max3925vats/zotero-docling/releases/latest)
   (right-click → **Save Link As…** if your browser tries to install it), then in
   Zotero choose **Tools → Plugins → ⚙ → Install Plugin From File…**.

3. **Connect and convert.** In Zotero's settings, open **zotero-docling** and
   click **Test Connection**. Then right-click a PDF → **Convert with Docling**.

> [!NOTE]
> The first conversion downloads docling's models and can take 2–10 minutes
> while appearing to hang. Later conversions take seconds. See
> [Getting started](https://max3925vats.github.io/zotero-docling/getting-started/).

## Requirements

- **Zotero 8.0 – 10.0.x.** For Zotero 7, use
  [0.4.0](https://github.com/max3925vats/zotero-docling/releases/tag/v0.4.0).
- **docling-serve**, local or reachable over HTTP(S).

## Features

- [Convert](https://max3925vats.github.io/zotero-docling/converting/#convert-with-docling) PDFs or whole parent items from the
  right-click menu; the `.md` is attached to the same item.
- [Re-convert (replace)](https://max3925vats.github.io/zotero-docling/converting/#re-convert-with-docling-replace); the old `.md`
  goes to the trash only after the new one is attached.
- [Auto-convert on import](https://max3925vats.github.io/zotero-docling/converting/#auto-convert-on-import),
  [status tags](https://max3925vats.github.io/zotero-docling/converting/#status-tags),
  [YAML frontmatter](https://max3925vats.github.io/zotero-docling/converting/#yaml-frontmatter) and an optional
  [export folder](https://max3925vats.github.io/zotero-docling/converting/#where-the-output-goes).
- [Exclude images](https://max3925vats.github.io/zotero-docling/converting/#exclude-images),
  [remove them from existing Markdown](https://max3925vats.github.io/zotero-docling/converting/#remove-images-from-markdown), or
  add [page-number markers](https://max3925vats.github.io/zotero-docling/converting/#page-numbers).
- [Describe figures](https://max3925vats.github.io/zotero-docling/remote-vision/) with a remote vision API (OpenAI, Anthropic,
  OpenRouter, Ollama, LM Studio, vLLM or any OpenAI-compatible endpoint).
- [Log in to docling-serve](https://max3925vats.github.io/zotero-docling/preferences/#docling-serve-server); credentials and API
  keys stay in Zotero's login manager.
- [Stop a running batch](https://max3925vats.github.io/zotero-docling/converting/#stopping-a-batch) from the Tools menu.
- [Export the Markdown](https://max3925vats.github.io/zotero-docling/converting/#export-markdown-to-zip) of a selection to one
  `.zip`.
- [Every docling-serve option](https://max3925vats.github.io/zotero-docling/preferences/) in the settings, plus
  [Advanced JSON](https://max3925vats.github.io/zotero-docling/preferences/#advanced-json) for the rest.

Details: [Converting and re-converting](https://max3925vats.github.io/zotero-docling/converting/) ·
[Preferences reference](https://max3925vats.github.io/zotero-docling/preferences/) ·
[Troubleshooting](https://max3925vats.github.io/zotero-docling/troubleshooting/) ·
[Changelog](https://max3925vats.github.io/zotero-docling/changelog/)

## Troubleshooting

See the [Troubleshooting page](https://max3925vats.github.io/zotero-docling/troubleshooting/) for what each error
message means. The most common one on Apple Silicon Macs:

- **`Cannot convert a MPS Tensor to float64`** in the docling-serve log is an
  upstream PyTorch/transformers bug. Restart the server with
  `PYTORCH_ENABLE_MPS_FALLBACK=1 docling-serve run`
  ([details](https://max3925vats.github.io/zotero-docling/troubleshooting/#apple-silicon-mps-tensor-to-float64)).

## Building from source

Requires [Node.js](https://nodejs.org/) 20 or later:

```bash
git clone https://github.com/max3925vats/zotero-docling.git
cd zotero-docling
npm install
npm run build       # outputs .scaffold/build/*.xpi
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow.

---

## Acknowledgments

- The **[Docling team](https://github.com/docling-project)** for shipping
  Docling itself and the production-ready `docling-serve` FastAPI wrapper that
  this plugin talks to. None of this would exist without them.
- **windingwind** for the excellent
  [zotero-plugin-template](https://github.com/windingwind/zotero-plugin-template)
  and the [zotero-plugin-toolkit](https://github.com/windingwind/zotero-plugin-toolkit)
  helpers. They make Zotero plugin development tractable.
- The **Zotero team** for an extensible, scriptable reference manager that
  invites this kind of integration.
- Built with help from **Anthropic's Claude** (Claude Code).

### Contributors

Thanks to everyone who has contributed code, bug reports, or review:

<a href="https://github.com/max3925vats/zotero-docling/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=max3925vats/zotero-docling" alt="Contributors" />
</a>

<sub>Avatars auto-rendered by [contrib.rocks](https://contrib.rocks); bots (e.g. dependabot) are filtered out by the upstream service.</sub>

---

## License

[GNU Affero General Public License v3.0 or later](LICENSE) (AGPL-3.0-or-later).

This is a strong copyleft license: derivative works that are distributed (or
provided as a network service) must release their source under the same terms.
For a Zotero plugin running locally on a user's machine, the practical impact
is minimal, but if you fork and redistribute, please respect the license.
