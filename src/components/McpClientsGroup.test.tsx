// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { McpSetupStatus } from "../types";
import McpClientsGroup from "./McpClientsGroup";

const h = vi.hoisted(() => ({
  mcpGetStatus: vi.fn(),
  mcpConnectClient: vi.fn(),
  mcpGetConfigSnippet: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    mcpGetStatus: h.mcpGetStatus,
    mcpConnectClient: h.mcpConnectClient,
    mcpGetConfigSnippet: h.mcpGetConfigSnippet,
  };
});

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
        configuredCommand: "/usr/local/bin/papr",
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
        configuredCommand: null,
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
        configuredCommand: "/old/papr",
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
        configuredCommand: "/usr/local/bin/papr",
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
        configuredCommand: null,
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
        configuredCommand: null,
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
});
