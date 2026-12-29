import { Channel, invoke } from "@tauri-apps/api/core";

export interface LocalTtsVoicePreset {
  id: string;
  name: string;
  lang: "zh" | "en" | "ja" | "ko" | "fr" | "de" | "es" | "it" | "pt";
  requiresJaDict: boolean;
}

export const LOCAL_TTS_LANG_ORDER: readonly LocalTtsVoicePreset["lang"][] = [
  "zh",
  "en",
  "ja",
  "ko",
  "fr",
  "de",
  "es",
  "it",
  "pt",
] as const;

export const LOCAL_TTS_VOICES: readonly LocalTtsVoicePreset[] = [
  { id: "wei", name: "Wei", lang: "zh", requiresJaDict: false },
  { id: "mei", name: "Mei", lang: "zh", requiresJaDict: false },
  { id: "hao", name: "Hao", lang: "zh", requiresJaDict: false },
  { id: "amelia", name: "Amelia", lang: "en", requiresJaDict: false },
  { id: "oscar", name: "Oscar", lang: "en", requiresJaDict: false },
  { id: "haruka", name: "Haruka", lang: "ja", requiresJaDict: true },
  { id: "kenji", name: "Kenji", lang: "ja", requiresJaDict: true },
  { id: "minji", name: "Minji", lang: "ko", requiresJaDict: false },
  { id: "junho", name: "Junho", lang: "ko", requiresJaDict: false },
  { id: "camille", name: "Camille", lang: "fr", requiresJaDict: false },
  { id: "chloe", name: "Chloe", lang: "fr", requiresJaDict: false },
  { id: "louis", name: "Louis", lang: "fr", requiresJaDict: false },
  { id: "jonas", name: "Jonas", lang: "de", requiresJaDict: false },
  { id: "lena", name: "Lena", lang: "de", requiresJaDict: false },
  { id: "felix", name: "Felix", lang: "de", requiresJaDict: false },
  { id: "lucia", name: "Lucia", lang: "es", requiresJaDict: false },
  { id: "carmen", name: "Carmen", lang: "es", requiresJaDict: false },
  { id: "diego", name: "Diego", lang: "es", requiresJaDict: false },
  { id: "giulia", name: "Giulia", lang: "it", requiresJaDict: false },
  { id: "marco", name: "Marco", lang: "it", requiresJaDict: false },
  { id: "rafael", name: "Rafael", lang: "pt", requiresJaDict: false },
  { id: "beatriz", name: "Beatriz", lang: "pt", requiresJaDict: false },
] as const;

export interface LocalTtsStatus {
  ready: boolean;
  runtimeInstalled: boolean;
  modelsInstalled: boolean;
  jaDictInstalled: boolean;
  diskUsageBytes: number;
  runtimeDir: string;
  modelsDir: string;
  usingCustomModelDir: boolean;
  voiceCount: number;
  activeVoice: string;
  activeVoiceNeedsJaDict: boolean;
  missingItems: string[];
  hfRepo: string;
  hfCommit: string;
}

export interface LocalTtsConfig {
  voice: string;
  hasHfToken: boolean;
  hfEndpoint: string;
  customModelDir: string;
}

export interface LocalTtsConfigInput {
  voice?: string;
  hfToken?: string;
  hfEndpoint?: string;
  customModelDir?: string;
}

export interface LocalTtsProgressEvent {
  runId: string;
  stage: string;
  progress: number;
  downloadedBytes: number | null;
  totalBytes: number | null;
  elapsedSecs: number;
  message: string | null;
}

export type LocalTtsDeleteScope = "all" | "runtime" | "models" | "ja_dict";

export interface LocalTtsTestAudio {
  audioBase64: string;
  mimeType: string;
}

export const getLocalTtsStatus = () =>
  invoke<LocalTtsStatus>("get_local_tts_status");

export const getLocalTtsConfig = () =>
  invoke<LocalTtsConfig>("get_local_tts_config");

export const saveLocalTtsConfig = (input: LocalTtsConfigInput) =>
  invoke<LocalTtsConfig>("save_local_tts_config", { input });

export const pickLocalTtsModelDir = () =>
  invoke<string | null>("pick_local_tts_model_dir");

export function downloadLocalTtsRuntime(
  runId: string,
  onEvent: (ev: LocalTtsProgressEvent) => void,
): Promise<LocalTtsStatus> {
  const ch = new Channel<LocalTtsProgressEvent>();
  ch.onmessage = onEvent;
  return invoke<LocalTtsStatus>("download_local_tts_runtime", {
    runId,
    onEvent: ch,
  });
}

export function downloadLocalTtsModels(
  runId: string,
  onEvent: (ev: LocalTtsProgressEvent) => void,
): Promise<LocalTtsStatus> {
  const ch = new Channel<LocalTtsProgressEvent>();
  ch.onmessage = onEvent;
  return invoke<LocalTtsStatus>("download_local_tts_models", {
    runId,
    onEvent: ch,
  });
}

export function downloadLocalTtsJaDict(
  runId: string,
  onEvent: (ev: LocalTtsProgressEvent) => void,
): Promise<LocalTtsStatus> {
  const ch = new Channel<LocalTtsProgressEvent>();
  ch.onmessage = onEvent;
  return invoke<LocalTtsStatus>("download_local_tts_ja_dict", {
    runId,
    onEvent: ch,
  });
}

export const cancelLocalTtsDownload = (runId: string) =>
  invoke<void>("cancel_local_tts_download", { runId });

export const deleteLocalTtsAssets = (scope: LocalTtsDeleteScope = "all") =>
  invoke<LocalTtsStatus>("delete_local_tts_assets", { scope });

export const testLocalTtsVoice = (voiceId?: string, text?: string) =>
  invoke<LocalTtsTestAudio>("test_local_tts_voice", {
    voiceId: voiceId ?? null,
    text: text ?? null,
  });
