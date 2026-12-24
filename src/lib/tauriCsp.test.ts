import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { describe, expect, it } from "vitest";

interface TauriConfig {
  app?: {
    security?: {
      csp?: string | null;
      devCsp?: string | null;
    };
  };
}

function parseCspDirectives(csp: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const rawDirective of csp.split(";")) {
    const trimmed = rawDirective.trim();
    if (!trimmed) continue;
    const [name, ...sources] = trimmed.split(/\s+/);
    directives.set(name.toLowerCase(), sources);
  }
  return directives;
}

// Vite's React plugin injects this inline module preamble into index.html in
// dev mode; devCsp allows exactly that script by hash while keeping
// `script-src` free of `'unsafe-inline'`.
const reactRefreshPreambleHash = `sha256-${createHash("sha256")
  .update(react.preambleCode.replace("__BASE__", "/"))
  .digest("base64")}`;

const repoRoot = resolve(import.meta.dirname, "../..");
const tauriConfPath = resolve(repoRoot, "src-tauri/tauri.conf.json");
const indexHtmlPath = resolve(repoRoot, "index.html");
const bootThemePath = resolve(repoRoot, "public/boot-theme.js");

describe("Tauri CSP security configuration", () => {
  const config: TauriConfig = JSON.parse(readFileSync(tauriConfPath, "utf8"));
  const csp = config.app?.security?.csp;
  const devCsp = config.app?.security?.devCsp;

  it("enables a non-empty strict production CSP in src-tauri/tauri.conf.json", () => {
    expect(typeof csp).toBe("string");
    expect((csp ?? "").trim().length).toBeGreaterThan(0);

    const directives = parseCspDirectives(csp ?? "");

    expect(directives.get("default-src")).toEqual(["'self'"]);
    expect(directives.get("script-src")).toEqual(["'self'"]);
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'self'"]);
    expect(directives.get("form-action")).toEqual(["'none'"]);

    // Never allow unsafe-eval anywhere, and never allow unsafe-inline in script-src.
    expect(csp).not.toContain("'unsafe-eval'");
    expect(directives.get("script-src")).not.toContain("'unsafe-inline'");
    expect(directives.get("script-src")).not.toContain("'unsafe-eval'");
  });

  it("preserves required desktop media, YouTube embed, and Tauri IPC origins", () => {
    const directives = parseCspDirectives(csp ?? "");

    expect(directives.get("style-src")).toEqual(
      expect.arrayContaining(["'self'", "'unsafe-inline'"]),
    );
    expect(directives.get("img-src")).toEqual(
      expect.arrayContaining(["'self'", "https:", "http:", "data:", "blob:"]),
    );
    expect(directives.get("media-src")).toEqual(
      expect.arrayContaining(["'self'", "https:", "http:", "blob:"]),
    );
    expect(directives.get("font-src")).toEqual(
      expect.arrayContaining(["'self'", "data:"]),
    );
    expect(directives.get("frame-src")).toEqual(
      expect.arrayContaining([
        "https://www.youtube-nocookie.com",
        "http://127.0.0.1:*",
        "http://localhost:*",
      ]),
    );
    expect(directives.get("connect-src")).toEqual(
      expect.arrayContaining([
        "'self'",
        "ipc:",
        "http://ipc.localhost",
        "http://127.0.0.1:*",
        "http://localhost:*",
      ]),
    );
  });

  it("keeps devCsp strict while allowing Vite HMR WebSocket origins", () => {
    expect(typeof devCsp).toBe("string");
    const directives = parseCspDirectives(devCsp ?? "");

    expect(directives.get("script-src")).toEqual([
      "'self'",
      `'${reactRefreshPreambleHash}'`,
    ]);
    expect(directives.get("script-src")).not.toContain("'unsafe-inline'");
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(devCsp).not.toContain("'unsafe-eval'");
    expect(directives.get("frame-src")).toEqual(
      expect.arrayContaining([
        "https://www.youtube-nocookie.com",
        "http://127.0.0.1:*",
        "http://localhost:*",
      ]),
    );
    expect(directives.get("connect-src")).toEqual(
      expect.arrayContaining([
        "ws://localhost:1430",
        "http://127.0.0.1:*",
        "http://localhost:*",
      ]),
    );
  });

  it("serves the boot theme script from a same-origin static file rather than inline JS", () => {
    const html = readFileSync(indexHtmlPath, "utf8");
    expect(html).toContain('<script src="/boot-theme.js"></script>');
    const scriptBlocks = Array.from(
      html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi),
    );
    expect(scriptBlocks.length).toBeGreaterThan(0);
    for (const [, body] of scriptBlocks) {
      expect(body.trim()).toBe("");
    }
    expect(existsSync(bootThemePath)).toBe(true);
  });
});
