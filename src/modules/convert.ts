// Core conversion flow: read PDF → POST to docling-serve → attach .md back.
//
// All docling-serve options live in plugin prefs (see addon/prefs.js). They are
// flattened into individual multipart form fields here; there is NO `options`
// JSON blob — the server schema is flat.
//
// Verified against docling-serve 1.18.0 on 2026-05.

import { getPref, setPref } from "../utils/prefs";
import {
  hasMarkdownChild,
  convertiblePdfPath,
  mdNameForPdf,
  findMatchingMdChild,
  trashItem,
} from "../utils/zotero";
import {
  buildFrontmatter,
  stripExistingFrontmatter,
} from "../utils/frontmatter";
import { withDbLock } from "../utils/dbLock";
import {
  enrichRemotePicError,
  enrichServerError,
} from "../utils/serverErrorHints";
import { buildAuthHeader } from "./credentials";
import { fetchConvertResult, timeoutMs, type UploadPayload } from "./transport";
import { RequestTimeoutError, withRequestTimeout } from "../utils/timeout";
import {
  getSecret,
  providerKeyName,
  secretsReady,
  secretWritesSettled,
} from "../utils/secrets";
import {
  buildRemotePicField,
  readRemoteSettings,
  remotePicEnabled,
  resolveRemoteMode,
  validateRemoteSettings,
  type RemotePicField,
} from "./remotePictureApi";
import { type CancelToken } from "../utils/cancel";
import { batchAbortToken, isStopRequested } from "../utils/batchLock";
import { getString } from "../utils/locale";
import { numberPageBreaks, PAGE_BREAK_SENTINEL } from "../utils/pageMarkers";

const LOG = "[zotero-docling]";

/**
 * Diagnostic logger that emits to BOTH the Browser Toolbox console
 * (ztoolkit.log) AND Zotero's debug log (Zotero.debug). Lets the user see
 * diagnostic lines like "transport=async" without opening Help → Debug Output.
 */
function log(...args: unknown[]): void {
  try {
    ztoolkit.log(LOG, ...args);
  } catch {
    /* ztoolkit not yet available */
  }
  try {
    Zotero.debug(`${LOG} ${args.map((a) => String(a)).join(" ")}`);
  } catch {
    /* shutting down */
  }
}

/**
 * Make sure the secrets cache is loaded and holds the latest edits. A broken
 * login manager must not stop conversions: log it and carry on without the
 * stored secrets (the legacy authSecret pref still works as a fallback).
 */
async function settleSecrets(): Promise<void> {
  await secretsReady().catch((e: unknown) =>
    log(`couldn't read saved credentials: ${(e as Error).message}`),
  );
  await secretWritesSettled();
}

// Test seam: in-Zotero tests swap `fetch` for a scripted stand-in for
// docling-serve so conversion paths can be exercised without a server.
// Production code never sets this.
let fetchOverrideForTests: typeof fetch | null = null;
export function setFetchOverrideForTests(fn: typeof fetch | null): void {
  fetchOverrideForTests = fn;
}

/**
 * Z9's plugin sandbox exposes some Web APIs as bare globals (e.g. fetch) but
 * not others (e.g. FormData, Blob). Prefer bare globals when present, fall
 * back to a window context when not.
 */
export function getWebApis(): {
  FormData: typeof FormData;
  Blob: typeof Blob;
  fetch: typeof fetch;
  AbortController?: typeof AbortController;
} {
  const g = globalThis as any;
  const win =
    (Zotero as any).getMainWindow?.() ??
    (Zotero as any).getActiveZoteroPane?.()?.document?.defaultView;

  const FormDataCtor = g.FormData ?? win?.FormData;
  const BlobCtor = g.Blob ?? win?.Blob;
  const fetchFn =
    fetchOverrideForTests ??
    g.fetch ??
    (win?.fetch ? win.fetch.bind(win) : undefined);

  if (!FormDataCtor || !BlobCtor || !fetchFn) {
    throw new Error(
      `Web API unavailable — FormData=${!!FormDataCtor} Blob=${!!BlobCtor} fetch=${!!fetchFn}`,
    );
  }
  // Take AbortController from the same realm as fetch: a signal from one
  // realm isn't guaranteed to be honoured by a fetch from another.
  // (A test override runs in this realm too.) If the fetch's realm has no
  // AbortController we fall back to the other realm's; the timeout race still
  // rejects on time, but the underlying request may then not be cancelled.
  const fetchIsLocal = !!(fetchOverrideForTests || g.fetch);
  const AbortCtor = fetchIsLocal
    ? (g.AbortController ?? win?.AbortController)
    : (win?.AbortController ?? g.AbortController);
  return {
    FormData: FormDataCtor,
    Blob: BlobCtor,
    fetch: fetchFn,
    AbortController: AbortCtor,
  };
}

