import { getTranslationControlCopy } from "../lib/translationControlI18n";
import "./TranslationStatusBar.css";

export type TranslationControlPhase =
  "translating" | "cancelling" | "paused" | "done";

export interface TranslationStatusBarProps {
  phase: TranslationControlPhase;
  done?: number;
  total?: number;
  remaining?: number;
  isLegacyCachedOnly?: boolean;
  legacyRetranslateLabel?: string;
  language?: string;
  onCancel: () => void;
  onResume: () => void;
  onRetranslate: () => void;
}

function clampProgressPercent(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

export function TranslationStatusBar({
  phase,
  done = 0,
  total = 0,
  remaining,
  isLegacyCachedOnly = false,
  legacyRetranslateLabel,
  language,
  onCancel,
  onResume,
  onRetranslate,
}: TranslationStatusBarProps) {
  const copy = getTranslationControlCopy(language);
  const effectiveRemaining =
    remaining ?? (total > 0 ? Math.max(0, total - done) : 0);
  const percent = clampProgressPercent(done, total);

  if (phase === "translating" || phase === "cancelling") {
    const isCancelling = phase === "cancelling";
    const statusText = isCancelling
      ? copy.stopping
      : copy.translating(done, total);
    return (
      <div className="tr-ctrl-bar" data-phase={phase}>
        <div className="tr-ctrl-progress">
          <span className="tr-ctrl-status" aria-live="polite">
            {statusText}
          </span>
          {total > 0 && (
            <div className="tr-ctrl-track" aria-hidden="true">
              <div className="tr-ctrl-fill" style={{ width: `${percent}%` }} />
            </div>
          )}
        </div>
        <button
          type="button"
          className="tr-ctrl-btn"
          disabled={isCancelling}
          aria-label={isCancelling ? copy.stopping : copy.cancelAria}
          onClick={onCancel}
        >
          {isCancelling ? copy.stopping : copy.cancel}
        </button>
      </div>
    );
  }

  if (phase === "paused") {
    return (
      <div className="tr-ctrl-bar" data-phase="paused">
        <div className="tr-ctrl-progress">
          <span className="tr-ctrl-status" aria-live="polite">
            {copy.paused(done, total)}
          </span>
          {total > 0 && (
            <div className="tr-ctrl-track" aria-hidden="true">
              <div className="tr-ctrl-fill" style={{ width: `${percent}%` }} />
            </div>
          )}
        </div>
        <button
          type="button"
          className="tr-ctrl-btn-primary"
          aria-label={copy.resumeAria(effectiveRemaining)}
          onClick={onResume}
        >
          {copy.resume(effectiveRemaining)}
        </button>
        <button
          type="button"
          className="tr-ctrl-btn"
          aria-label={copy.retranslateAria}
          onClick={onRetranslate}
        >
          {copy.retranslate}
        </button>
      </div>
    );
  }

  const retranslateText = isLegacyCachedOnly
    ? (legacyRetranslateLabel ?? copy.retranslateBilingual)
    : copy.retranslate;

  return (
    <div className="tr-ctrl-bar" data-phase="done">
      <button
        type="button"
        className="tr-ctrl-btn tr-retranslate"
        aria-label={isLegacyCachedOnly ? retranslateText : copy.retranslateAria}
        onClick={onRetranslate}
      >
        {retranslateText}
      </button>
    </div>
  );
}
