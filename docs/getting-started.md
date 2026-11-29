# Getting started

## Requirements

- **Zotero 8.0 – 10.0.x.** For Zotero 7, use the
  [0.4.0 release](https://github.com/max3925vats/zotero-docling/releases/tag/v0.4.0);
  Zotero keeps offering 0.4.0 to Zotero 7 users.
- **docling-serve**, running on this computer or reachable over HTTP(S). See
  [Setting up docling-serve](docling-serve.md).
- For the VLM pipeline or local picture descriptions: enough RAM and disk for
  the model weights (the default Granite-Docling model is about 500 MB; larger
  presets need several GB).

## 1. Start docling-serve

The quickest path uses [uv](https://docs.astral.sh/uv/getting-started/installation/):

```bash
uv tool install "docling-serve[ui]"   # one-time install
docling-serve run                     # leave this terminal open
```

pipx and Docker work too; see [Setting up docling-serve](docling-serve.md).
The plugin expects the server at `http://localhost:5001` unless you change it.

## 2. Install the plugin

1. Download the latest `.xpi` from the
   [Releases page](https://github.com/max3925vats/zotero-docling/releases/latest).
   If your browser tries to install the file itself (Firefox does), right-click
   the link and choose **Save Link As…**.
2. In Zotero, open **Tools → Plugins**, click the gear icon, choose
   **Install Plugin From File…** and pick the `.xpi`.

To update later, install the new `.xpi` over the old one. Zotero also checks
for updates itself.

!!! tip "Removing and reinstalling"

    If you remove the plugin and install it again in the same Plugins window
    without restarting Zotero, Zotero can lose the new install. Install over
    the old version instead, or restart Zotero between the two steps.

## 3. Connect Zotero to the server

1. Open Zotero's settings and choose **zotero-docling** in the sidebar.
2. Check **Server URL** (default `http://localhost:5001`).
3. Click **Test Connection**. The plugin calls `GET /health` on the server and
   shows the result under the URL. The last result is remembered and shown the
   next time you open the pane.

The URL may include a base path, for a server behind a reverse proxy, for
example `http://host:9292/upstream/docling-serve`. It must not contain a
username, password, query string or `#fragment`; put credentials under
**Auth** instead (see [Preferences](preferences.md#docling-serve-server)).

## 4. Convert a PDF

Right-click a PDF attachment, or the parent item above it, and choose
**Convert with Docling**. A progress window shows each PDF as it runs, and a
`.md` attachment appears under the parent when it finishes.

Zotero puts plugin entries at the bottom of the item menu, after a separator.
On short screens Zotero may group them into a submenu.

!!! note "The first conversion is slow"

    The first time docling-serve converts a PDF, it downloads its models from
    Hugging Face. Expect 2–10 minutes for the standard pipeline, and much longer
    for VLM presets. On the default sync endpoint this first run can fail with
    a timeout or HTTP 504; if it does, wait for the download to finish and
    convert again, or turn on the async endpoint. See
    [First conversion downloads models](docling-serve.md#first-conversion-downloads-models).

## Next steps

- [Converting and re-converting](converting.md): everything the menus do, and
  where the output goes.
- [Preferences reference](preferences.md): every setting, its default, and
  what it sends to docling-serve.
- [Troubleshooting](troubleshooting.md): what common error messages mean.