export type WebApis = ReturnType<typeof getWebApis>;

export type ConvertResult =
  | {
      status: "ok";
      attachmentID: number;
      processingTimeSec?: number;
      /** Set when the .md was attached but a secondary output failed. */
      warning?: string;
    }
  | { status: "skipped"; reason: string }
  | { status: "error"; message: string };

/**
 * Tracks PDF attachment IDs that have a conversion currently in flight,
 * across all orchestrators (menu + notifier). If a second convert call
 * lands for the same item while the first is still running we skip the
 * duplicate — otherwise docling-serve happily processes both and we end
 * up with two .md siblings.
 *
 * Why this exists alongside the batch lock (utils/batchLock.ts): the lock
 * prevents two batches starting simultaneously at the orchestrator level
 * (one click → one batch). This per-item set provides defence-in-depth
 * against future call paths that bypass the batch orchestrator and call
 * `convertAttachment` directly — e.g. a new auto-convert trigger, a unit
 * test, or a future cancel-and-retry feature. The two guards protect
 * different layers, so both stay.
 */
const inFlightItems = new Set<number>();

/** docling-serve response envelope (subset we read). */
export interface ConvertResponse {
  /** FastAPI request errors (e.g. 422): a message or a list of {msg};
   *  proxies and custom handlers sometimes send an object. */
  detail?: unknown;
  document?: {
    filename?: string;
    md_content?: string;
    /** DoclingDocument JSON; only requested for page markers (#76). */
    json_content?: unknown;
  };
  status?:
    | "pending"
    | "started"
    | "success"
    | "partial_success"
    | "failure"
    | "skipped";
  errors?: Array<{
    component_type?: string;
    module_name?: string;
    error_message?: string;
  }>;
  processing_time?: number;
}

/**
 * The preset name to send for a preset menu. "Custom…" ("__custom__") means
 * "use the typed name"; with nothing typed we send no preset at all (the
 * server's default) rather than the placeholder (audit M10). Any other value
 * — a known preset, or a custom name saved by an older version — is sent
 * as-is.
 */
function resolvePreset(
  menuKey: "vlmPreset" | "pictureDescriptionPreset",
  customKey: "vlmPresetCustom" | "pictureDescriptionPresetCustom",
): string {
  const value = ((getPref(menuKey) as string) ?? "default").trim();
  if (value !== "__custom__") return value;
  return ((getPref(customKey) as string) ?? "").trim();
}

/**
 * Build the multipart body for POST /v1/convert/file by reading all relevant
 * prefs and turning them into flat form fields. The `advancedJson` pref is
 * merged last, so it overrides anything else.
 *
 * Exported only so the unit tests in test/ can exercise the pref-to-form
 * mapping without going through the network path.
 */
