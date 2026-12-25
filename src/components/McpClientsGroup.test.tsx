// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { McpHttpServerStatus, McpSetupStatus } from "../types";
import McpClientsGroup from "./McpClientsGroup";

const h = vi.hoisted(() => ({
  mcpGetStatus: vi.fn(),
  mcpConnectClient: vi.fn(),
  mcpGetConfigSnippet: vi.fn(),
  mcpHttpStatus: vi.fn(),
  mcpHttpStart: vi.fn(),
  mcpHttpStop: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    mcpGetStatus: h.mcpGetStatus,
    mcpConnectClient: h.mcpConnectClient,
    mcpGetConfigSnippet: h.mcpGetConfigSnippet,
    mcpHttpStatus: h.mcpHttpStatus,
    mcpHttpStart: h.mcpHttpStart,
    mcpHttpStop: h.mcpHttpStop,
  };
});

function makeHttpStatus(
  overrides?: Partial<McpHttpServerStatus>,
): McpHttpServerStatus {
  return {
    running: false,
    host: "127.0.0.1",
    port: 14321,
    url: "http://127.0.0.1:14321/mcp",
    allowWrites: false,
    lastError: null,
    ...overrides,
  };
}

function makeStatus(overrides?: Partial<McpSetupStatus>): McpSetupStatus {
  return {
    cliDetected: true,
    cliPath: "/usr/local/bin/papr",
    clients: [
      {
        id: "claude-desktop",
        kind: "mcp-server",
        configPath:
          "~/Library/Application Support/Claude/claude_desktop_config.json",
        installed: true,
        configured: true,
        binaryValid: true,
        needsUpdate: false,
        status: "configured",
        accessMode: "read-only",
        transport: "stdio",
        configuredCommand: "/usr/local/bin/papr",
        configuredUrl: null,
        configError: null,
      },
      {
        id: "cursor",
        kind: "mcp-server",
        configPath: "~/.cursor/mcp.json",
        installed: true,
        configured: false,
        binaryValid: false,
        needsUpdate: false,
        status: "not-configured",
        accessMode: null,
        transport: null,
        configuredCommand: null,
        configuredUrl: null,
        configError: null,
      },
      {
        id: "windsurf",
        kind: "mcp-server",
        configPath: "~/.codeium/windsurf/mcp_config.json",
        installed: true,
        configured: true,
        binaryValid: false,
        needsUpdate: true,
        status: "needs-update",
        accessMode: "read-only",
        transport: "stdio",
        configuredCommand: "/old/papr",
        configuredUrl: null,
        configError: null,
      },
      {
        id: "claude",
        kind: "session-start-hook",
        configPath: "~/.claude/settings.json",
        installed: true,
        configured: true,
        binaryValid: true,
        needsUpdate: false,
        status: "configured",
        accessMode: null,
        transport: null,
        configuredCommand: "/usr/local/bin/papr",
        configuredUrl: null,
        configError: null,
      },
      {
        id: "codex",
        kind: "session-start-hook",
        configPath: "~/.codex/hooks.json",
        installed: true,
        configured: false,
        binaryValid: false,
        needsUpdate: false,
        status: "not-configured",
        accessMode: null,
        transport: null,
        configuredCommand: null,
        configuredUrl: null,
        configError: null,
      },
      {
        id: "opencode",
        kind: "session-start-hook",
        configPath: "~/.config/opencode/plugin/papr.js",
        installed: false,
        configured: false,
        binaryValid: false,
        needsUpdate: false,
        status: "not-installed",
        accessMode: null,
        transport: null,
        configuredCommand: null,
        configuredUrl: null,
        configError: null,
      },
    ],
    ...overrides,
  };
}

function renderGroup() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <McpClientsGroup />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  h.mcpGetStatus.mockReset().mockResolvedValue(makeStatus());
  h.mcpConnectClient.mockReset();
  h.mcpHttpStatus.mockReset().mockResolvedValue(makeHttpStatus());
  h.mcpHttpStart.mockReset();
  h.mcpHttpStop.mockReset();
  h.mcpGetConfigSnippet
    .mockReset()
    .mockImplementation(async (allowWrites: boolean) =>
      JSON.stringify(
        {
          mcpServers: {
            papr: {
              command: "/usr/local/bin/papr",
              args: ["mcp", allowWrites ? "--allow-writes" : "--read-only"],
            },
          },
        },
        null,
        2,
      ),
    );
});

afterEach(() => {
  cleanup();
});

