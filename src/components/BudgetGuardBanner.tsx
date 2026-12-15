import { listen } from "@tauri-apps/api/event";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useUi } from "../store";
import type { BudgetStatus } from "../types";
import Icon from "./Icon";

/**
 * Non-blocking top-of-panel banner for the cloud budget gate. The backend
 * pushes `ai:budget-status` whenever a call lands in warning / fallback /
 * blocked state; nothing is shown under the warn threshold.
 *
 * "Allow Once" arms a one-shot bypass that the next manual AI call consumes
 * (see `takeBudgetBypass`). Hard-cap banners are never dismissible; only the
 * soft warning can be silenced, and only for the session.
 */
export default function BudgetGuardBanner() {
  const { t } = useTranslation();
  const banner = useUi((s) => s.budgetBanner);
  const dismissed = useUi((s) => s.budgetWarningDismissed);
  const setBanner = useUi((s) => s.setBudgetBanner);
  const dismiss = useUi((s) => s.dismissBudgetWarning);

  useEffect(() => {
    let alive = true;
    let unlisten: (() => void) | null = null;
    listen<BudgetStatus>("ai:budget-status", (e) => {
      if (alive) setBanner(e.payload);
    })
      // Handle a rejected listener registration immediately; waiting until
      // unmount would leave an unhandled rejection in between.
      .then((f) => {
        if (alive) unlisten = f;
        else f();
      })
      .catch(() => {});
    return () => {
      alive = false;
      unlisten?.();
    };
  }, [setBanner]);

  if (!banner || banner.state === "ok") return null;
  if (banner.state === "warning" && dismissed) return null;

  // App owns the settings dialog; a window event keeps this component from
  // reaching into its local state.
  const openSettings = () =>
    window.dispatchEvent(
      new CustomEvent("papr:open-settings", { detail: "ai" }),
    );

  const limit = `$${banner.limitUsd.toFixed(2)}`;
  const used = `$${banner.usedUsd.toFixed(2)}`;

  if (banner.state === "warning") {
    return (
      <div className="budget-banner is-warn" role="status">
        <span className="budget-banner-text">
          <Icon name="alert" size={14} />
          {t("budget.banner.warning", {
            used,
            limit,
            pct: Math.round(banner.pct),
          })}
        </span>
        <div className="budget-banner-actions">
          <button className="s-btn" type="button" onClick={openSettings}>
            {t("budget.banner.openSettings")}
          </button>
          <button className="s-btn" type="button" onClick={dismiss}>
            {t("budget.banner.dismiss")}
          </button>
        </div>
      </div>
    );
  }

  if (banner.state === "exceeded_fallback") {
    return (
      <div className="budget-banner is-fallback" role="status">
        <span className="budget-banner-text">
          <Icon name="check" size={14} />
          {t("budget.banner.fallbackUsed", {
            limit,
            model: banner.fallbackModel ?? "Ollama",
          })}
        </span>
        <div className="budget-banner-actions">
          <button
            className="s-btn"
            id="budget-banner-override"
            type="button"
            onClick={() => {
              useUi.getState().armBudgetBypass();
              setBanner(null);
            }}
          >
            {t("budget.banner.allowOnce")}
          </button>
          <button className="s-btn" type="button" onClick={openSettings}>
            {t("budget.banner.adjustBudget")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="budget-banner is-blocked" role="alert">
      <span className="budget-banner-text">
        <Icon name="alert" size={14} />
        {t("budget.banner.blocked", { limit })}
      </span>
      <div className="budget-banner-actions">
        <button
          className="s-btn"
          id="budget-banner-override"
          type="button"
          onClick={() => {
            useUi.getState().armBudgetBypass();
            setBanner(null);
          }}
        >
          {t("budget.banner.allowOnce")}
        </button>
        <button className="s-btn" type="button" onClick={openSettings}>
          {t("budget.banner.configureOllama")}
        </button>
        <button className="s-btn" type="button" onClick={openSettings}>
          {t("budget.banner.adjustBudget")}
        </button>
      </div>
    </div>
  );
}
