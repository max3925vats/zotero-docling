// docling-serve transports: sync (one POST) and async (submit → poll → result).
// Moved out of convert.ts unchanged (v0.6.0) so convert.ts stays focused on
// building the request and attaching the result.

import { getPref } from "../utils/prefs";
import { enrichServerError } from "../utils/serverErrorHints";
import { RequestTimeoutError, withRequestTimeout } from "../utils/timeout";
import { CancelledError, sleep, type CancelToken } from "../utils/cancel";
import { toast } from "./ui";
import { ConcurrencyLimiter } from "../utils/concurrencyLimiter";
import { buildAuthHeader } from "./credentials";
import {
  formatServerErrors,
  type ConvertResponse,
  type WebApis,
} from "./convert";

const LOG = "[zotero-docling]";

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

// ---------------------------------------------------------------------------
//  Talk to docling-serve — sync or async transport
// ---------------------------------------------------------------------------

export type FetchOutcome =
  | { ok: true; data: ConvertResponse }
  | { ok: false; message: string; cancelled?: true };

/** Outcome for a request cut short by the batch's abort token. */
function cancelledOutcome(e: CancelledError): FetchOutcome {
  return { ok: false, message: e.message, cancelled: true };
}

/**
 * The upload for one conversion. The transport clears `form` once the PDF
 * has been sent, so a conversion waiting on docling-serve doesn't keep its
 * PDF in memory for the minutes or hours the server takes.
 */
export interface UploadPayload {
  form: FormData | null;
}

/**
 * PDFs uploaded to the async endpoint at once, across all batches. In async
 * mode a batch keeps more conversions in flight than the server runs (see
 * effectiveConcurrency), so uploads are capped separately to keep them from
 * competing for bandwidth.
 */
const MAX_PARALLEL_UPLOADS = 2;
const uploadLimiter = new ConcurrencyLimiter(MAX_PARALLEL_UPLOADS);

interface TaskStatusResponse {
  task_id?: string;
  task_status?:
    | "pending"
    | "started"
    | "success"
    | "partial_success"
    | "failure"
    | "skipped";
  task_position?: number | null;
  error_message?: string | null;
}

/** Build the response label "HTTP 504 Gateway Timeout" for a Response. */
export function httpLabelOf(r: Response): string {
  return r.statusText ? `HTTP ${r.status} ${r.statusText}` : `HTTP ${r.status}`;
}

/**
 * Async max wait in ms. 0 means no limit: docling-serve can't cancel a task,
 * so giving up client-side only orphans it, and some users would rather the
 * plugin wait as long as the server works (README, commit 4ba5ace). Unset
 * or invalid values get the 240-minute default; the maximum is 1440.
 */
export function asyncMaxWaitMs(raw: unknown): number {
  const n = Number(raw);
  if (raw === undefined || raw === null || raw === "") return 240 * 60_000;
  if (!Number.isFinite(n) || n < 0) return 240 * 60_000;
  if (n === 0) return Infinity;
  return Math.min(1440, Math.max(1, n)) * 60_000;
}

/**
 * Read a timeout pref as milliseconds. Non-numeric or non-positive values
 * fall back to the shipped default rather than disabling the timeout.
 */
export function timeoutMs(
  key:
    | "healthTimeoutSec"
    | "pollTimeoutSec"
    | "asyncUploadTimeoutMin"
    | "asyncResultTimeoutMin"
    | "syncTimeoutMin",
  fallback: number,
): number {
  const n = Number(getPref(key));
  const value = Number.isFinite(n) && n > 0 ? n : fallback;
  // setTimeout treats anything above 2^31-1 ms (~24.8 days) as 0, which
  // would make every request "time out" at once.
  return Math.min(value * (key.endsWith("Sec") ? 1000 : 60_000), 2_147_483_647);
}

/** User-facing message for a failed request: timeout vs. unreachable. */
function requestFailureMessage(
  e: unknown,
  what: string,
  settingLabel: string,
): string {
  if (e instanceof RequestTimeoutError) {
    // A timeout stops the waiting, not the work: docling-serve has no cancel
    // API, so say so rather than imply the conversion was stopped.
    return `${e.message} ${what} — docling-serve may still be processing this PDF (Settings → Advanced → Timeouts → ${settingLabel})`;
  }
  return "Server not reachable";
}

/** Parse a response as JSON. On non-2xx with no JSON body, return the HTTP label. */
async function parseConvertResponse(r: Response): Promise<FetchOutcome> {
  const label = httpLabelOf(r);
  let data: ConvertResponse = {};
  let raw = "";
  try {
    raw = await r.text();
    if (raw) data = JSON.parse(raw) as ConvertResponse;
  } catch {
    if (!r.ok) return { ok: false, message: label };
    return {
      ok: false,
      message: `Non-JSON response (${label}): ${raw.slice(0, 200)}`,
    };
  }
  if (!r.ok) {
    const errs = formatServerErrors(data);
    const hasDetail = errs && !errs.startsWith("status=");
    const raw = hasDetail ? `${label}: ${errs}` : label;
    return { ok: false, message: enrichServerError(raw) };
  }
  return { ok: true, data };
}

