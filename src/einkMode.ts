import { create } from "zustand";

export type EinkAmbientPreset = "window" | "sunlight" | "lamp";

export interface EinkState {
  enabled: boolean;
  ambient: EinkAmbientPreset;
  /** Frontlight brightness level (0..100). */
  brightness: number;
  /** Frontlight color temperature (0 = cool white .. 100 = warm amber). */
  warmth: number;
  /** Render article images & list thumbnails in matte monochrome grayscale. */
  monoImages: boolean;
}

export interface EinkOpticalVars {
  "--eink-frontlight-brightness": string;
  "--eink-frontlight-warmth": string;
  "--eink-dim-opacity": string;
  "--eink-boost-opacity": string;
  "--eink-warm-opacity": string;
  "--eink-cool-opacity": string;
  "--eink-grain-opacity": string;
}

export const EINK_STORAGE_KEY = "papr-eink-mode-v1";

export const EINK_BOUNDS = {
  brightness: { min: 0, max: 100 },
  warmth: { min: 0, max: 100 },
} as const;

export const DEFAULT_EINK_STATE: Readonly<EinkState> = {
  enabled: false,
  ambient: "window",
  brightness: 80,
  warmth: 25,
  monoImages: true,
};

export function clampEinkPercent(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function isEinkAmbientPreset(value: unknown): value is EinkAmbientPreset {
  return value === "window" || value === "sunlight" || value === "lamp";
}

export function normalizeEinkState(raw: unknown): EinkState {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_EINK_STATE };
  }
  const obj = raw as Record<string, unknown>;
  return {
    enabled:
      typeof obj.enabled === "boolean"
        ? obj.enabled
        : DEFAULT_EINK_STATE.enabled,
    ambient: isEinkAmbientPreset(obj.ambient)
      ? obj.ambient
      : DEFAULT_EINK_STATE.ambient,
    brightness: clampEinkPercent(obj.brightness, DEFAULT_EINK_STATE.brightness),
    warmth: clampEinkPercent(obj.warmth, DEFAULT_EINK_STATE.warmth),
    monoImages:
      typeof obj.monoImages === "boolean"
        ? obj.monoImages
        : DEFAULT_EINK_STATE.monoImages,
  };
}

/**
 * Compute lightweight optical layer CSS custom properties from the current
 * E-Ink settings. All values are pure numbers/percentages so color definitions
 * remain exclusively inside `src/einkMode.css`.
 */
export function computeEinkOpticalVars(state: EinkState): EinkOpticalVars {
  const brightness = clampEinkPercent(
    state.brightness,
    DEFAULT_EINK_STATE.brightness,
  );
  const warmth = clampEinkPercent(state.warmth, DEFAULT_EINK_STATE.warmth);

  // Neutral frontlight reference is 75%. Below 75% applies a gentle uniform
  // low-light attenuation (max 0.24 so carbon ink text stays crisp and legible).
  // Above 75% adds a subtle crisp diffuse luminance lift (max 0.14).
  const dimRatio = brightness < 75 ? (75 - brightness) / 75 : 0;
  const boostRatio = brightness > 75 ? (brightness - 75) / 25 : 0;
  const dimOpacity = Number((dimRatio * 0.24).toFixed(3));
  const boostOpacity = Number((boostRatio * 0.14).toFixed(3));

  // Color temperature pivot sits at 30%:
  // - 0..30: subtle cool daylight guide tint (max 0.085)
  // - 30..100: progressive warm amber frontlight blend (max 0.22)
  // Slightly modulated by brightness so warmth remains pleasant even at low light.
  const brightnessFactor = 0.55 + (brightness / 100) * 0.45;
  const coolRatio = warmth < 30 ? (30 - warmth) / 30 : 0;
  const warmRatio = warmth > 30 ? (warmth - 30) / 70 : 0;
  const coolOpacity = Number((coolRatio * 0.085 * brightnessFactor).toFixed(3));
  const warmOpacity = Number((warmRatio * 0.22 * brightnessFactor).toFixed(3));

  // Tactile electrophoretic microcapsule paper grain intensity per ambient preset.
  // Calibrated with the SVG feComponentTransfer contrast curve so fine paper
  // texture is distinctly perceptible on 1440x900+ displays while preserving
  // razor-sharp carbon ink text and WCAG AA contrast.
  const baseGrain =
    state.ambient === "sunlight"
      ? 0.115
      : state.ambient === "lamp"
        ? 0.14
        : 0.125;

  return {
    "--eink-frontlight-brightness": `${brightness}%`,
    "--eink-frontlight-warmth": `${warmth}%`,
    "--eink-dim-opacity": String(dimOpacity),
    "--eink-boost-opacity": String(boostOpacity),
    "--eink-warm-opacity": String(warmOpacity),
    "--eink-cool-opacity": String(coolOpacity),
    "--eink-grain-opacity": String(baseGrain),
  };
}