export function buildConvertForm(
  pdfBytes: Uint8Array,
  filename: string,
  api: { FormData: typeof FormData; Blob: typeof Blob },
  remote?: RemotePicField,
  pageMarkers: boolean = pageMarkersActive(),
): FormData {
  const form = new api.FormData();
  form.append(
    "files",
    new api.Blob([pdfBytes], { type: "application/pdf" }),
    filename,
  );

  // Always request markdown — that's the whole point of the plugin.
  form.append("to_formats", "md");
  // Page markers (#76): docling's JSON gives each break's page; the private
  // sentinel marks where the breaks are in the markdown. Never the user's
  // format string — the plugin writes that itself.
  if (pageMarkers) {
    form.append("to_formats", "json");
    form.append("md_page_break_placeholder", PAGE_BREAK_SENTINEL);
  }
  form.append("abort_on_error", "false");

  // --- Tier 1: essentials ---
  form.append("pipeline", String(getPref("pipeline") ?? "standard"));
  form.append("do_ocr", String(getPref("doOcr") ?? true));
  form.append("force_ocr", String(getPref("forceOcr") ?? false));
  form.append("table_mode", String(getPref("tableMode") ?? "accurate"));

  // Markdown image handling. "embedded" (the server default) inlines every
  // figure as a base64 data URI, which can bloat a paper's .md by tens of
  // megabytes. excludeImages swaps in "placeholder" — each image becomes a
  // tiny <!-- image --> comment, leaving text and tables only.
  form.append(
    "image_export_mode",
    ((getPref("excludeImages") ?? false) as boolean)
      ? "placeholder"
      : "embedded",
  );

  // --- Tier 2: enrichments ---
  form.append(
    "do_formula_enrichment",
    String(getPref("doFormulaEnrichment") ?? false),
  );
  form.append(
    "do_code_enrichment",
    String(getPref("doCodeEnrichment") ?? false),
  );
  form.append(
    "do_chart_extraction",
    String(getPref("doChartExtraction") ?? false),
  );
  form.append(
    "do_picture_classification",
    String(getPref("doPictureClassification") ?? false),
  );

  // --- Tier 3: VLM (only meaningful when pipeline=vlm or doPictureDescription) ---
  const vlmPreset = resolvePreset("vlmPreset", "vlmPresetCustom");
  if (vlmPreset) form.append("vlm_pipeline_preset", vlmPreset);

  // A remote vision API (#17) replaces the local preset: docling-serve calls
  // the provider itself, so description must be on and no preset is sent.
  const doPicDesc =
    !!remote || ((getPref("doPictureDescription") ?? false) as boolean);
  form.append("do_picture_description", String(doPicDesc));
  if (remote) {
    form.append(remote.name, remote.value);
  } else if (doPicDesc) {
    const picPreset = resolvePreset(
      "pictureDescriptionPreset",
      "pictureDescriptionPresetCustom",
    );
    if (picPreset) form.append("picture_description_preset", picPreset);
  }

  // ocr_lang is a repeated field — server reads it as a list
  const ocrLangRaw = (getPref("ocrLang") ?? "") as string;
  for (const lang of ocrLangRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    form.append("ocr_lang", lang);
  }

  // --- Tier 4: advanced JSON merge ---
  const advRaw = (getPref("advancedJson") ?? "") as string;
  if (advRaw.trim().length > 0) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(advRaw);
    } catch (e) {
      throw new Error(
        `advancedJson preference is not valid JSON: ${(e as Error).message}`,
        { cause: e },
      );
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      throw new Error("advancedJson must be a JSON object");
    }
    // The two remote fields are mutually exclusive on the server; if Advanced
    // JSON sets either, drop whatever the UI built for both.
    if (
      jsonSets(parsed, "picture_description_api") ||
      jsonSets(parsed, "picture_description_custom_config")
    ) {
      form.delete("picture_description_api");
      form.delete("picture_description_custom_config");
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (value === null || value === undefined) continue;
      // Remove any earlier value we set for this key so advanced wins.
      form.delete(key);
      if (Array.isArray(value)) {
        for (const v of value) form.append(key, String(v));
      } else if (typeof value === "object") {
        form.append(key, JSON.stringify(value));
      } else {
        form.append(key, String(value));
      }
    }
  }

  return form;
}

/**
 * True when the Advanced JSON object sets `key`. null counts as "not set",
 * as buildConvertForm skips null values.
 */
function jsonSets(parsed: Record<string, unknown>, key: string): boolean {
  return (
    Object.prototype.hasOwnProperty.call(parsed, key) &&
    parsed[key] !== null &&
    parsed[key] !== undefined
  );
}

/**
 * True when Advanced JSON sets any of `keys` (to a value other than null).
 * An unparsable value counts as "not set": buildConvertForm reports that
 * error.
 */
function advancedJsonSets(...keys: string[]): boolean {
  const raw = String(getPref("advancedJson") ?? "").trim();
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return false;
    return keys.some((k) => jsonSets(parsed, k));
  } catch {
    // Invalid JSON is reported by buildConvertForm; don't report it twice.
    return false;
  }
}

/** True when Advanced JSON sets either remote picture-description field. */
function advancedJsonSetsRemotePic(): boolean {
  return advancedJsonSets(
    "picture_description_api",
    "picture_description_custom_config",
  );
}

/**
 * Whether this conversion numbers page breaks (#76): the pref is on and
 * Advanced JSON doesn't set the placeholder or the output formats itself
 * (Advanced JSON wins, and then we leave the markdown alone).
 */
export function pageMarkersActive(): boolean {
  if (!((getPref("pageMarkers") ?? false) as boolean)) return false;
  return !advancedJsonSets("md_page_break_placeholder", "to_formats");
}

/** Status tags applied to the PARENT item after a batch of conversions. */
const TAG_DONE = "docling/done";
const TAG_INCOMPLETE = "docling/incomplete";
const TAG_ERROR = "docling/error";
const ALL_STATUS_TAGS = [TAG_DONE, TAG_INCOMPLETE, TAG_ERROR];
/** Parents saved per status-tag transaction. */
const STATUS_TAG_CHUNK = 50;