/** Sync transport: POST + immediate response. */
async function fetchConvertResultSync(
  serverUrl: string,
  payload: UploadPayload,
  api: WebApis,
  cancel?: CancelToken,
): Promise<FetchOutcome> {
  try {
    return await withRequestTimeout(
      timeoutMs("syncTimeoutMin", 10),
      async (signal) => {
        const response = await api.fetch(`${serverUrl}/v1/convert/file`, {
          method: "POST",
          body: payload.form,
          headers: buildAuthHeader(),
          signal,
        });
        return parseConvertResponse(response);
      },
      api.AbortController,
      cancel,
    );
  } catch (e) {
    if (e instanceof CancelledError) return cancelledOutcome(e);
    Zotero.debug(`${LOG} sync fetch failed: ${(e as Error).message}`);
    return {
      ok: false,
      message: requestFailureMessage(
        e,
        "waiting for the conversion",
        "Sync conversion",
      ),
    };
  }
}

/**
 * The gap before the next async status check: double the last one, up to
 * the configured poll interval. Exported for tests.
 */
export function pollAfterMs(lastGapMs: number, pollMs: number): number {
  return Math.min(pollMs, Math.max(1, lastGapMs) * 2);
}

/**
 * Async transport: submit job → poll status → fetch result.
 * Avoids upstream proxy/gateway timeouts on long VLM conversions.
 */