export function loadEinkState(): EinkState {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return { ...DEFAULT_EINK_STATE };
    }
    const raw = window.localStorage.getItem(EINK_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_EINK_STATE };
    return normalizeEinkState(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_EINK_STATE };
  }
}

export function saveEinkState(state: EinkState): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(EINK_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

const EINK_VAR_KEYS: readonly (keyof EinkOpticalVars)[] = [
  "--eink-frontlight-brightness",
  "--eink-frontlight-warmth",
  "--eink-dim-opacity",
  "--eink-boost-opacity",
  "--eink-warm-opacity",
  "--eink-cool-opacity",
  "--eink-grain-opacity",
];

export function applyEinkToDom(
  state: EinkState,
  root: HTMLElement | null = typeof document !== "undefined"
    ? document.documentElement
    : null,
): void {
  if (!root) return;
  if (!state.enabled) {
    delete root.dataset.eink;
    delete root.dataset.einkAmbient;
    delete root.dataset.einkMonoImages;
    for (const key of EINK_VAR_KEYS) {
      root.style.removeProperty(key);
    }
    return;
  }

  root.dataset.eink = "on";
  root.dataset.einkAmbient = state.ambient;
  root.dataset.einkMonoImages = state.monoImages ? "on" : "off";

  const vars = computeEinkOpticalVars(state);
  for (const key of EINK_VAR_KEYS) {
    root.style.setProperty(key, vars[key]);
  }
}

interface EinkStore extends EinkState {
  setEnabled: (enabled: boolean) => void;
  toggleEnabled: () => void;
  setAmbient: (ambient: EinkAmbientPreset) => void;
  setBrightness: (brightness: number) => void;
  setWarmth: (warmth: number) => void;
  setMonoImages: (monoImages: boolean) => void;
  reset: () => void;
  hydrateFromStorage: () => void;
}

function extractState(s: EinkState): EinkState {
  return {
    enabled: s.enabled,
    ambient: s.ambient,
    brightness: s.brightness,
    warmth: s.warmth,
    monoImages: s.monoImages,
  };
}

type BeforeEnableListener = () => void;
const beforeEnableListeners = new Set<BeforeEnableListener>();

/**
 * Register a callback invoked right before E-Ink mode is enabled.
 * Used by sibling display modes (e.g. Reflective LCD) to ensure clean mutual
 * exclusion without circular imports.
 */
export function registerBeforeEinkEnable(cb: BeforeEnableListener): () => void {
  beforeEnableListeners.add(cb);
  return () => {
    beforeEnableListeners.delete(cb);
  };
}

function commitState(next: EinkState): EinkState {
  const normalized = normalizeEinkState(next);
  if (normalized.enabled) {
    for (const cb of beforeEnableListeners) {
      cb();
    }
  }
  saveEinkState(normalized);
  applyEinkToDom(normalized);
  return normalized;
}

const initialState = loadEinkState();

export const useEinkMode = create<EinkStore>((set, get) => ({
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
  setAmbient: (ambient) => {
    const next = commitState({ ...extractState(get()), ambient });
    set(next);
  },
  setBrightness: (brightness) => {
    const next = commitState({ ...extractState(get()), brightness });
    set(next);
  },
  setWarmth: (warmth) => {
    const next = commitState({ ...extractState(get()), warmth });
    set(next);
  },
  setMonoImages: (monoImages) => {
    const next = commitState({ ...extractState(get()), monoImages });
    set(next);
  },
  reset: () => {
    const cur = extractState(get());
    const next = commitState({
      ...DEFAULT_EINK_STATE,
      enabled: cur.enabled,
    });
    set(next);
  },
  hydrateFromStorage: () => {
    const loaded = loadEinkState();
    applyEinkToDom(loaded);
    set(loaded);
  },
}));

/** Synchronize persisted E-Ink mode to the document root without flicker. */
export function initEinkMode(): EinkState {
  const loaded = loadEinkState();
  applyEinkToDom(loaded);
  useEinkMode.setState(loaded);
  return loaded;
}

// Apply synchronously at module load so persisted E-Ink state is active before
// the first React paint.
if (typeof document !== "undefined") {
  applyEinkToDom(initialState);
}
