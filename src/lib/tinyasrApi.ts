import { Channel, invoke } from "@tauri-apps/api/core";

export type TinyAsrLocalEngine = "qwen3" | "tinyasr";

export interface TinyAsrPackStatus {
  id: string;
  kind: "core" | "language" | string;
  remoteFile: string;
  localFile: string;
  languages: string[];
  expectedSizeMb: number;
  installed: boolean;
  sizeBytes: number;
}

export interface TinyAsrStatus {
  embedded: boolean;
  vadInstalled: boolean;
  modelsDir: string;
  totalSizeBytes: number;
  packs: TinyAsrPackStatus[];
}

export interface TinyAsrProgressEvent {
  runId: string;
  stage: string;
  progress: number;
  downloadedBytes?: number | null;
  totalBytes?: number | null;
  elapsedSecs: number;
  message?: string | null;
}

export interface TinyAsrExtendedConfig {
  mode: "local" | "cloud";
  localEngine?: TinyAsrLocalEngine;
  language: string;
  cloudProvider: "doubao" | "siliconflow" | "groq" | "openai" | "custom";
  cloudBaseUrl: string;
  cloudModel: string;
  hasCloudApiKey: boolean;
}

export interface TinyAsrExtendedConfigInput {
  mode: "local" | "cloud";
  localEngine?: TinyAsrLocalEngine;
  language: string;
  cloudProvider: "doubao" | "siliconflow" | "groq" | "openai" | "custom";
  cloudBaseUrl: string;
  cloudModel: string;
  cloudApiKey?: string;
}

export function getTinyAsrStatus(): Promise<TinyAsrStatus> {
  return invoke<TinyAsrStatus>("get_tinyasr_status");
}

export function downloadTinyAsrPack(
  packId: string,
  runId: string,
  onEvent?: (ev: TinyAsrProgressEvent) => void,
  mirrorBaseUrl?: string,
): Promise<TinyAsrStatus> {
  const channel = new Channel<TinyAsrProgressEvent>();
  if (onEvent) channel.onmessage = onEvent;
  return invoke<TinyAsrStatus>("download_tinyasr_pack", {
    packId,
    runId,
    mirrorBaseUrl: mirrorBaseUrl?.trim() || null,
    onEvent: channel,
  });
}

export function deleteTinyAsrPack(packId: string): Promise<TinyAsrStatus> {
  return invoke<TinyAsrStatus>("delete_tinyasr_pack", { packId });
}

export function cancelTinyAsrRun(runId: string): Promise<void> {
  return invoke<void>("cancel_podcast_asr", { runId });
}

export function getTinyAsrConfig(): Promise<TinyAsrExtendedConfig> {
  return invoke<TinyAsrExtendedConfig>("get_podcast_asr_config");
}

export function saveTinyAsrConfig(
  config: TinyAsrExtendedConfigInput,
): Promise<TinyAsrExtendedConfig> {
  return invoke<TinyAsrExtendedConfig>("save_podcast_asr_config", { config });
}
