/* global window, document, Zotero */
// Pane script for preferences.xhtml (registered via `scripts:` in
// PreferencePanes.register). Replaces the inline `onload=` handler, which
// Zotero 11's content security policy blocks.
//
// Zotero runs this script before the pane markup is inserted, then dispatches
// a non-bubbling `load` event on the pane's root element. A capture-phase
// listener on the document sees it on the way down. Not on the window: the
// DOM leaves the window out of a `load` event's path, so a window listener
// never fires.
(function () {
  function onLoad(event) {
    if (!event.target || event.target.id !== "zotero-docling-prefs-root") {
      return;
    }
    document.removeEventListener("load", onLoad, true);
    Zotero.__addonInstance__.hooks.onPrefsEvent("load", { window });
  }
  document.addEventListener("load", onLoad, true);
})();