async function fetchConvertResultAsync(
  serverUrl: string,
  payload: UploadPayload,
  api: WebApis,
  cancel?: CancelToken,
): Promise<FetchOutcome> {
  const pollSec = Math.max(
    1,
    Number(getPref("asyncPollIntervalSec") ?? 5) || 5,
  );
  // Absolute client-side wait ceiling. Does NOT cancel the server-side task
  // (no upstream cancel API; see README "Known limitations"). Bounded [1, 1440] minutes; the
  // pref UI also clamps these.
  const maxWaitMs = asyncMaxWaitMs(getPref("asyncMaxWaitMin"));

  // 1. Submit (at most MAX_PARALLEL_UPLOADS at once; the upload timeout
  // starts once this upload's turn comes)
  const authHeaders = buildAuthHeader();
  let submitBody: TaskStatusResponse;
  try {
    const submitted = await uploadLimiter.run(() =>
      withRequestTimeout(
        timeoutMs("asyncUploadTimeoutMin", 5),
        async (signal) => {
          const r = await api.fetch(`${serverUrl}/v1/convert/file/async`, {
            method: "POST",
            body: payload.form,
            headers: authHeaders,
            signal,
          });
          if (!r.ok) {
            // Include the server's reason (e.g. a 422 for an option set in
            // Advanced JSON), not just the status line.
            const outcome = await parseConvertResponse(r);
            return { label: outcome.ok ? httpLabelOf(r) : outcome.message };
          }
          return {
            body: (await r.json().catch(() => ({}))) as TaskStatusResponse,
          };
        },
        api.AbortController,
        cancel,
      ),
    );
    if ("label" in submitted) {
      return { ok: false, message: `Submit ${submitted.label}` };
    }
    submitBody = submitted.body;
    // Uploaded: let the PDF go while docling-serve works on it.
    payload.form = null;
  } catch (e) {
    if (e instanceof CancelledError) return cancelledOutcome(e);
    Zotero.debug(`${LOG} async submit failed: ${(e as Error).message}`);
    return {
      ok: false,
      message: requestFailureMessage(e, "uploading the PDF", "Async upload"),
    };
  }
  const taskId = submitBody.task_id;
  if (!taskId) {
    return { ok: false, message: "Async submit returned no task_id" };
  }
  log(`async task submitted id=${taskId}`);

  // 2. Poll until terminal or the client-side wait ceiling expires.
  //
  // Two safety nets, neither of which is a server-side cancel (still blocked
  // upstream on docling-serve#447/#401, see README "Known limitations"):
  //
  //   (a) `asyncMaxWaitMin` is an absolute ceiling on how long we'll keep
  //       polling for one task. When exceeded we return — the server-side
  //       task may still be running, but we stop spinning client-side.
  //   (b) `consecutiveFailures` escalates: a Zotero.debug warning at 3
  //       failures, and a single toast at 10. Gives users a fast feedback
  //       loop when docling-serve dies mid-task, instead of appearing hung.
  //
  // Checks start 1 s after submit and the gap doubles up to the configured
  // interval (see pollAfterMs), so a short PDF is picked up within about a
  // second of finishing instead of a full interval later. Each check also
  // asks the server to hold the request until the task finishes (`wait`);
  // docling-serve's Ray engine does, its local and RQ engines answer at
  // once, and then we sleep out the rest of the gap as before.
  const startedAt = Date.now();
  const pollMs = pollSec * 1000;
  let gapMs = Math.min(1000, pollMs);
  let delayMs = gapMs;
  let consecutiveFailures = 0;
  let unresponsiveToastShown = false;
  while (true) {
    // The batch's abort token cuts the sleep short on shutdown, so this
    // loop never outlives the plugin. The server task keeps running.
    try {
      if (delayMs > 0) await sleep(delayMs, cancel);
    } catch (e) {
      if (e instanceof CancelledError) return cancelledOutcome(e);
      throw e;
    }

    if (Date.now() - startedAt > maxWaitMs) {
      return {
        ok: false,
        message: `Async task exceeded maxWait (${maxWaitMs / 60_000} min) — server-side task may still be running`,
      };
    }

    // The next check comes one (longer) gap after this one. A held request
    // (long-poll) shortens the sleep below.
    gapMs = pollAfterMs(gapMs, pollMs);
    delayMs = gapMs;
    const askedAt = Date.now();
    let poll:
      { ok: false; label: string } | { ok: true; status: TaskStatusResponse };
    try {
      poll = await withRequestTimeout(
        // The server may hold the request for up to `wait` seconds.
        timeoutMs("pollTimeoutSec", 30) + pollMs,
        async (signal) => {
          const r = await api.fetch(
            `${serverUrl}/v1/status/poll/${taskId}?wait=${pollSec}`,
            { headers: authHeaders, signal },
          );
          if (!r.ok) {
            // 5xx/429 from a proxy or a busy server are usually transient:
            // throw so the catch below counts a failed poll and keeps going
            // (bounded by the max-wait ceiling). Other errors (404 = task
            // unknown) are final.
            if (r.status >= 500 || r.status === 429) {
              throw new Error(`Poll ${httpLabelOf(r)}`);
            }
            return { ok: false as const, label: httpLabelOf(r) };
          }
          const raw = await r.text();
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = undefined;
          }
          // e.g. a proxy's HTML login page, or `null` — used to poll silently
          // for hours (or crash); now a failed poll.
          if (!parsed || typeof parsed !== "object") {
            throw new Error("Poll returned an unexpected (non-JSON) response");
          }
          return { ok: true as const, status: parsed as TaskStatusResponse };
        },
        api.AbortController,
        cancel,
      );
      consecutiveFailures = 0;
    } catch (e) {
      if (e instanceof CancelledError) return cancelledOutcome(e);
      // A poll that times out counts as one failed poll, like a network blip.
      consecutiveFailures++;
      Zotero.debug(
        `${LOG} async poll failed (${consecutiveFailures} consecutive): ${(e as Error).message}`,
      );
      if (consecutiveFailures === 3) {
        Zotero.debug(
          `${LOG} async poll failing repeatedly — task=${taskId} (will surface a toast at 10)`,
        );
      }
      if (consecutiveFailures >= 10 && !unresponsiveToastShown) {
        unresponsiveToastShown = true;
        try {
          toast(
            "Docling",
            "docling-serve appears unresponsive — async task may have failed",
            false,
          );
        } catch {
          /* toast helpers may fail during shutdown — best-effort */
        }
      }
      // Keep polling until the maxWait ceiling above; transient blips often
      // recover within a few seconds.
      continue;
    }
    if (!poll.ok) {
      return { ok: false, message: `Poll ${poll.label}` };
    }
    const status = poll.status;
    const s = status.task_status;
    if (s === "success" || s === "partial_success") break;
    if (s === "failure") {
      return {
        ok: false,
        message: status.error_message
          ? `Async task failed: ${status.error_message}`
          : "Async task failed",
      };
    }
    if (s === "skipped") {
      return { ok: false, message: "Async task skipped by server" };
    }
    // pending / started / undefined → keep polling. If the server held the
    // request (long-poll), only sleep out what's left of the gap.
    delayMs = Math.max(0, delayMs - (Date.now() - askedAt));
  }

  // 3. Fetch result
  try {
    return await withRequestTimeout(
      timeoutMs("asyncResultTimeoutMin", 10),
      async (signal) => {
        const r = await api.fetch(`${serverUrl}/v1/result/${taskId}`, {
          headers: authHeaders,
          signal,
        });
        return parseConvertResponse(r);
      },
      api.AbortController,
      cancel,
    );
  } catch (e) {
    if (e instanceof CancelledError) return cancelledOutcome(e);
    Zotero.debug(`${LOG} async result fetch failed: ${(e as Error).message}`);
    return {
      ok: false,
      message:
        e instanceof RequestTimeoutError
          ? requestFailureMessage(
              e,
              "downloading the result",
              "Async result download",
            )
          : "Server not reachable while fetching result",
    };
  }
}

/** Dispatch to sync or async transport based on the useAsyncEndpoint pref. */
export async function fetchConvertResult(
  serverUrl: string,
  payload: UploadPayload,
  api: WebApis,
  cancel?: CancelToken,
): Promise<FetchOutcome> {
  const useAsync = (getPref("useAsyncEndpoint") ?? false) as boolean;
  log(`transport=${useAsync ? "async" : "sync"}`);
  return useAsync
    ? fetchConvertResultAsync(serverUrl, payload, api, cancel)
    : fetchConvertResultSync(serverUrl, payload, api, cancel);
}