describe("McpClientsGroup", () => {
  it("renders all six clients with status badges and contextual actions", async () => {
    const { container, getByText } = renderGroup();
    await waitFor(() => {
      expect(getByText("Claude Desktop")).toBeTruthy();
    });

    expect(getByText("papr CLI detected · /usr/local/bin/papr")).toBeTruthy();
    expect(getByText("Cursor")).toBeTruthy();
    expect(getByText("Windsurf")).toBeTruthy();
    expect(getByText("Claude Code")).toBeTruthy();
    expect(getByText("Codex")).toBeTruthy();
    expect(getByText("OpenCode")).toBeTruthy();

    const rows = container.querySelectorAll(".mcp-client-row");
    expect(rows.length).toBe(6);

    const openCodeRow = container.querySelector('[data-client-id="opencode"]');
    const openCodeBtn = openCodeRow?.querySelector("button");
    expect(openCodeBtn?.disabled).toBe(true);

    const windsurfRow = container.querySelector('[data-client-id="windsurf"]');
    expect(windsurfRow?.textContent).toContain("Needs update");
    expect(windsurfRow?.querySelector("button")?.textContent).toBe("Repair");
  });

  it("connects Cursor and updates status with restart confirmation", async () => {
    const updated = makeStatus();
    updated.clients = updated.clients.map((c) =>
      c.id === "cursor"
        ? {
            ...c,
            configured: true,
            binaryValid: true,
            status: "configured",
            accessMode: "read-only",
          }
        : c,
    );
    h.mcpConnectClient.mockResolvedValue({
      action: "installed",
      configPath: "~/.cursor/mcp.json",
      detail: "installed → ~/.cursor/mcp.json",
      status: updated,
    });

    const { container, getByRole } = renderGroup();
    await waitFor(() => {
      expect(
        container.querySelector('[data-client-id="cursor"] button'),
      ).toBeTruthy();
    });

    fireEvent.click(
      container.querySelector('[data-client-id="cursor"] button')!,
    );

    await waitFor(() => {
      expect(h.mcpConnectClient).toHaveBeenCalledWith("cursor", false);
      expect(getByRole("status").textContent).toContain("Cursor");
      expect(getByRole("status").textContent).toContain("~/.cursor/mcp.json");
    });

    expect(
      container.querySelector('[data-client-id="cursor"]')?.textContent,
    ).toContain("Configured");
  });

  it("keeps a client's existing access mode on Re-sync unless the mode toggle is changed", async () => {
    const status = makeStatus();
    status.clients = status.clients.map((c) =>
      c.id === "claude-desktop"
        ? { ...c, accessMode: "allow-writes" as const }
        : c,
    );
    h.mcpGetStatus.mockResolvedValue(status);
    h.mcpConnectClient.mockResolvedValue({
      action: "updated",
      configPath:
        "~/Library/Application Support/Claude/claude_desktop_config.json",
      detail: "updated",
      status,
    });

    const { container, getByText } = renderGroup();
    await waitFor(() => {
      expect(
        container.querySelector('[data-client-id="claude-desktop"] button'),
      ).toBeTruthy();
    });

    // The global toggle defaults to Read-only, but Re-sync must preserve the
    // client's existing allow-writes mode.
    fireEvent.click(
      container.querySelector('[data-client-id="claude-desktop"] button')!,
    );
    await waitFor(() => {
      expect(h.mcpConnectClient).toHaveBeenCalledWith("claude-desktop", true);
    });

    h.mcpConnectClient.mockClear();
    fireEvent.click(getByText("Allow writes"));
    fireEvent.click(
      container.querySelector('[data-client-id="windsurf"] button')!,
    );
    await waitFor(() => {
      expect(h.mcpConnectClient).toHaveBeenCalledWith("windsurf", true);
    });
  });

  it("switches Read-only to Allow writes, updates JSON snippet, and copies to clipboard", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { getByText } = renderGroup();
    await waitFor(() => {
      expect(getByText("Copy JSON config")).toBeTruthy();
    });

    fireEvent.click(getByText("Copy JSON config"));
    await waitFor(() => {
      expect(getByText(/"--read-only"/)).toBeTruthy();
    });

    fireEvent.click(getByText("Allow writes"));
    await waitFor(() => {
      expect(h.mcpGetConfigSnippet).toHaveBeenCalledWith(true);
      expect(getByText(/"--allow-writes"/)).toBeTruthy();
    });

    fireEvent.click(getByText("Copy JSON"));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0]?.[0]).toContain('"--allow-writes"');
      expect(getByText("Copied")).toBeTruthy();
    });
  });

  it("shows calm notice, disables Connect buttons, and keeps placeholder JSON when CLI is missing", async () => {
    h.mcpGetStatus.mockResolvedValue(
      makeStatus({ cliDetected: false, cliPath: null }),
    );
    h.mcpGetConfigSnippet.mockResolvedValue(
      JSON.stringify(
        {
          mcpServers: {
            papr: {
              command: "/path/to/papr",
              args: ["mcp", "--read-only"],
            },
          },
        },
        null,
        2,
      ),
    );

    const { container, getByText } = renderGroup();
    await waitFor(() => {
      expect(getByText("papr CLI not found")).toBeTruthy();
    });

    const buttons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".mcp-client-row button"),
    );
    expect(buttons.length).toBe(6);
    expect(buttons.every((b) => b.disabled)).toBe(true);

    fireEvent.click(getByText("Copy JSON config"));
    await waitFor(() => {
      expect(getByText(/\/path\/to\/papr/)).toBeTruthy();
    });
  });

  it("displays inline error without overwriting when backend rejects invalid JSON", async () => {
    h.mcpConnectClient.mockRejectedValue({
      code: "other",
      detail: "~/.cursor/mcp.json is not valid JSON: expected value",
    });

    const { container, getByRole } = renderGroup();
    await waitFor(() => {
      expect(
        container.querySelector('[data-client-id="cursor"] button'),
      ).toBeTruthy();
    });

    fireEvent.click(
      container.querySelector('[data-client-id="cursor"] button')!,
    );

    await waitFor(() => {
      expect(getByRole("alert").textContent).toContain("is not valid JSON");
    });
  });

  it("starts and stops the local MCP HTTP server and copies the endpoint URL", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    h.mcpHttpStart.mockResolvedValue(
      makeHttpStatus({
        running: true,
        port: 14325,
        url: "http://127.0.0.1:14325/mcp",
        allowWrites: true,
      }),
    );
    h.mcpHttpStop.mockResolvedValue(
      makeHttpStatus({
        running: false,
        port: 14325,
        url: "http://127.0.0.1:14325/mcp",
        allowWrites: true,
      }),
    );

    const { getByText, getByLabelText } = renderGroup();
    await waitFor(() => {
      expect(getByText("Start server")).toBeTruthy();
    });

    const portInput = getByLabelText("Port") as HTMLInputElement;
    fireEvent.change(portInput, { target: { value: "14325" } });
    fireEvent.click(getByText("Allow writes"));
    fireEvent.click(getByText("Start server"));

    await waitFor(() => {
      expect(h.mcpHttpStart).toHaveBeenCalledWith(14325, true);
      expect(getByText("http://127.0.0.1:14325/mcp")).toBeTruthy();
      expect(getByText("Running · Allow writes")).toBeTruthy();
    });

    fireEvent.click(getByText("Copy URL"));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("http://127.0.0.1:14325/mcp");
    });

    fireEvent.click(getByText("Stop"));
    await waitFor(() => {
      expect(h.mcpHttpStop).toHaveBeenCalledTimes(1);
      expect(getByText("Stopped")).toBeTruthy();
    });
  });

  it("switches Copy JSON config to HTTP snippet and copies it", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    h.mcpHttpStatus.mockResolvedValue(
      makeHttpStatus({
        running: true,
        port: 14321,
        url: "http://127.0.0.1:14321/mcp",
      }),
    );

    const { getByText } = renderGroup();
    await waitFor(() => {
      expect(getByText("Copy JSON config")).toBeTruthy();
    });

    fireEvent.click(getByText("Copy JSON config"));
    fireEvent.click(getByText("HTTP"));

    await waitFor(() => {
      expect(getByText(/"type": "http"/)).toBeTruthy();
      expect(getByText(/"url": "http:\/\/127.0.0.1:14321\/mcp"/)).toBeTruthy();
    });

    fireEvent.click(getByText("Copy JSON"));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0]?.[0]).toContain(
        '"url": "http://127.0.0.1:14321/mcp"',
      );
    });
  });

  it("enables MCP server Connect buttons and defaults snippet to HTTP when CLI is missing but HTTP server runs", async () => {
    const status = makeStatus({ cliDetected: false, cliPath: null });
    status.clients = status.clients.map((c) =>
      c.id === "claude-desktop"
        ? {
            ...c,
            transport: "http" as const,
            configuredCommand: null,
            configuredUrl: "http://127.0.0.1:14321/mcp",
            accessMode: "allow-writes" as const,
          }
        : c,
    );
    h.mcpGetStatus.mockResolvedValue(status);
    h.mcpHttpStatus.mockResolvedValue(
      makeHttpStatus({
        running: true,
        port: 14321,
        url: "http://127.0.0.1:14321/mcp",
        allowWrites: true,
      }),
    );

    const { container, getByText } = renderGroup();
    await waitFor(() => {
      expect(getByText("Running · Allow writes")).toBeTruthy();
    });

    const btn = (id: string) =>
      container.querySelector<HTMLButtonElement>(
        `[data-client-id="${id}"] button`,
      );
    // MCP server clients are enabled when local HTTP runs, even without CLI.
    expect(btn("claude-desktop")?.disabled).toBe(false);
    expect(btn("cursor")?.disabled).toBe(false);
    expect(btn("windsurf")?.disabled).toBe(false);

    // SessionStart hook clients remain gated on CLI detection.
    expect(btn("claude")?.disabled).toBe(true);
    expect(btn("codex")?.disabled).toBe(true);
    expect(btn("opencode")?.disabled).toBe(true);

    // Configured HTTP row displays transport and derived permission mode.
    const claudeDesktopMeta = container.querySelector(
      '[data-client-id="claude-desktop"] .mcp-client-meta',
    );
    expect(claudeDesktopMeta?.textContent).toContain("HTTP");
    expect(claudeDesktopMeta?.textContent).toContain("Allow writes");

    // Manual JSON snippet defaults to HTTP without clicking the HTTP tab.
    fireEvent.click(getByText("Copy JSON config"));
    await waitFor(() => {
      expect(getByText(/"type": "http"/)).toBeTruthy();
      expect(getByText(/"url": "http:\/\/127.0.0.1:14321\/mcp"/)).toBeTruthy();
    });
  });

  it("displays inline HTTP startup error when port is in use and clears it after starting on a free port", async () => {
    h.mcpHttpStatus.mockResolvedValue(
      makeHttpStatus({
        running: false,
        port: 14321,
        url: "http://127.0.0.1:14321/mcp",
        lastError: "failed to bind 127.0.0.1:14321: Address already in use",
      }),
    );
    h.mcpHttpStart.mockResolvedValue(
      makeHttpStatus({
        running: true,
        port: 14329,
        url: "http://127.0.0.1:14329/mcp",
        lastError: null,
      }),
    );

    const { getByLabelText, getByTestId, getByText, queryByTestId } =
      renderGroup();
    await waitFor(() => {
      expect(getByTestId("mcp-http-error").textContent).toContain(
        "Address already in use",
      );
    });
    expect(getByTestId("mcp-http-error").textContent).toContain(
      "Choose another port and click Start server.",
    );

    const initialStatusCalls = h.mcpGetStatus.mock.calls.length;
    fireEvent.change(getByLabelText("Port"), { target: { value: "14329" } });
    fireEvent.click(getByText("Start server"));

    await waitFor(() => {
      expect(queryByTestId("mcp-http-error")).toBeNull();
      expect(getByText("http://127.0.0.1:14329/mcp")).toBeTruthy();
      expect(h.mcpGetStatus.mock.calls.length).toBeGreaterThan(
        initialStatusCalls,
      );
    });
  });

  it("surfaces HTTP errors inline even while another server keeps running", async () => {
    h.mcpHttpStatus.mockResolvedValue(
      makeHttpStatus({
        running: true,
        port: 14321,
        url: "http://127.0.0.1:14321/mcp",
        lastError: "failed to bind 127.0.0.1:14329: Address already in use",
      }),
    );

    const { getByTestId, getByText } = renderGroup();
    await waitFor(() => {
      expect(getByText("Running · Read-only")).toBeTruthy();
      expect(getByTestId("mcp-http-error").textContent).toContain(
        "Address already in use",
      );
    });
  });

  it("shows localized error feedback when starting the MCP HTTP server fails", async () => {
    await i18n.changeLanguage("zh");
    h.mcpHttpStart.mockRejectedValue({
      code: "mcpHttpBindFailed",
      detail: "Address already in use",
    });

    const { getByRole, getByText } = renderGroup();
    await waitFor(() => {
      expect(
        getByText(i18n.t("settings.integrations.mcp.httpStart")),
      ).toBeTruthy();
    });

    fireEvent.click(getByText(i18n.t("settings.integrations.mcp.httpStart")));

    await waitFor(() => {
      expect(getByRole("alert").textContent).toContain(
        i18n.t("error.mcpHttpBindFailed", { detail: "Address already in use" }),
      );
    });
  });

  it("localizes structured httpLastError and client.configError via persistedErrorText", async () => {
    await i18n.changeLanguage("zh");
    const status = makeStatus();
    status.clients = status.clients.map((c) =>
      c.id === "cursor"
        ? { ...c, configError: "mcpConfigInvalidJson: expected value" }
        : c,
    );
    h.mcpGetStatus.mockResolvedValue(status);
    h.mcpHttpStatus.mockResolvedValue(
      makeHttpStatus({
        lastError: "mcpHttpBindFailed: port 14321 in use",
      }),
    );

    const { container, getByTestId } = renderGroup();
    await waitFor(() => {
      expect(getByTestId("mcp-http-error").textContent).toContain(
        i18n.t("error.mcpHttpBindFailed", { detail: "port 14321 in use" }),
      );
      expect(
        container.querySelector('[data-client-id="cursor"] .mcp-client-error')
          ?.textContent,
      ).toBe(
        i18n.t("error.mcpConfigInvalidJson", { detail: "expected value" }),
      );
    });
  });
});
