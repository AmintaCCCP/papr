import type {
  PodcastAsrCloudProvider,
  PodcastAsrLocalEngine,
  PodcastAsrMode,
  PodcastAsrStage,
} from "../types";

export interface CloudAsrPresetMeta {
  id: PodcastAsrCloudProvider;
  labelKey: string;
  baseUrl: string;
  defaultModel: string;
  models: readonly string[];
  needsKey: boolean;
  chunkSecs: number;
}

export const CLOUD_ASR_PRESETS: readonly CloudAsrPresetMeta[] = [
  {
    id: "doubao",
    labelKey: "settings.podcast.asrProviderDoubao",
    baseUrl: "https://openspeech.bytedance.com/api/v3",
    defaultModel: "bigmodel",
    models: ["bigmodel"],
    needsKey: true,
    chunkSecs: 300,
  },
  {
    id: "siliconflow",
    labelKey: "settings.podcast.asrProviderSiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "Qwen/Qwen3-ASR-1.7B",
    models: ["Qwen/Qwen3-ASR-1.7B", "FunAudioLLM/SenseVoiceSmall"],
    needsKey: true,
    chunkSecs: 20,
  },
  {
    id: "groq",
    labelKey: "settings.podcast.asrProviderGroq",
    baseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "whisper-large-v3-turbo",
    models: ["whisper-large-v3-turbo", "whisper-large-v3"],
    needsKey: true,
    chunkSecs: 600,
  },
  {
    id: "openai",
    labelKey: "settings.podcast.asrProviderOpenAI",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini-transcribe",
    models: ["gpt-4o-mini-transcribe", "whisper-1", "gpt-4o-transcribe"],
    needsKey: true,
    chunkSecs: 600,
  },
  {
    id: "custom",
    labelKey: "settings.podcast.asrProviderCustom",
    baseUrl: "",
    defaultModel: "",
    models: [],
    needsKey: false,
    chunkSecs: 300,
  },
];

export const ASR_LANGUAGE_OPTIONS = [
  { value: "auto", labelKey: "settings.podcast.asrLangAuto" },
  { value: "zh", labelKey: "settings.podcast.asrLangZh" },
  { value: "en", labelKey: "settings.podcast.asrLangEn" },
  { value: "ja", labelKey: "settings.podcast.asrLangJa" },
  { value: "ko", labelKey: "settings.podcast.asrLangKo" },
  { value: "fr", labelKey: "settings.podcast.asrLangFr" },
  { value: "de", labelKey: "settings.podcast.asrLangDe" },
  { value: "es", labelKey: "settings.podcast.asrLangEs" },
] as const;

export function getCloudAsrPreset(provider: string): CloudAsrPresetMeta {
  return (
    CLOUD_ASR_PRESETS.find((p) => p.id === provider) ?? CLOUD_ASR_PRESETS[0]
  );
}

/** Format a byte count into a human-friendly MB/GB string. */
export function formatBytesCompact(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(2)} GB`;
  }
  return `${Math.round(mb)} MB`;
}

/** Format elapsed seconds as `m:ss`. */
export function formatElapsed(secs: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(secs) ? secs : 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

/** Map a backend ASR stage identifier to its i18n translation key. */
export function asrStageLabelKey(
  stage: PodcastAsrStage | string,
  localEngine?: PodcastAsrLocalEngine,
): string {
  switch (stage) {
    case "downloading_binary":
      return "reader.podcastAsrStageBinary";
    case "downloading_model":
      return localEngine === "tinyasr"
        ? "reader.podcastAsrStageModelTinyAsr"
        : "reader.podcastAsrStageModel";
    case "downloading_audio":
      return "reader.podcastAsrStageAudio";
    case "decoding":
      return "reader.podcastAsrStageDecoding";
    case "transcribing":
      return "reader.podcastAsrStageTranscribing";
    case "completed":
      return "reader.podcastAsrStageCompleted";
    case "cancelled":
      return "reader.podcastAsrStageCancelled";
    case "error":
      return "reader.podcastAsrStageError";
    default:
      return "reader.podcastAsrStageTranscribing";
  }
}

/** Build a concise active engine label for UI badges. */
export function formatAsrEngineSummary(
  mode: PodcastAsrMode,
  cloudProvider: PodcastAsrCloudProvider,
  t: (key: string) => string,
  localEngine?: PodcastAsrLocalEngine,
): string {
  if (mode === "local") {
    return localEngine === "tinyasr"
      ? t("reader.podcastAsrEngineLocalTinyAsr")
      : t("reader.podcastAsrEngineLocal");
  }
  const preset = getCloudAsrPreset(cloudProvider);
  return `${t("settings.podcast.asrModeCloud")} · ${t(preset.labelKey)}`;
}

/**
 * Determine whether installed TinyASR packs satisfy Silero VAD + at least one
 * language pack covering `language` (or any installed language pack for `"auto"`).
 */
export function isTinyAsrReadyForLanguage(
  status: {
    vadInstalled: boolean;
    packs: readonly {
      kind: string;
      installed: boolean;
      languages: readonly string[];
    }[];
  } | null,
  language: string,
): boolean {
  if (!status || !status.vadInstalled) return false;
  const langPacks = status.packs.filter(
    (p) => p.kind === "language" && p.installed,
  );
  if (langPacks.length === 0) return false;
  const norm = language.trim().toLowerCase().split(/[-_]/)[0] || "auto";
  if (norm === "auto") return true;
  return langPacks.some((p) =>
    p.languages.some((l) => l.toLowerCase() === norm),
  );
}