/**
 * Aggregate a batch of (item, result) pairs by parent item and apply exactly
 * one status tag per parent — replacing any previous docling/* tag. Skipped
 * results don't change the existing tag (a re-run that's all-skipped leaves
 * a previous docling/done untouched).
 *
 * Tag scheme:
 *   - all OK (no errors)        → docling/done
 *   - some OK + some errors     → docling/incomplete
 *   - all errors (no OK)        → docling/error
 *   - all skipped               → no change
 *
 * Parents are saved in one transaction per STATUS_TAG_CHUNK rather than one
 * each, so a large batch doesn't end with hundreds of transactions in a row.
 * Parents that already carry exactly the right tag aren't saved at all. If a
 * chunk's transaction fails, its parents are retried one at a time so one
 * bad item can't cost the rest their tags.
 */
export async function applyStatusTagsToParents(
  results: Array<{ item: Zotero.Item; result: ConvertResult }>,
): Promise<void> {
  type Stats = { ok: number; error: number; skipped: number };
  const perParent = new Map<number, Stats>();

  for (const { item, result } of results) {
    const parentID = item.parentItemID;
    if (!parentID) continue;
    const s = perParent.get(parentID as number) ?? {
      ok: 0,
      error: 0,
      skipped: 0,
    };
    if (result.status === "ok") s.ok++;
    else if (result.status === "error") s.error++;
    else s.skipped++;
    perParent.set(parentID as number, s);
  }

  const updates: Array<{ parent: Zotero.Item; tag: string }> = [];
  for (const [parentID, s] of perParent) {
    if (s.ok === 0 && s.error === 0) continue; // all-skipped — leave existing tag
    const tag =
      s.error === 0 ? TAG_DONE : s.ok === 0 ? TAG_ERROR : TAG_INCOMPLETE;
    const parent = Zotero.Items.get(parentID);
    if (!parent) continue;
    const current = ALL_STATUS_TAGS.filter((t) => parent.hasTag(t));
    if (current.length === 1 && current[0] === tag) continue; // already right
    updates.push({ parent, tag });
  }

  const retag = ({ parent, tag }: { parent: Zotero.Item; tag: string }) => {
    for (const t of ALL_STATUS_TAGS) parent.removeTag(t);
    parent.addTag(tag, 0);
  };

  for (let i = 0; i < updates.length; i += STATUS_TAG_CHUNK) {
    const chunk = updates.slice(i, i + STATUS_TAG_CHUNK);
    try {
      await withDbLock(() =>
        Zotero.DB.executeTransaction(async () => {
          for (const u of chunk) {
            retag(u);
            await u.parent.save();
          }
        }),
      );
    } catch (e) {
      Zotero.debug(
        `${LOG} applyStatusTags chunk failed, retrying one by one: ${(e as Error).message}`,
      );
      for (const u of chunk) {
        try {
          await withDbLock(async () => {
            retag(u);
            await u.parent.saveTx();
          });
        } catch (err) {
          Zotero.debug(
            `${LOG} applyStatusTags parent=${u.parent.id} failed (non-fatal): ${(err as Error).message}`,
          );
        }
      }
    }
  }
}

/** Concise "errors[]" rendering for surfacing in toasts and logs. */
export function formatServerErrors(data: ConvertResponse): string {
  const parts = (data.errors ?? [])
    .map((e) => e?.error_message ?? JSON.stringify(e))
    .filter(Boolean);
  // Request-level errors (bad option, missing field) come back as FastAPI's
  // `detail` rather than `errors`.
  if (parts.length === 0 && data.detail) {
    const d = data.detail;
    if (typeof d === "string") parts.push(d);
    else if (Array.isArray(d)) {
      parts.push(
        ...d.map((x) =>
          typeof x?.msg === "string" ? x.msg : JSON.stringify(x),
        ),
      );
    } else parts.push(JSON.stringify(d));
  }
  return parts.join(" | ") || `status="${data.status ?? "unknown"}"`;
}

/**
 * Convert a single PDF attachment item.
 * Caller is responsible for any UI feedback AND for applying status tags
 * (call `applyStatusTagsToParents` after a batch) — this function only
 * returns the per-attachment result.
 *
 * `cancel` (the batch's abort token) stops the client-side wait and skips
 * every write to Zotero; the result is then "skipped" with its reason.
 */
