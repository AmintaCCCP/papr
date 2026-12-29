// Resolves an error thrown by a Tauri command into a localised message.
//
// The Rust `AppError` serialises to `{ code, detail }`: `code` selects an
// `error.<code>` translation key, `detail` carries inner text. Anything that
// is not a coded error falls back to its plain string form.

import i18n from "../i18n";

interface CodedError {
  code: string;
  detail?: string | null;
}

function isCoded(e: unknown): e is CodedError {
  return (
    typeof e === "object" &&
    e !== null &&
    typeof (e as { code?: unknown }).code === "string"
  );
}

/** Stable backend error code when `e` is a coded `AppError`, else `null`. */
export function errorCode(e: unknown): string | null {
  return isCoded(e) ? e.code : null;
}

type TranslateFn = (key: string, opts?: Record<string, unknown>) => string;

const defaultTranslate: TranslateFn = (key, opts) => i18n.t(key, opts);

/** Remove empty parentheses/brackets and dangling separators left behind when
 *  a `{{detail}}` placeholder is interpolated with an empty string. */
function cleanEmptyDetail(msg: string): string {
  return msg
    .replace(/\s*\(\s*\)\s*/g, " ")
    .replace(/（\s*）/g, "")
    .replace(/[:：—–-]\s*$/u, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function resolveCodedError(
  code: string,
  rawDetail: string | null | undefined,
  translate: TranslateFn,
): string | null {
  const detail = (rawDetail ?? "").trim();
  if (!detail) {
    const noDetailKey = `error.${code}NoDetail`;
    const noDetailMsg = translate(noDetailKey);
    if (noDetailMsg && noDetailMsg !== noDetailKey) {
      return noDetailMsg;
    }
  }

  const key = `error.${code}`;
  const msg = translate(key, { detail });
  if (!msg || msg === key) return null;
  return detail ? msg : cleanEmptyDetail(msg);
}

/** A user-facing, localised message for any caught error. */
export function errorText(e: unknown): string {
  if (isCoded(e)) {
    const detail = e.detail ?? "";
    const resolved = resolveCodedError(e.code, detail, defaultTranslate);
    if (resolved) return resolved;
    return detail || e.code || i18n.t("error.unknown");
  }
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message || e.name;
  if (e && typeof e === "object") {
    const rec = e as Record<string, unknown>;
    for (const field of ["message", "detail", "error", "details"] as const) {
      const val = rec[field];
      if (typeof val === "string" && val.trim()) {
        return val.trim();
      }
    }
    try {
      const serialized = JSON.stringify(e);
      if (serialized && serialized !== "{}") return serialized;
    } catch {
      // fall through to localized unknown error
    }
    return i18n.t("error.unknown");
  }
  const str = String(e);
  return str === "[object Object]" ? i18n.t("error.unknown") : str;
}

/** A feed's `fetch_error` for display: coded errors (`xAuthRequired`, …)
 *  localize through `error.<code>`; free-form text (newsletter IMAP errors)
 *  shows as-is — `t()` echoes the key when no translation exists. */
export function fetchErrorText(
  code: string,
  t: (key: string) => string,
): string {
  const key = `error.${code}`;
  const msg = t(key);
  return msg && msg !== key ? msg : code;
}

const CODED_ERROR_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/;

/** Format a persisted backend error string produced by `AppError::Coded`
 *  (`"cloudSyncAuthFailed"`) or `AppError::CodedDetail`
 *  (`"cloudSyncNetworkError: timeout"`). Known `error.<code>` keys resolve
 *  through i18n with `{{detail}}` interpolated; unknown or legacy free-form
 *  strings fall back safely to the raw text. */
export function persistedErrorText(
  raw: string,
  translate: TranslateFn = defaultTranslate,
): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const colonIdx = trimmed.indexOf(":");
  const code = colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx).trim();
  const detail = colonIdx === -1 ? "" : trimmed.slice(colonIdx + 1).trim();

  if (!CODED_ERROR_KEY_RE.test(code)) return raw;

  const resolved = resolveCodedError(code, detail, translate);
  return resolved ?? raw;
}
