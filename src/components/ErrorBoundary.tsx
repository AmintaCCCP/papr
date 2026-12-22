// Catches render-time exceptions so an unexpected bug shows a recoverable
// fallback instead of a blank window or full-app teardown. Supports a full-
// screen `root` safety net (in main.tsx) and scoped `pane` boundaries around
// each workspace pane and modal layer (in App.tsx).

import { Component, type ReactNode } from "react";
import i18n from "../i18n";
import { type OverlayScope, registerOverlayEscape } from "../lib/overlay";

export interface ErrorBoundaryProps {
  children: ReactNode;
  /** `"root"` covers the full viewport and reloads the window; `"pane"` stays
   *  contained within its layout slot and recovers locally via Retry or
   *  `resetKeys`. Defaults to `"root"`. */
  variant?: "root" | "pane";
  /** Shallow-compared values that automatically clear a caught pane error when
   *  the user navigates (e.g. switches article, feed, or modal). */
  resetKeys?: readonly unknown[];
  /** Optional class name applied to the fallback container (for example to
   *  position a modal-layer fallback as a centered overlay). */
  className?: string;
  /** Optional overlay scope (e.g. `"modal"`) applied to a crashed pane
   *  fallback so `useAnyOverlayOpen()` stays active and Escape dismisses it. */
  overlayScope?: OverlayScope;
  /** Optional secondary dismiss handler shown alongside Retry (e.g. to close a
   *  crashed dialog). */
  onDismiss?: () => void;
}

interface State {
  crashed: boolean;
}

function resetKeysChanged(
  prev?: readonly unknown[],
  next?: readonly unknown[],
): boolean {
  if (prev === next) return false;
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  state: State = { crashed: false };
  private unregisterEscape: (() => void) | null = null;

  static getDerivedStateFromError(): State {
    return { crashed: true };
  }

  componentDidMount() {
    this.syncOverlayEscape();
  }

  componentDidCatch(error: unknown) {
    console.error("Unhandled render error:", error);
    // A crash during initial mount leaves the boot splash (z-index 9999)
    // covering everything — drop it so the fallback below is visible.
    if ((this.props.variant ?? "root") === "root") {
      document.getElementById("app-loading")?.remove();
    }
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (
      this.state.crashed &&
      resetKeysChanged(prevProps.resetKeys, this.props.resetKeys)
    ) {
      this.clearOverlayEscape();
      this.setState({ crashed: false });
      return;
    }
    this.syncOverlayEscape();
  }

  componentWillUnmount() {
    this.clearOverlayEscape();
  }

  private clearOverlayEscape() {
    if (this.unregisterEscape) {
      this.unregisterEscape();
      this.unregisterEscape = null;
    }
  }

  private syncOverlayEscape() {
    const shouldRegister =
      this.state.crashed &&
      (this.props.variant ?? "root") === "pane" &&
      Boolean(this.props.overlayScope);
    if (shouldRegister && !this.unregisterEscape) {
      this.unregisterEscape = registerOverlayEscape(this.handleDismiss);
    } else if (!shouldRegister && this.unregisterEscape) {
      this.clearOverlayEscape();
    }
  }

  private handleRetry = () => {
    this.clearOverlayEscape();
    this.setState({ crashed: false });
  };

  private handleDismiss = () => {
    this.clearOverlayEscape();
    this.setState({ crashed: false });
    this.props.onDismiss?.();
  };

  render() {
    if (!this.state.crashed) return this.props.children;
    const variant = this.props.variant ?? "root";
    // Inline styles + i18n only for root fallback — both are available before
    // React renders, so the fallback stands on its own even if app styles are
    // implicated. CSS custom properties adapt to all six palette × mode
    // combinations, while the fallback values inside var(--token, fallback)
    // keep boot-time crashes legible if styles.css failed to load.
    const isDark =
      typeof document !== "undefined" &&
      (document.documentElement.dataset.mode === "dark" ||
        (document.documentElement.dataset.mode !== "light" &&
          typeof window !== "undefined" &&
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-color-scheme: dark)").matches));

    if (variant === "pane") {
      const hairStrong = isDark
        ? "var(--hair-strong, rgba(246, 240, 238, 0.15))"
        : "var(--hair-strong, rgba(20, 18, 16, 0.14))";
      const isModalOverlay = this.props.overlayScope === "modal";
      return (
        <div
          role="alert"
          data-papr-overlay={this.props.overlayScope}
          className={
            this.props.className
              ? `pane-error ${this.props.className}`
              : "pane-error"
          }
          style={{
            ...(isModalOverlay
              ? {}
              : {
                  background: isDark
                    ? "var(--reader, #1D1E1F)"
                    : "var(--reader, #FBF9F3)",
                }),
            color: isDark ? "var(--ink, #EBE7E4)" : "var(--ink, #1A1816)",
          }}
        >
          <div
            className="pane-error-card"
            style={{
              background: isDark
                ? "var(--panel, #222325)"
                : "var(--panel, #FBF9F3)",
              borderColor: hairStrong,
            }}
          >
            <div className="pane-error-title">{i18n.t("crash.paneTitle")}</div>
            <div
              className="pane-error-body"
              style={{
                color: isDark
                  ? "var(--muted, #9A958E)"
                  : "var(--muted, #7A756C)",
              }}
            >
              {i18n.t("crash.paneBody")}
            </div>
            <div className="pane-error-actions">
              <button
                type="button"
                className="pane-error-btn pane-error-btn--primary"
                onClick={this.handleRetry}
                style={{ borderColor: hairStrong }}
              >
                {i18n.t("crash.retry")}
              </button>
              {this.props.onDismiss && (
                <button
                  type="button"
                  className="pane-error-btn"
                  onClick={this.handleDismiss}
                  style={{ borderColor: hairStrong }}
                >
                  {i18n.t("common.close")}
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }

    return (
      <div
        role="alert"
        className={this.props.className}
        style={{
          position: "fixed",
          inset: 0,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 14,
          background: isDark
            ? "var(--reader, #1D1E1F)"
            : "var(--reader, #FBF9F3)",
          color: isDark ? "var(--ink, #EBE7E4)" : "var(--ink, #1A1816)",
          fontFamily:
            "var(--ui, -apple-system, BlinkMacSystemFont, sans-serif)",
          textAlign: "center",
          padding: 32,
        }}
      >
        <div style={{ fontSize: 16, fontWeight: 600 }}>
          {i18n.t("crash.title")}
        </div>
        <div
          style={{
            fontSize: 13,
            color: "var(--muted, #a8a39a)",
          }}
        >
          {i18n.t("crash.body")}
        </div>
        <button
          type="button"
          onClick={() => location.reload()}
          style={{
            marginTop: 6,
            padding: "7px 16px",
            fontSize: 13,
            borderRadius: 7,
            border: isDark
              ? "1px solid var(--hair-strong, rgba(246, 240, 238, 0.15))"
              : "1px solid var(--hair-strong, rgba(20, 18, 16, 0.14))",
            background: isDark
              ? "var(--hover, rgba(246, 240, 238, 0.05))"
              : "var(--hover, rgba(20, 18, 16, 0.04))",
            color: "inherit",
            cursor: "pointer",
          }}
        >
          {i18n.t("crash.reload")}
        </button>
      </div>
    );
  }
}