export async function convertAttachment(
  item: Zotero.Item,
  options?: { force?: boolean; cancel?: CancelToken },
): Promise<ConvertResult> {
  // Dedupe: if a conversion for this exact attachment is already running
  // somewhere, skip the duplicate rather than queueing a second one.
  if (inFlightItems.has(item.id)) {
    return { status: "skipped", reason: "Already converting" };
  }
  inFlightItems.add(item.id);
  try {
    return await convertAttachmentInner(item, options);
  } finally {
    inFlightItems.delete(item.id);
  }
}

/**
 * Convert one PDF of `owner`'s running batch, or skip it if that batch was
 * told to stop before this PDF started. Shared by the menu and auto-convert
 * batches.
 */
export async function convertOrSkip(
  item: Zotero.Item,
  owner: "menu" | "auto-convert",
  force = false,
): Promise<ConvertResult> {
  // Stop sending new PDFs once shutdown has begun (audit M7).
  if (!addon.data.alive) {
    return { status: "skipped", reason: "Plugin is shutting down" };
  }
  if (isStopRequested(owner)) {
    return { status: "skipped", reason: getString("batch-stopped-reason") };
  }
  return convertAttachment(item, { force, cancel: batchAbortToken() });
}

async function convertAttachmentInner(
  item: Zotero.Item,
  options?: { force?: boolean; cancel?: CancelToken },
): Promise<ConvertResult> {
  // The auth secret lives in the login manager; make sure it is loaded.
  await settleSecrets();
  const force = options?.force ?? false;
  const cancel = options?.cancel;
  if (cancel?.cancelled) {
    return { status: "skipped", reason: cancel.reason ?? "Cancelled" };
  }

  // --- 1–2. Guard checks + local file (needed early for the filename-aware
  // skip), with one existence check ---
  const pdfPath = await convertiblePdfPath(item);
  if (!pdfPath) {
    return {
      status: "skipped",
      reason: "Not a locally-stored PDF attachment with a parent item",
    };
  }
  const parentItemID = item.parentItemID as number;
  const filename = PathUtils.filename(pdfPath);

  // --- 3. Skip-if-exists ---
  // Match on filename so siblings under the same parent don't shadow each
  // other: paper.pdf only skips if paper.md already exists.
  // The `force` option bypasses this check entirely — used by the
  // "Re-convert (replace)" menu so users can intentionally regenerate.
  const skipIfExists = (getPref("skipIfExists") ?? true) as boolean;
  if (
    !force &&
    skipIfExists &&
    (await hasMarkdownChild(parentItemID, filename))
  ) {
    return { status: "skipped", reason: "Markdown attachment already exists" };
  }

  // Re-convert: remember the current .md now, but leave it in place until the
  // replacement is attached — a failed conversion must not cost the user
  // their existing markdown (audit H3).
  const previousMd = force ? findMatchingMdChild(parentItemID, filename) : null;

  // --- 4. Resolve the server ---
  const normalizedUrl = normalizeServerUrl(
    (getPref("serverUrl") as string) ?? "",
  );
  if (!normalizedUrl.ok) {
    return { status: "error", message: normalizedUrl.message };
  }
  const serverUrl = normalizedUrl.url;

  let api: WebApis;
  try {
    api = getWebApis();
  } catch (e) {
    return { status: "error", message: (e as Error).message };
  }

  let remote: RemotePicField | undefined;
  const settings = remotePicEnabled() ? readRemoteSettings() : null;
  if (settings) {
    // Each provider has its own key slot, so switching provider never sends
    // the previous provider's key.
    const key = getSecret(providerKeyName(settings.provider));
    // Advanced JSON that supplies the field itself overrides what we'd build,
    // so incomplete UI settings mustn't block the conversion.
    const invalid = advancedJsonSetsRemotePic()
      ? null
      : validateRemoteSettings(settings, key);
    if (invalid) return { status: "error", message: invalid };
    const mode = await resolveRemoteMode(serverUrl, api);
    log(`remote picture API mode=${mode} provider=${settings.provider}`);
    remote = buildRemotePicField(mode, settings, key);
  }

  // --- 5. Read bytes + build form ---
  // Decide page markers once, so the request and the post-processing agree
  // even if the prefs change while the conversion runs.
  const pageMarkers = pageMarkersActive();
  const markerFormat = pageMarkers ? pageMarkerFormat() : "";
  const read = await readPdfForm(pdfPath, filename, api, remote, pageMarkers);
  if ("error" in read) return { status: "error", message: read.error };
  const payload: UploadPayload = { form: read.form };

  // --- 6. Talk to docling-serve via sync or async transport ---
  log(`send ${serverUrl} file=${filename}`);
  const outcome = await fetchConvertResult(serverUrl, payload, api, cancel);
  payload.form = null;
  // Hint context: only add remote-API causes when the feature actually ran.
  const hintCtx = {
    enabled: !!remote,
    providerUrl: remote && settings ? settings.url : "",
  };
  if (!outcome.ok) {
    return outcome.cancelled
      ? { status: "skipped", reason: outcome.message }
      : {
          status: "error",
          message: enrichRemotePicError(outcome.message, hintCtx),
        };
  }
  // Aborted after the result arrived: write nothing to Zotero.
  if (cancel?.cancelled) {
    return { status: "skipped", reason: cancel.reason ?? "Cancelled" };
  }
  const data = outcome.data;

  const okStatus =
    data.status === "success" || data.status === "partial_success";
  if (!okStatus) {
    const raw = `Conversion ${data.status ?? "unknown"}: ${formatServerErrors(data)}`;
    return {
      status: "error",
      message: enrichRemotePicError(enrichServerError(raw), hintCtx),
    };
  }
  const rawMarkdown = data.document?.md_content;
  if (typeof rawMarkdown !== "string" || rawMarkdown.length === 0) {
    return { status: "error", message: "Server returned empty md_content" };
  }

  // --- 7. Optionally prepend YAML frontmatter built from parent's metadata ---
  // If the server returned markdown that already begins with a YAML block
  // (rare on docling-serve 1.18.0 but possible if a future server-side
  // post-processor adds one), strip it before prepending our own so we don't
  // end up with two `---` blocks.
  const addFrontmatter = (getPref("addFrontmatter") ?? true) as boolean;
  // Items.get returns `false` (not null) for a missing ID, so `??` would not
  // catch it — normalise to null for the helpers below.
  const parentItem = Zotero.Items.get(parentItemID) || null;
  const fm = addFrontmatter ? buildFrontmatter(parentItem) : "";
  let body = fm ? stripExistingFrontmatter(rawMarkdown) : rawMarkdown;
  // Page markers (#76) go into the body, so frontmatter stays first.
  if (pageMarkers) {
    body = applyPageMarkers(
      body,
      data.document?.json_content,
      markerFormat,
      filename,
    );
  }
  // The DoclingDocument JSON can be as large as the markdown (embedded images
  // included): drop it before the file writes below. It is never saved.
  if (data.document) delete data.document.json_content;
  const markdown = fm ? `${fm}\n${body}` : body;

  // --- 8. Resolve output destinations ---
  // Two independent sinks: the Zotero attachment (always default on) and an
  // optional filesystem export folder. If both are disabled the run is a
  // skipped no-op (user explicitly asked for nothing).
  const attachToItem = (getPref("attachToItem") ?? true) as boolean;
  const exportFolder = ((getPref("exportFolderPath") as string) ?? "").trim();

  if (!attachToItem && !exportFolder) {
    return {
      status: "skipped",
      reason: "No output target — enable attachToItem or set exportFolderPath",
    };
  }

  // --- 9. Write markdown to a temp file (canonical, then teed to outputs) ---
  // Per-item subdir keeps the expected filename (paper.md) so the Zotero
  // attachment's attachmentFilename matches what hasMarkdownChild expects on
  // subsequent skipIfExists checks.
  const mdName = mdNameForPdf(filename);
  const tmpDir = PathUtils.join(PathUtils.tempDir, `zd-${item.key}`);
  const tmpPath = PathUtils.join(tmpDir, mdName);
  try {
    await IOUtils.makeDirectory(tmpDir, { ignoreExisting: true });
    await IOUtils.writeUTF8(tmpPath, markdown);
  } catch (e) {
    await IOUtils.remove(tmpDir, { recursive: true }).catch(() => {});
    return {
      status: "error",
      message: `Failed to write temp file: ${(e as Error).message}`,
    };
  }

  // --- 10. Import as a Zotero attachment (if enabled) ---
  // The import goes through the global DB lock — parallel batches
  // (maxConcurrency > 1) otherwise race on SQLite transactions and
  // intermittently fail. The title is set by importFromFile in the same
  // transaction, rather than by a second save afterwards.
  let attachmentID: number | undefined;
  if (attachToItem) {
    let newAttachment: Zotero.Item;
    try {
      newAttachment = await withDbLock(() =>
        Zotero.Attachments.importFromFile({
          file: tmpPath,
          parentItemID,
          contentType: "text/markdown",
          title: mdName,
        }),
      );
    } catch (e) {
      await IOUtils.remove(tmpDir, { recursive: true }).catch(() => {});
      return {
        status: "error",
        message: `Failed to import attachment: ${(e as Error).message}`,
      };
    }
    attachmentID = newAttachment.id;

    if (previousMd && previousMd.id !== newAttachment.id) {
      try {
        await trashItem(previousMd);
      } catch (e) {
        // The new .md is attached; a leftover old copy is untidy, not lost.
        Zotero.debug(
          `${LOG} trashing previous .md failed (non-fatal): ${(e as Error).message}`,
        );
      }
    }
  }

  // --- 11. Export to filesystem folder (if configured) ---
  // Naming: citationKey when set on the parent (BBT), else parent's Zotero key.
  // Two PDFs under one parent will produce the same export filename — last
  // write wins. Documented in the README.
  //
  // Written to a per-item temp file and moved into place, so the export is
  // always one complete conversion. With Parallel conversions > 1, two PDFs
  // under one parent write this path at the same time; a direct write could
  // interleave them, and a folder watcher (Obsidian, an indexer) could read
  // a half-written file.
  let exportWarning: string | undefined;
  if (exportFolder) {
    let exportTmpPath: string | undefined;
    try {
      await IOUtils.makeDirectory(exportFolder, { ignoreExisting: true });
      const exportName = `${exportBaseName(parentItem)}.md`;
      const exportPath = PathUtils.join(exportFolder, exportName);
      exportTmpPath = `${exportPath}.${item.key}.tmp`;
      await IOUtils.writeUTF8(exportPath, markdown, { tmpPath: exportTmpPath });
      log(`exported ${exportPath}`);
    } catch (e) {
      if (exportTmpPath) {
        await IOUtils.remove(exportTmpPath, { ignoreAbsent: true }).catch(
          () => {},
        );
      }
      const message = `Failed to write to export folder: ${(e as Error).message}`;
      Zotero.debug(`${LOG} ${message}`);
      // If the export folder was the only output, the conversion produced
      // nothing the user can reach — that's a failure, not a success
      // (audit M5). If the .md was attached, succeed but say so.
      if (!attachToItem) {
        await IOUtils.remove(tmpDir, { recursive: true }).catch(() => {});
        return { status: "error", message };
      }
      exportWarning = message;
    }
  }

  // --- 12. Best-effort cleanup of the per-item temp subdir ---
  await IOUtils.remove(tmpDir, { recursive: true }).catch(() => {});

  Zotero.debug(
    `${LOG} ok item=${item.key} md=${markdown.length}b in ${data.processing_time ?? "?"}s`,
  );
  return {
    status: "ok",
    attachmentID: attachmentID ?? -1,
    processingTimeSec:
      typeof data.processing_time === "number"
        ? data.processing_time
        : undefined,
    warning: exportWarning,
  };
}

