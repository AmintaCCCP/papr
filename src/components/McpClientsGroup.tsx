import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { errorText } from "../lib/errors";
import type {
  McpClientId,
  McpClientStatus,
  McpHttpServerStatus,
  McpSetupStatus,
} from "../types";
import Icon from "./Icon";

const DEFAULT_MCP_HTTP_PORT = 14321;

const CLIENT_ORDER: McpClientId[] = [
  "claude-desktop",
  "cursor",
  "windsurf",
  "claude",
  "codex",
  "opencode",
];

function buildFallbackSnippet(cliPath: string | null, allowWrites: boolean) {
  return JSON.stringify(
    {
      mcpServers: {
        papr: {
          command: cliPath ?? "/path/to/papr",
          args: ["mcp", allowWrites ? "--allow-writes" : "--read-only"],
        },
      },
    },
    null,
    2,
  );
}

function buildHttpSnippet(url: string) {
  return JSON.stringify(
    {
      mcpServers: {
        papr: {
          type: "http",
          url,
        },
      },
    },
    null,
    2,
  );
}

export default function McpClientsGroup() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [allowWrites, setAllowWrites] = useState(false);
  // Until the user changes the global mode toggle, a connected client keeps
  // the access mode it was last configured with (Re-sync / Repair must not
  // silently flip read-only ↔ allow-writes).
  const [modeTouched, setModeTouched] = useState(false);
  const [jsonExpanded, setJsonExpanded] = useState(false);
  const [snippetTransport, setSnippetTransport] = useState<"stdio" | "http">(
    "stdio",
  );
  const [snippetTransportTouched, setSnippetTransportTouched] = useState(false);
  const [copied, setCopied] = useState(false);
  const [urlCopied, setUrlCopied] = useState(false);
  const [portInput, setPortInput] = useState(String(DEFAULT_MCP_HTTP_PORT));
  const [portTouched, setPortTouched] = useState(false);
  const [httpBusy, setHttpBusy] = useState(false);
  const [busyClient, setBusyClient] = useState<McpClientId | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: "success" | "error";
    message: string;
  } | null>(null);
  const copyTimer = useRef<number | null>(null);
  const urlCopyTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) {
        window.clearTimeout(copyTimer.current);
      }
      if (urlCopyTimer.current !== null) {
        window.clearTimeout(urlCopyTimer.current);
      }
    };
  }, []);

  const statusQ = useQuery({
    queryKey: ["mcp-status"],
    queryFn: api.mcpGetStatus,
  });

  const httpStatusQ = useQuery({
    queryKey: ["mcp-http-status"],
    queryFn: api.mcpHttpStatus,
  });

  const snippetQ = useQuery({
    queryKey: ["mcp-snippet", allowWrites],
    queryFn: () => api.mcpGetConfigSnippet(allowWrites),
  });

  const httpStatus = httpStatusQ.data;
  useEffect(() => {
    if (httpStatus && !portTouched) {
      setPortInput(String(httpStatus.port));
    }
  }, [httpStatus, portTouched]);
  // Restore the HTTP server's saved access mode until the user changes the
  // toggle (otherwise a relaunch shows Read-only while the server runs with
  // Allow writes).
  useEffect(() => {
    if (httpStatus && !modeTouched) {
      setAllowWrites(httpStatus.allowWrites);
    }
  }, [httpStatus, modeTouched]);

  const clientLabel = (id: McpClientId): string => {
    switch (id) {
      case "claude-desktop":
        return t("settings.integrations.mcp.clientClaudeDesktop");
      case "cursor":
        return t("settings.integrations.mcp.clientCursor");
      case "windsurf":
        return t("settings.integrations.mcp.clientWindsurf");
      case "claude":
        return t("settings.integrations.mcp.clientClaude");
      case "codex":
        return t("settings.integrations.mcp.clientCodex");
      case "opencode":
        return t("settings.integrations.mcp.clientOpenCode");
    }
  };

  const kindLabel = (client: McpClientStatus): string =>
    client.kind === "mcp-server"
      ? t("settings.integrations.mcp.kindMcpServer")
      : t("settings.integrations.mcp.kindSessionStartHook");

  const statusLabel = (client: McpClientStatus): string => {
    switch (client.status) {
      case "configured":
        return t("settings.integrations.mcp.statusConfigured");
      case "needs-update":
        return t("settings.integrations.mcp.statusNeedsUpdate");
      case "not-configured":
        return t("settings.integrations.mcp.statusNotConfigured");
      case "not-installed":
        return t("settings.integrations.mcp.statusNotInstalled");
    }
  };

  const actionLabel = (client: McpClientStatus): string => {
    if (busyClient === client.id) {
      return t("settings.integrations.mcp.actionWorking");
    }
    switch (client.status) {
      case "configured":
        return t("settings.integrations.mcp.actionResync");
      case "needs-update":
        return t("settings.integrations.mcp.actionRepair");
      case "not-configured":
      case "not-installed":
        return t("settings.integrations.mcp.actionConnect");
    }
  };

  const handleConnect = async (client: McpClientStatus) => {
    setBusyClient(client.id);
    setFeedback(null);
    try {
      const writes =
        modeTouched || client.accessMode === null
          ? allowWrites
          : client.accessMode === "allow-writes";
      const res = await api.mcpConnectClient(client.id, writes);
      qc.setQueryData<McpSetupStatus>(["mcp-status"], res.status);
      const name = clientLabel(client.id);
      const message =
        client.kind === "mcp-server"
          ? t("settings.integrations.mcp.connectedMcp", {
              client: name,
              path: res.configPath,
            })
          : t("settings.integrations.mcp.connectedHook", {
              client: name,
              path: res.configPath,
            });
      setFeedback({ kind: "success", message });
    } catch (err) {
      setFeedback({ kind: "error", message: errorText(err) });
    } finally {
      setBusyClient(null);
    }
  };

  const status = statusQ.data;
  const cliDetected = status?.cliDetected ?? false;
  const cliPath = status?.cliPath ?? null;
  const httpRunning = httpStatus?.running ?? false;
  const httpLastError = !httpRunning ? (httpStatus?.lastError ?? null) : null;

  useEffect(() => {
    if (
      !snippetTransportTouched &&
      status &&
      !status.cliDetected &&
      httpRunning
    ) {
      setSnippetTransport("http");
    }
  }, [snippetTransportTouched, status, httpRunning]);
  const parsedPort = Number.parseInt(portInput, 10);
  const previewPort =
    Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
      ? parsedPort
      : (httpStatus?.port ?? DEFAULT_MCP_HTTP_PORT);
  const httpEndpointUrl =
    httpRunning && httpStatus?.url
      ? httpStatus.url
      : `http://127.0.0.1:${previewPort}/mcp`;
  const stdioSnippetText =
    snippetQ.data ?? buildFallbackSnippet(cliPath, allowWrites);
  const snippetText =
    snippetTransport === "http"
      ? buildHttpSnippet(httpEndpointUrl)
      : stdioSnippetText;

  const handleSelectMode = async (writes: boolean) => {
    setAllowWrites(writes);
    setModeTouched(true);
    if (!httpRunning) return;
    // A running HTTP server snapshots its access mode; restart it on the same
    // port so the new choice takes effect (and is persisted).
    setFeedback(null);
    setHttpBusy(true);
    try {
      const next = await api.mcpHttpStart(
        httpStatus?.port ?? previewPort,
        writes,
      );
      qc.setQueryData<McpHttpServerStatus>(["mcp-http-status"], next);
      void qc.invalidateQueries({ queryKey: ["mcp-status"] });
    } catch (err) {
      setFeedback({ kind: "error", message: errorText(err) });
      void qc.invalidateQueries({ queryKey: ["mcp-http-status"] });
    } finally {
      setHttpBusy(false);
    }
  };

  const clients = status?.clients ?? [];
  const orderedClients =
    clients.length > 0
      ? [...clients].sort(
          (a, b) => CLIENT_ORDER.indexOf(a.id) - CLIENT_ORDER.indexOf(b.id),
        )
      : [];

  const handleToggleHttpServer = async () => {
    setFeedback(null);
    if (httpRunning) {
      setHttpBusy(true);
      try {
        const next = await api.mcpHttpStop();
        qc.setQueryData<McpHttpServerStatus>(["mcp-http-status"], next);
        void qc.invalidateQueries({ queryKey: ["mcp-status"] });
      } catch (err) {
        setFeedback({ kind: "error", message: errorText(err) });
      } finally {
        setHttpBusy(false);
      }
      return;
    }

    const port = Number.parseInt(portInput, 10);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      setFeedback({
        kind: "error",
        message: t("settings.integrations.mcp.httpInvalidPort"),
      });
      return;
    }

    setHttpBusy(true);
    try {
      const next = await api.mcpHttpStart(port, allowWrites);
      qc.setQueryData<McpHttpServerStatus>(["mcp-http-status"], next);
      setPortInput(String(next.port));
      setPortTouched(false);
      void qc.invalidateQueries({ queryKey: ["mcp-status"] });
    } catch (err) {
      const msg = errorText(err);
      qc.setQueryData<McpHttpServerStatus | undefined>(
        ["mcp-http-status"],
        (prev) => (prev ? { ...prev, running: false, lastError: msg } : prev),
      );
      void qc.invalidateQueries({ queryKey: ["mcp-http-status"] });
    } finally {
      setHttpBusy(false);
    }
  };

  const handleCopyHttpUrl = async () => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error(t("settings.integrations.mcp.copyFailed"));
      }
      await navigator.clipboard.writeText(httpEndpointUrl);
      setUrlCopied(true);
      if (urlCopyTimer.current !== null) {
        window.clearTimeout(urlCopyTimer.current);
      }
      urlCopyTimer.current = window.setTimeout(() => setUrlCopied(false), 1600);
    } catch (err) {
      setFeedback({ kind: "error", message: errorText(err) });
    }
  };

  const handleCopyJson = async () => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error(t("settings.integrations.mcp.copyFailed"));
      }
      await navigator.clipboard.writeText(snippetText);
      setCopied(true);
      if (copyTimer.current !== null) {
        window.clearTimeout(copyTimer.current);
      }
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch (err) {
      setFeedback({ kind: "error", message: errorText(err) });
    }
  };

  return (
    <div className="settings-group mcp-section">
      <div className="mcp-section-head">
        <div>
          <h3 className="settings-group-title">
            {t("settings.integrations.mcp.title")}
          </h3>
          <p className="settings-group-desc">
            {t("settings.integrations.mcp.desc")}
          </p>
        </div>
        <button
          type="button"
          className="icon-btn"
          title={t("settings.integrations.mcp.refresh")}
          aria-label={t("settings.integrations.mcp.refresh")}
          onClick={() => {
            void qc.invalidateQueries({ queryKey: ["mcp-status"] });
            void qc.invalidateQueries({ queryKey: ["mcp-http-status"] });
            void qc.invalidateQueries({ queryKey: ["mcp-snippet"] });
          }}
        >
          <Icon name="refresh" size={14} />
        </button>
      </div>

      {/* Top utility bar: CLI detection + Read-only / Allow writes toggle */}
      <div className="mcp-utility-bar">
        <div className="mcp-cli-status">
          {statusQ.isLoading ? (
            <span className="mcp-cli-path">
              {t("settings.integrations.mcp.loading")}
            </span>
          ) : statusQ.isError && !statusQ.data ? (
            <div className="mcp-cli-missing" role="alert">
              <div className="mcp-cli-missing-title">
                <span className="mcp-dot warn" aria-hidden="true" />
                <span>{t("settings.integrations.mcp.statusLoadFailed")}</span>
              </div>
              <p className="mcp-cli-missing-desc">{errorText(statusQ.error)}</p>
            </div>
          ) : cliDetected && cliPath ? (
            <>
              <span className="mcp-dot ok" aria-hidden="true" />
              <span className="mcp-cli-path" title={cliPath}>
                {t("settings.integrations.mcp.cliDetected", { path: cliPath })}
              </span>
            </>
          ) : (
            <div className="mcp-cli-missing">
              <div className="mcp-cli-missing-title">
                <span className="mcp-dot warn" aria-hidden="true" />
                <span>{t("settings.integrations.mcp.cliMissingTitle")}</span>
              </div>
              <p className="mcp-cli-missing-desc">
                {t("settings.integrations.mcp.cliMissingDesc")}
              </p>
            </div>
          )}
        </div>

        <fieldset
          className="s-seg mcp-mode-seg"
          aria-label={t("settings.integrations.mcp.modeLabel")}
        >
          <button
            type="button"
            className={!allowWrites ? "on" : undefined}
            aria-pressed={!allowWrites}
            onClick={() => {
              void handleSelectMode(false);
            }}
          >
            {t("settings.integrations.mcp.modeReadOnly")}
          </button>
          <button
            type="button"
            className={allowWrites ? "on" : undefined}
            aria-pressed={allowWrites}
            onClick={() => {
              void handleSelectMode(true);
            }}
          >
            {t("settings.integrations.mcp.modeAllowWrites")}
          </button>
        </fieldset>
      </div>

      {feedback && (
        <div
          className={`mcp-feedback ${feedback.kind}`}
          role={feedback.kind === "error" ? "alert" : "status"}
        >
          <Icon
            name={feedback.kind === "error" ? "alert" : "check"}
            size={14}
          />
          <span>{feedback.message}</span>
        </div>
      )}

      {/* Local Streamable HTTP MCP server card */}
      <div className="mcp-http-card" data-testid="mcp-http-card">
        <div className="mcp-http-head">
          <div className="mcp-http-info">
            <div className="mcp-http-title-row">
              <span className="mcp-http-title">
                {t("settings.integrations.mcp.httpTitle")}
              </span>
              <span
                className={`mcp-badge ${httpRunning ? "configured" : "not-configured"}`}
              >
                {httpRunning && (
                  <span className="mcp-badge-dot" aria-hidden="true" />
                )}
                {httpRunning
                  ? `${t("settings.integrations.mcp.httpStatusRunning")} · ${
                      httpStatus?.allowWrites
                        ? t("settings.integrations.mcp.modeAllowWrites")
                        : t("settings.integrations.mcp.modeReadOnly")
                    }`
                  : t("settings.integrations.mcp.httpStatusStopped")}
              </span>
            </div>
            <p className="mcp-http-desc">
              {t("settings.integrations.mcp.httpDesc")}
            </p>
          </div>

          <div className="mcp-http-controls">
            <label className="mcp-http-port-label">
              <span>{t("settings.integrations.mcp.httpPort")}</span>
              <input
                className="modal-input mcp-http-port-input"
                type="number"
                min={1024}
                max={65535}
                disabled={httpRunning || httpBusy}
                value={portInput}
                onChange={(e) => {
                  setPortInput(e.target.value);
                  setPortTouched(true);
                }}
              />
            </label>
            <button
              type="button"
              className={httpRunning ? "s-btn" : "s-btn primary"}
              disabled={httpBusy}
              onClick={() => void handleToggleHttpServer()}
            >
              {httpBusy
                ? httpRunning
                  ? t("settings.integrations.mcp.httpStopping")
                  : t("settings.integrations.mcp.httpStarting")
                : httpRunning
                  ? t("settings.integrations.mcp.httpStop")
                  : t("settings.integrations.mcp.httpStart")}
            </button>
          </div>
        </div>

        {httpRunning && (
          <div className="mcp-http-url-row">
            <span
              className="mcp-http-url"
              title={t("settings.integrations.mcp.httpEndpointLabel")}
            >
              {httpEndpointUrl}
            </span>
            <button
              type="button"
              className="s-btn"
              onClick={() => void handleCopyHttpUrl()}
            >
              <Icon name={urlCopied ? "check" : "copy"} size={13} />
              <span>
                {urlCopied
                  ? t("settings.integrations.mcp.copied")
                  : t("settings.integrations.mcp.httpCopyUrl")}
              </span>
            </button>
          </div>
        )}

        {httpLastError && (
          <div
            className="mcp-feedback error mcp-http-error"
            role="alert"
            data-testid="mcp-http-error"
          >
            <Icon name="alert" size={14} />
            <div className="mcp-http-error-body">
              <span>{httpLastError}</span>
              <span className="mcp-http-error-hint">
                {t("settings.integrations.mcp.httpErrorHint")}
              </span>
            </div>
          </div>
        )}
      </div>

      {/* Bordered list of 6 AI clients */}
      <div className="mcp-client-list">
        {orderedClients.map((client) => {
          const isNotInstalled = client.status === "not-installed";
          const isPrimary = client.status === "not-configured";
          const canConnect =
            client.kind === "mcp-server"
              ? cliDetected || httpRunning
              : cliDetected;
          const disabled = !canConnect || isNotInstalled || busyClient !== null;
          const transportLabel =
            client.transport === "http"
              ? t("settings.integrations.mcp.snippetHttp")
              : client.transport === "stdio"
                ? t("settings.integrations.mcp.snippetStdio")
                : null;
          const accessModeLabel = client.accessMode
            ? client.accessMode === "allow-writes"
              ? t("settings.integrations.mcp.modeAllowWrites")
              : t("settings.integrations.mcp.modeReadOnly")
            : null;
          const metaText = [
            kindLabel(client),
            transportLabel,
            accessModeLabel,
            client.configPath,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <div
              key={client.id}
              className={`mcp-client-row${isNotInstalled ? " muted" : ""}`}
              data-client-id={client.id}
            >
              <div className="mcp-client-info">
                <div className="mcp-client-name">{clientLabel(client.id)}</div>
                <div className="mcp-client-meta" title={metaText}>
                  {metaText}
                </div>
                {client.configError && (
                  <div className="mcp-client-error">{client.configError}</div>
                )}
              </div>

              <div className="mcp-client-actions">
                <span className={`mcp-badge ${client.status}`}>
                  {(client.status === "configured" ||
                    client.status === "needs-update") && (
                    <span className="mcp-badge-dot" aria-hidden="true" />
                  )}
                  {statusLabel(client)}
                </span>
                <button
                  type="button"
                  className={isPrimary && !disabled ? "s-btn primary" : "s-btn"}
                  disabled={disabled}
                  onClick={() => void handleConnect(client)}
                >
                  {actionLabel(client)}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Collapsible footer: Copy JSON config */}
      <div className="mcp-json-panel">
        <button
          type="button"
          className="mcp-json-toggle"
          aria-expanded={jsonExpanded}
          onClick={() => setJsonExpanded((v) => !v)}
        >
          <span className="mcp-json-toggle-left">
            <Icon
              name={jsonExpanded ? "chevron-down" : "chevron-right"}
              size={14}
            />
            <span>{t("settings.integrations.mcp.copyConfigTitle")}</span>
          </span>
          <span className="mcp-json-key">mcpServers.papr</span>
        </button>

        {jsonExpanded && (
          <div className="mcp-json-body">
            <div className="mcp-json-toolbar">
              <fieldset
                className="s-seg mcp-json-transport-seg"
                aria-label={t(
                  "settings.integrations.mcp.snippetTransportLabel",
                )}
              >
                <button
                  type="button"
                  className={snippetTransport === "stdio" ? "on" : undefined}
                  aria-pressed={snippetTransport === "stdio"}
                  onClick={() => {
                    setSnippetTransportTouched(true);
                    setSnippetTransport("stdio");
                  }}
                >
                  {t("settings.integrations.mcp.snippetStdio")}
                </button>
                <button
                  type="button"
                  className={snippetTransport === "http" ? "on" : undefined}
                  aria-pressed={snippetTransport === "http"}
                  onClick={() => {
                    setSnippetTransportTouched(true);
                    setSnippetTransport("http");
                  }}
                >
                  {t("settings.integrations.mcp.snippetHttp")}
                </button>
              </fieldset>
            </div>
            {snippetTransport === "stdio" &&
            snippetQ.isError &&
            !snippetQ.data ? (
              <div className="mcp-feedback error" role="alert">
                <Icon name="alert" size={14} />
                <span>
                  {t("settings.integrations.mcp.snippetLoadFailed")} —{" "}
                  {errorText(snippetQ.error)}
                </span>
              </div>
            ) : (
              <div className="mcp-json-code-wrap">
                <button
                  type="button"
                  className="s-btn mcp-copy-btn"
                  onClick={() => void handleCopyJson()}
                >
                  <Icon name={copied ? "check" : "copy"} size={13} />
                  <span>
                    {copied
                      ? t("settings.integrations.mcp.copied")
                      : t("settings.integrations.mcp.copyJson")}
                  </span>
                </button>
                <pre className="mcp-json-pre">{snippetText}</pre>
              </div>
            )}
            <p className="mcp-restart-note">
              {snippetTransport === "http"
                ? t("settings.integrations.mcp.httpNote")
                : t("settings.integrations.mcp.restartNote")}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
