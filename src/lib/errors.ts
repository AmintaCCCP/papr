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

/** A user-facing, localised message for any caught error. */
export function errorText(e: unknown): string {
  if (isCoded(e)) {
    const detail = e.detail ?? "";
    const key = `error.${e.code}`;
    const msg = i18n.t(key, { detail });
    if (msg && msg !== key) return msg;
    return detail || i18n.t("error.unknown");
  }
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  if (e && typeof e === "object" && "message" in e) {
    return String((e as { message: unknown }).message);
  }
  return String(e);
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
