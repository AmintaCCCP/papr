// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";

const { setSettingSpy } = vi.hoisted(() => ({
  setSettingSpy: vi.fn(async (_key: string, _value: string) => {}),
}));

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    setSetting: (key: string, value: string) => setSettingSpy(key, value),
  };
});

import {
  READER_BOUNDS,
  READER_DEFAULTS,
  resolveReaderFontStack,
  sanitizeCustomFont,
  useUi,
} from "./store";

describe("reader typography store", () => {
  beforeEach(() => {
    localStorage.clear();
    setSettingSpy.mockClear();
    useUi.getState().resetReaderTypography();
    setSettingSpy.mockClear();
  });

  it("sanitizes custom font names and resolves fallback stacks safely", () => {
    expect(sanitizeCustomFont(`  Georgia; } body { color: red;  `)).toBe(
      "Georgia body color: red",
    );
    expect(sanitizeCustomFont(`"PingFang SC"`)).toBe("PingFang SC");
    expect(resolveReaderFontStack("custom", "")).toBe("var(--serif)");
    expect(resolveReaderFontStack("custom", ";;;")).toBe("var(--serif)");
    expect(
      resolveReaderFontStack("custom", "Iowan Old Style, PingFang SC"),
    ).toBe(`"Iowan Old Style", "PingFang SC", var(--serif)`);
    expect(
      resolveReaderFontStack(
        "custom",
        "Georgia, georgia, -apple-system, sans-serif",
      ),
    ).toBe(`"Georgia", -apple-system, sans-serif, var(--serif)`);
    expect(resolveReaderFontStack("mono", "Ignored")).toBe("var(--mono)");
  });

  it("clamps all typography sliders within READER_BOUNDS and persists to localStorage", () => {
    useUi.getState().setReader({
      readerSize: 99,
      readerLeading: 50,
      readerWidth: 1200,
      readerParagraphGap: 10,
      readerLetterSpacing: 500,
    });

    const s = useUi.getState();
    expect(s.readerSize).toBe(READER_BOUNDS.size.max);
    expect(s.readerLeading).toBe(READER_BOUNDS.leading.min);
    expect(s.readerWidth).toBe(READER_BOUNDS.width.max);
    expect(s.readerParagraphGap).toBe(READER_BOUNDS.paragraphGap.min);
    expect(s.readerLetterSpacing).toBe(READER_BOUNDS.letterSpacing.max);

    expect(localStorage.getItem("readerSize")).toBe("24");
    expect(localStorage.getItem("readerLeading")).toBe("130");
    expect(localStorage.getItem("readerWidth")).toBe("840");
    expect(localStorage.getItem("readerParagraphGap")).toBe("60");
    expect(localStorage.getItem("readerLetterSpacing")).toBe("80");
  });

  it("mirrors typography changes to SQLite reader_typography setting and resets cleanly", () => {
    useUi.getState().setReaderFont("system-serif");
    useUi.getState().setReaderAlign("justify");
    useUi.getState().setReaderCustomFont("Literata");
    useUi.getState().setReader({ readerSize: 20, readerParagraphGap: 140 });

    expect(setSettingSpy).toHaveBeenCalledWith(
      "reader_typography",
      expect.stringContaining(`"readerFont":"system-serif"`),
    );
    const lastPayload = JSON.parse(
      setSettingSpy.mock.calls.at(-1)?.[1] as string,
    );
    expect(lastPayload).toMatchObject({
      readerFont: "system-serif",
      readerCustomFont: "Literata",
      readerSize: 20,
      readerParagraphGap: 140,
      readerAlign: "justify",
    });

    useUi.getState().resetReaderTypography();
    const reset = useUi.getState();
    expect(reset.readerFont).toBe(READER_DEFAULTS.readerFont);
    expect(reset.readerCustomFont).toBe(READER_DEFAULTS.readerCustomFont);
    expect(reset.readerSize).toBe(READER_DEFAULTS.readerSize);
    expect(reset.readerLeading).toBe(READER_DEFAULTS.readerLeading);
    expect(reset.readerWidth).toBe(READER_DEFAULTS.readerWidth);
    expect(reset.readerParagraphGap).toBe(READER_DEFAULTS.readerParagraphGap);
    expect(reset.readerLetterSpacing).toBe(READER_DEFAULTS.readerLetterSpacing);
    expect(reset.readerAlign).toBe(READER_DEFAULTS.readerAlign);
  });
});