/**
 * Read a PDF and build its upload form. The bytes stay local to this
 * function: the form's Blob holds its own copy, so once the transport drops
 * the form after uploading, nothing keeps the PDF in memory.
 */
async function readPdfForm(
  pdfPath: string,
  filename: string,
  api: WebApis,
  remote: RemotePicField | undefined,
  pageMarkers: boolean,
): Promise<{ form: FormData } | { error: string }> {
  let pdfBytes: Uint8Array;
  try {
    pdfBytes = await IOUtils.read(pdfPath);
  } catch (e) {
    return { error: `Failed to read PDF: ${(e as Error).message}` };
  }
  try {
    return {
      form: buildConvertForm(pdfBytes, filename, api, remote, pageMarkers),
    };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

const DEFAULT_PAGE_MARKER_FORMAT = "<!-- page {page} -->";

/** The marker format pref; an empty one falls back to the default. */
function pageMarkerFormat(): string {
  const raw = String(getPref("pageMarkerFormat") ?? "");
  return raw.trim() ? raw : DEFAULT_PAGE_MARKER_FORMAT;
}

/**
 * Replace docling's page-break sentinels with page markers. Never fails a
 * conversion, and never writes a page number it can't be sure of: if the
 * JSON is missing or doesn't match the markdown, the sentinels are removed,
 * no page numbers are written, and a warning goes to the debug output.
 */
function applyPageMarkers(
  md: string,
  jsonContent: unknown,
  format: string,
  filename: string,
): string {
  try {
    const res = numberPageBreaks(md, jsonContent, format);
    if (!res.exact) {
      const why =
        jsonContent === undefined || jsonContent === null
          ? "docling-serve returned no DoclingDocument JSON"
          : res.breaks === null
            ? "docling-serve's DoclingDocument JSON couldn't be read"
            : res.captionSpansPages
              ? "a caption's content spans pages, which older docling versions number differently"
              : `the markdown has ${res.sentinels} page breaks but the JSON has ${res.breaks}`;
      log(
        `page markers: no page numbers written for ${filename}, rather than guess: ${why}`,
      );
    }
    return res.markdown;
  } catch (e) {
    // Not expected (the helpers don't throw); keep the text, drop sentinels.
    log(`page markers: skipped for ${filename} (${(e as Error).message})`);
    return md.split(PAGE_BREAK_SENTINEL).join("");
  }
}

/**
 * Pick the base filename for the export-to-folder output. citationKey wins
 * (BetterBibTeX populates this) over the raw Zotero key. Returns at least
 * a usable string — never empty.
 */
function exportBaseName(parent: Zotero.Item | null): string {
  if (!parent) return "unknown";
  let citationKey = (
    (parent.getField?.("citationKey") as string | undefined) ?? ""
  ).trim();
  if (!citationKey) {
    const extra = (parent.getField?.("extra") as string | undefined) ?? "";
    const m = extra.match(/^Citation Key:\s*(\S+)/m);
    if (m) citationKey = m[1];
  }
  // Sanitise — strip filesystem-hostile characters defensively.
  const safe = (citationKey || parent.key || "unknown").replace(
    /[\\/:*?"<>|]/g,
    "_",
  );
  return safe;
}

/**
 * Lightweight liveness check used by the "Test Connection" button in prefs.
 * Returns the resolved server URL on success so the UI can display it.
 */
/**
 * Quick "is the server up" check for batch orchestrators to call before
 * looping. Reads serverUrl from prefs and hits /health. Returns true on
 * success; on failure the caller should toast a single concise message and
 * skip the batch — avoids spamming N "Cannot reach docling-serve" toasts.
 */
export async function preflightServer(): Promise<boolean> {
  const serverUrl = (getPref("serverUrl") as string) ?? "";
  if (!serverUrl.trim()) return false;
  const r = await testServerConnection(serverUrl);
  return r.ok;
}

/**
 * Validate and normalise the configured server URL. The URL is a base that
 * every endpoint (/health, /v1/convert/file, ...) is appended to, so a path
 * is allowed — docling-serve behind a reverse proxy often lives at e.g.
 * http://host:9292/upstream/docling-serve (issue #44). A query string or
 * fragment is rejected because appending a path after it would break.
 */
export function normalizeServerUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; message: string } {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return { ok: false, message: "Server URL is empty" };
  // Validate before issuing a fetch — a missing scheme produces confusing
  // low-level errors otherwise.
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      message: `Invalid URL — missing scheme? Try http://${trimmed}`,
    };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    // "localhost:5001" parses with scheme "localhost:" — that's a missing
    // scheme, not an exotic one.
    if (!trimmed.includes("://")) {
      return {
        ok: false,
        message: `Invalid URL — missing scheme? Try http://${trimmed}`,
      };
    }
    return {
      ok: false,
      message: `Unsupported scheme "${parsed.protocol}" — use http or https`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      message:
        "Server URL must not include a username or password — enter them under Authentication instead",
    };
  }
  if (parsed.search || parsed.hash) {
    return {
      ok: false,
      message: "Server URL must not include a query string or #fragment",
    };
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return { ok: true, url: `${parsed.origin}${basePath}` };
}

export async function testServerConnection(
  serverUrl: string,
): Promise<{ ok: true; serverUrl: string } | { ok: false; message: string }> {
  await settleSecrets();
  const normalized = normalizeServerUrl(serverUrl);
  if (!normalized.ok) return normalized;
  const url = normalized.url;
  let api: WebApis;
  try {
    api = getWebApis();
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
  try {
    return await withRequestTimeout(
      timeoutMs("healthTimeoutSec", 30),
      async (signal) => {
        const r = await api.fetch(`${url}/health`, {
          method: "GET",
          headers: buildAuthHeader(),
          signal,
        });
        if (!r.ok) return { ok: false as const, message: `HTTP ${r.status}` };
        const body = await r.json().catch(() => ({}) as { status?: string });
        if ((body as { status?: string }).status === "ok") {
          return { ok: true as const, serverUrl: url };
        }
        return {
          ok: false as const,
          message: `Unexpected /health body: ${JSON.stringify(body)}`,
        };
      },
      api.AbortController,
    );
  } catch (e) {
    if (e instanceof RequestTimeoutError) {
      return {
        ok: false,
        message: `${e.message} waiting for /health (Settings → Advanced → Timeouts → Connection check)`,
      };
    }
    return { ok: false, message: (e as Error).message };
  }
}
