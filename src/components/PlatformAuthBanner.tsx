import { useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { dispatchOpenSettings } from "../lib/settingsNav";
import { reportError } from "../toast";
import type {
  PlatformAuthChangedPayload,
  PlatformAuthStatus,
  XiaohongshuAuthChangedPayload,
} from "../types";
import Icon from "./Icon";

/**
 * Non-intrusive top-of-shell banner surfaced when Xiaohongshu background
 * polling trips the risk-control circuit breaker. Disappears automatically
 * once the user re-verifies in-app or manually resets the breaker.
 */
export default function PlatformAuthBanner() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [status, setStatus] = useState<PlatformAuthStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const statusVersionRef = useRef(0);

  useEffect(() => {
    let alive = true;
    const initVersion = statusVersionRef.current;
    void api
      .getPlatformAuthStatus("xiaohongshu")
      .then((next) => {
        if (alive && next && statusVersionRef.current === initVersion) {
          setStatus(next);
        }
      })
      .catch(() => {});

    let unlistenPlatform: (() => void) | null = null;
    let unlistenXhs: (() => void) | null = null;

    void listen<PlatformAuthChangedPayload>("platform-auth-changed", (e) => {
      if (!alive || !e.payload) return;
      if (e.payload.platform === "xiaohongshu") {
        statusVersionRef.current += 1;
        setStatus(e.payload);
      }
      qc.invalidateQueries({ queryKey: ["platform-auth-statuses"] });
    })
      .then((fn) => {
        if (alive) unlistenPlatform = fn;
        else fn();
      })
      .catch(() => {});

    void listen<XiaohongshuAuthChangedPayload>(
      "xiaohongshu-auth-changed",
      (e) => {
        if (!alive || !e.payload) return;
        statusVersionRef.current += 1;
        const circuitOpen = Boolean(e.payload.circuitOpen);
        setStatus((prev) => ({
          ...(prev ?? api.defaultPlatformAuthStatus("xiaohongshu")),
          signedIn: Boolean(e.payload.signedIn),
          circuitOpen,
          needsReauth: circuitOpen,
          ...(circuitOpen
            ? {}
            : { reason: null, errorCode: null, trippedAt: null }),
        }));
        qc.invalidateQueries({ queryKey: ["platform-auth-statuses"] });
      },
    )
      .then((fn) => {
        if (alive) unlistenXhs = fn;
        else fn();
      })
      .catch(() => {});

    return () => {
      alive = false;
      unlistenPlatform?.();
      unlistenXhs?.();
    };
  }, [qc]);

  if (!status?.circuitOpen) return null;

  const handleVerify = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await api.openXiaohongshuSignin();
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const handleReset = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await api.resetPlatformCircuitBreaker("xiaohongshu");
      statusVersionRef.current += 1;
      setStatus(next);
      qc.invalidateQueries({ queryKey: ["platform-auth-statuses"] });
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="platform-auth-banner" role="alert">
      <div className="platform-auth-banner-body">
        <span className="platform-auth-banner-text">
          <Icon name="alert" size={14} />
          <span>
            {t("platformAuth.banner.xhsCircuitOpen")}
            {status.recommendAltAccount && (
              <>
                {" "}
                <span className="platform-auth-banner-note">
                  {t("platformAuth.banner.xhsAltAccountHint")}
                </span>
              </>
            )}
          </span>
        </span>
      </div>
      <div className="platform-auth-banner-actions">
        <button
          type="button"
          className="s-btn primary"
          disabled={busy}
          onClick={handleVerify}
        >
          {t("platformAuth.actions.verifyNow")}
        </button>
        <button
          type="button"
          className="s-btn"
          disabled={busy}
          onClick={handleReset}
        >
          {t("platformAuth.actions.resetBreaker")}
        </button>
        <button
          type="button"
          className="s-btn"
          onClick={() => dispatchOpenSettings("parsers")}
        >
          {t("platformAuth.actions.openSettings")}
        </button>
      </div>
    </div>
  );
}
