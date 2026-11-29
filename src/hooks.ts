import { initLocale, getString } from "./utils/locale";
import { registerMenus, unregisterMenus } from "./modules/menu";
import {
  migrateAuthSecretPref,
  migrateUrlCredentials,
} from "./modules/credentials";
import { registerNotifier, unregisterNotifier } from "./modules/notifier";
import { registerPrefsScripts } from "./modules/preferenceScript";
import { onZoteroBlur, onZoteroFocus, toast } from "./modules/ui";
import {
  attachFocusListeners,
  detachFocusListeners,
} from "./modules/windowListeners";
import { createZToolkit } from "./utils/ztoolkit";
import { notify } from "./utils/notification";
import { getPref, setPref } from "./utils/prefs";
import { loadSecrets } from "./utils/secrets";
import { abortBatch } from "./utils/batchLock";

async function onStartup(): Promise<void> {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  initLocale();
  // Secrets live in the login manager (0.6.0+). Load them, then run the
  // one-time migrations, before anything can send a request.
  // Each step is isolated so one failure doesn't skip the others. The pref
  // migration runs first: URL credentials (the ones in use) then win.
  await safelyAsync("secrets load", loadSecretsOrWarn);
  await safelyAsync("auth secret migration", async () => {
    await migrateAuthSecretPref();
  });
  await safelyAsync("server URL credential migration", migrateUrlCredentials);
  registerPrefsPane();
  // Once for all windows: Zotero's MenuManager renders them per window.
  safely("menu registration", registerMenus);
  registerNotifier();

  await Promise.all(
    Zotero.getMainWindows().map((win) => onMainWindowLoad(win)),
  );

  addon.data.initialized = true;
  maybeShowFirstRunNudge();
}

/**
 * Load secrets; if the login manager can't be read, tell the user once.
 * Conversions still run (without the saved credentials), so this stays
 * non-fatal — the rethrow only lets safelyAsync() log it.
 */
async function loadSecretsOrWarn(): Promise<void> {
  try {
    await loadSecrets();
  } catch (e) {
    notify(
      "zotero-docling",
      "zotero-docling couldn't read saved credentials from Zotero's login manager. Conversions will run without them; re-enter them in Settings → zotero-docling.",
    );
    throw e;
  }
}

/**
 * Surface a one-time toast pointing the user at the preferences pane.
 * Fires only on the first startup after install (gated on the
 * `firstRunCompleted` pref). The flag is also flipped by a successful
 * Test Connection in the prefs pane, so a user who finds prefs without
 * the toast still won't see it next time.
 *
 * Deferred via setTimeout so the toast doesn't compete with Zotero's
 * own startup UI noise.
 */
function maybeShowFirstRunNudge(): void {
  try {
    if ((getPref("firstRunCompleted") ?? false) as boolean) return;
  } catch {
    return;
  }
  setTimeout(() => {
    try {
      toast(
        "zotero-docling installed",
        "Open Tools → Settings → zotero-docling to verify your server connection.",
        true,
      );
      setPref("firstRunCompleted", true);
    } catch (e) {
      Zotero.debug(
        `[zotero-docling] first-run nudge failed (non-fatal): ${(e as Error).message}`,
      );
    }
  }, 2500);
}

/** Run one lifecycle step; a failure is logged and never stops the rest. */
function safely(label: string, step: () => void): void {
  try {
    step();
  } catch (e) {
    Zotero.debug(
      `[zotero-docling] ${label} failed (non-fatal): ${(e as Error).message}`,
    );
  }
}

/** Async twin of safely(). */
async function safelyAsync(
  label: string,
  step: () => Promise<void>,
): Promise<void> {
  try {
    await step();
  } catch (e) {
    Zotero.debug(
      `[zotero-docling] ${label} failed (non-fatal): ${(e as Error).message}`,
    );
  }
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  // Fresh ztoolkit per window — the toolkit owns DOM lifetime.
  addon.data.ztoolkit = createZToolkit();
  // (Template had insertFTLIfNeeded("...-mainWindow.ftl") here; we don't ship
  // a mainWindow.ftl, so omitting it avoids "Missing resource" log spam.)

  // MenuManager menu labels are resolved by the window's own Fluent
  // localization, so menus.ftl must be loaded into every main window. It's a
  // separate file (not addon.ftl) because a version switch without a restart
  // can serve the previous version's cached addon.ftl.
  safely("menu strings", () =>
    (win as any).MozXULElement.insertFTLIfNeeded(
      `${addon.data.config.addonRef}-menus.ftl`,
    ),
  );

  // Blur/focus listeners drive the managed-progress hide-on-blur behaviour
  // (the "stop showing the toast when user switches apps" UX). Re-show on
  // focus brings the latest state back. Stored so unload can remove them.
  safely("focus listeners", () =>
    attachFocusListeners(win, {
      onBlur: onZoteroBlur,
      onFocus: onZoteroFocus,
    }),
  );
}

/**
 * Tell Zotero where our preferences XHTML lives so it shows up as a pane in
 * Edit → Settings. Without this call the pane file is just an orphan asset.
 */
function registerPrefsPane(): void {
  Zotero.PreferencePanes.register({
    pluginID: addon.data.config.addonID,
    src: rootURI + "content/preferences.xhtml",
    // Calls onPrefsEvent("load") once the pane is inserted. Replaces an
    // inline onload= handler, which Zotero 11's CSP blocks.
    scripts: [rootURI + "content/scripts/prefsPane.js"],
    label: getString("pref-pane-label"),
    image: `chrome://${addon.data.config.addonRef}/content/icons/favicon.png`,
  });
}

async function onMainWindowUnload(win: Window): Promise<void> {
  safely("focus listener removal", () => detachFocusListeners(win));
  // No toolkit-wide unregisterAll() here: the toolkit is shared, so that
  // would also remove things belonging to other open windows.
  safely("dialog close", () => addon.data.dialog?.window?.close());
}

function onShutdown(): void {
  // First, so running batches stop picking up new items (menu/notifier
  // check `alive` between items).
  addon.data.alive = false;
  // Then cut short in-flight waits (async status polls, open requests), so
  // they don't run on for up to asyncMaxWaitMin and write to Zotero after
  // the plugin is gone. docling-serve keeps converting regardless.
  safely("batch abort", () => abortBatch("Plugin is shutting down"));
  // Every step runs even if an earlier one throws; previously one throw
  // skipped the rest, including unregistering the instance (audit M7).
  safely("notifier removal", unregisterNotifier);
  for (const win of Zotero.getMainWindows()) {
    safely("focus listener removal", () => detachFocusListeners(win));
  }
  safely("menu removal", unregisterMenus);
  safely("toolkit cleanup", () => ztoolkit.unregisterAll());
  safely("dialog close", () => addon.data.dialog?.window?.close());
  // @ts-expect-error - Plugin instance is not typed
  delete Zotero[addon.data.config.addonInstance];
}

async function onPrefsEvent(
  type: string,
  data: { [key: string]: any },
): Promise<void> {
  switch (type) {
    case "load":
      registerPrefsScripts(data.window);
      break;
    default:
      return;
  }
}

export default {
  // Re-register menus (used by tests to restore the live plugin's menus
  // after exercising shutdown).
  registerMenus,
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onPrefsEvent,
};
