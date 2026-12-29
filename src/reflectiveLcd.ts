import { create } from "zustand";
import { registerBeforeEinkEnable, useEinkMode } from "./einkMode";

export type ReflectiveLcdPanel = "olive-stn" | "silver-fstn" | "el-backlit";

export interface ReflectiveLcdState {
  enabled: boolean;
  panel: ReflectiveLcdPanel;
}

export const REFLECTIVE_LCD_STORAGE_KEY = "papr-reflective-lcd-v1";

export const REFLECTIVE_LCD_PANELS: readonly ReflectiveLcdPanel[] = [
  "olive-stn",
  "silver-fstn",
  "el-backlit",
];

export const DEFAULT_REFLECTIVE_LCD_STATE: Readonly<ReflectiveLcdState> = {
  enabled: false,
  panel: "olive-stn",
};

export function isReflectiveLcdPanel(
  value: unknown,
): value is ReflectiveLcdPanel {
  return (
    value === "olive-stn" || value === "silver-fstn" || value === "el-backlit"
  );
}

export function normalizeReflectiveLcdState(raw: unknown): ReflectiveLcdState {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_REFLECTIVE_LCD_STATE };
  }
  const obj = raw as Record<string, unknown>;
  return {
    enabled:
      typeof obj.enabled === "boolean"
        ? obj.enabled
        : DEFAULT_REFLECTIVE_LCD_STATE.enabled,
    panel: isReflectiveLcdPanel(obj.panel)
      ? obj.panel
      : DEFAULT_REFLECTIVE_LCD_STATE.panel,
  };
}

export function loadReflectiveLcdState(): ReflectiveLcdState {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return { ...DEFAULT_REFLECTIVE_LCD_STATE };
    }
    const raw = window.localStorage.getItem(REFLECTIVE_LCD_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_REFLECTIVE_LCD_STATE };
    return normalizeReflectiveLcdState(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_REFLECTIVE_LCD_STATE };
  }
}

export function saveReflectiveLcdState(state: ReflectiveLcdState): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(
      REFLECTIVE_LCD_STORAGE_KEY,
      JSON.stringify(state),
    );
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function applyReflectiveLcdToDom(
  state: ReflectiveLcdState,
  root: HTMLElement | null = typeof document !== "undefined"
    ? document.documentElement
    : null,
): void {
  if (!root) return;
  if (!state.enabled) {
    delete root.dataset.lcd;
    delete root.dataset.lcdPanel;
    return;
  }

  root.dataset.lcd = "on";
  root.dataset.lcdPanel = state.panel;
}

interface ReflectiveLcdStore extends ReflectiveLcdState {
  setEnabled: (enabled: boolean) => void;
  toggleEnabled: () => void;
  setPanel: (panel: ReflectiveLcdPanel) => void;
  activatePanel: (panel: ReflectiveLcdPanel) => void;
  reset: () => void;
  hydrateFromStorage: () => void;
}

function extractState(s: ReflectiveLcdState): ReflectiveLcdState {
  return {
    enabled: s.enabled,
    panel: s.panel,
  };
}

function commitState(next: ReflectiveLcdState): ReflectiveLcdState {
  const normalized = normalizeReflectiveLcdState(next);
  if (normalized.enabled && useEinkMode.getState().enabled) {
    useEinkMode.getState().setEnabled(false);
  }
  saveReflectiveLcdState(normalized);
  applyReflectiveLcdToDom(normalized);
  return normalized;
}

const initialState = loadReflectiveLcdState();

export const useReflectiveLcd = create<ReflectiveLcdStore>((set, get) => ({
  ...initialState,
  setEnabled: (enabled) => {
    const next = commitState({ ...extractState(get()), enabled });
    set(next);
  },
  toggleEnabled: () => {
    const cur = extractState(get());
    const next = commitState({ ...cur, enabled: !cur.enabled });
    set(next);
  },
  setPanel: (panel) => {
    const next = commitState({ ...extractState(get()), panel });
    set(next);
  },
  activatePanel: (panel) => {
    const next = commitState({ enabled: true, panel });
    set(next);
  },
  reset: () => {
    const cur = extractState(get());
    const next = commitState({
      ...DEFAULT_REFLECTIVE_LCD_STATE,
      enabled: cur.enabled,
    });
    set(next);
  },
  hydrateFromStorage: () => {
    const loaded = loadReflectiveLcdState();
    if (loaded.enabled && useEinkMode.getState().enabled) {
      useEinkMode.getState().setEnabled(false);
    }
    applyReflectiveLcdToDom(loaded);
    set(loaded);
  },
}));

// Mutual exclusion: whenever E-Ink mode is enabled, turn off Reflective LCD so
// the two optical overlays and token layers never collide.
registerBeforeEinkEnable(() => {
  if (useReflectiveLcd.getState().enabled) {
    useReflectiveLcd.getState().setEnabled(false);
  }
});

/** Synchronize persisted Reflective LCD mode to the document root on boot. */
export function initReflectiveLcd(): ReflectiveLcdState {
  const loaded = loadReflectiveLcdState();
  if (loaded.enabled && useEinkMode.getState().enabled) {
    useEinkMode.getState().setEnabled(false);
  }
  applyReflectiveLcdToDom(loaded);
  useReflectiveLcd.setState(loaded);
  return loaded;
}

if (typeof document !== "undefined") {
  if (initialState.enabled && useEinkMode.getState().enabled) {
    useEinkMode.getState().setEnabled(false);
  }
  applyReflectiveLcdToDom(initialState);
}
