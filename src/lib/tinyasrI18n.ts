export type TinyAsrLocale = "zh" | "en" | "ja";

export interface TinyAsrCopy {
  engineLabel: string;
  engineDesc: string;
  engineQwen3: string;
  engineTinyAsr: string;
  embeddedBadge: string;
  packsSectionTitle: string;
  packsSectionDesc: string;
  vadRequiredHint: string;
  totalStorageLabel: string;
  clearAll: string;
  packDownload: string;
  packDownloading: string;
  packDelete: string;
  packInstalled: string;
  packNotInstalled: string;
  cancel: string;
  advancedSummary: string;
  moreLanguagesSummary: string;
  mirrorLabel: string;
  mirrorPlaceholder: string;
  loading: string;
  errorPrefix: string;
  packNames: Record<string, string>;
}

const COPY: Record<TinyAsrLocale, TinyAsrCopy> = {
  zh: {
    engineLabel: "本地识别引擎",
    engineDesc: "在全能大模型与轻量按需多语种引擎之间切换",
    engineQwen3: "Qwen3-ASR 0.6B (~960 MB)",
    engineTinyAsr: "TinyASR 内置轻量多语种 (~35 MB/语种)",
    embeddedBadge: "内置引擎 · 零外部依赖",
    packsSectionTitle: "按需语种模型包",
    packsSectionDesc:
      "TinyASR 引擎已直接内置，只需按需下载 Silero VAD 与目标语种模型包即可离线转写。",
    vadRequiredHint: "首次使用请先下载 Silero VAD 与至少一个语种模型包。",
    totalStorageLabel: "总占用空间",
    clearAll: "清理全部模型",
    packDownload: "下载",
    packDownloading: "下载中…",
    packDelete: "删除",
    packInstalled: "已安装",
    packNotInstalled: "未安装",
    cancel: "取消",
    advancedSummary: "高级选项（自定义镜像与更多语种）",
    moreLanguagesSummary: "更多语种模型包",
    mirrorLabel: "自定义镜像基础 URL（可选）",
    mirrorPlaceholder:
      "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models",
    loading: "正在读取 TinyASR 状态…",
    errorPrefix: "操作失败：",
    packNames: {
      vad: "Silero VAD 语音活动检测（必选）",
      lid: "TinyLID 自动语种识别（auto 必选）",
      zh: "中文（普通话）",
      "en-es-it-pt": "英语 / 西班牙语 / 意大利语 / 葡萄牙语",
      ja: "日语",
      ko: "韩语",
      "fr-de": "法语 / 德语",
      "ru-be-uk-bg-mk-sr": "俄语 / 乌克兰语 / 斯拉夫语组",
    },
  },
  en: {
    engineLabel: "Local ASR Engine",
    engineDesc:
      "Switch between the full Qwen3 model and lightweight per-language TinyASR",
    engineQwen3: "Qwen3-ASR 0.6B (~960 MB)",
    engineTinyAsr: "TinyASR Built-in Lightweight (~35 MB/lang)",
    embeddedBadge: "Built-in · No External Binary",
    packsSectionTitle: "On-Demand Model Packs",
    packsSectionDesc:
      "TinyASR runs directly in-process. Download Silero VAD and only the language packs you need.",
    vadRequiredHint:
      "Download Silero VAD and at least one language pack to start transcribing.",
    totalStorageLabel: "Total Storage",
    clearAll: "Clear All Packs",
    packDownload: "Download",
    packDownloading: "Downloading…",
    packDelete: "Delete",
    packInstalled: "Installed",
    packNotInstalled: "Not Installed",
    cancel: "Cancel",
    advancedSummary: "Advanced (Custom Mirror & More Languages)",
    moreLanguagesSummary: "More Language Packs",
    mirrorLabel: "Custom Mirror Base URL (Optional)",
    mirrorPlaceholder:
      "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models",
    loading: "Loading TinyASR status…",
    errorPrefix: "Error: ",
    packNames: {
      vad: "Silero VAD Speech Detection (Required)",
      lid: "TinyLID Language Detection (Required for auto)",
      zh: "Chinese (Mandarin)",
      "en-es-it-pt": "English / Spanish / Italian / Portuguese",
      ja: "Japanese",
      ko: "Korean",
      "fr-de": "French / German",
      "ru-be-uk-bg-mk-sr": "Russian / Ukrainian / Slavic Group",
    },
  },
  ja: {
    engineLabel: "ローカル音声認識エンジン",
    engineDesc: "汎用 Qwen3 モデルと軽量な言語別 TinyASR を切り替えられます",
    engineQwen3: "Qwen3-ASR 0.6B (~960 MB)",
    engineTinyAsr: "TinyASR 内蔵軽量多言語 (~35 MB/言語)",
    embeddedBadge: "内蔵エンジン・外部ツール不要",
    packsSectionTitle: "オンデマンド言語モデルパック",
    packsSectionDesc:
      "TinyASR はアプリ内蔵で動作します。Silero VAD と必要な言語パックのみをダウンロードしてください。",
    vadRequiredHint:
      "初回利用時は Silero VAD と少なくとも 1 つの言語パックをダウンロードしてください。",
    totalStorageLabel: "合計使用容量",
    clearAll: "すべて削除",
    packDownload: "ダウンロード",
    packDownloading: "ダウンロード中…",
    packDelete: "削除",
    packInstalled: "インストール済み",
    packNotInstalled: "未インストール",
    cancel: "キャンセル",
    advancedSummary: "詳細設定（カスタムミラー・その他の言語）",
    moreLanguagesSummary: "その他の言語パック",
    mirrorLabel: "カスタムミラー URL（任意）",
    mirrorPlaceholder:
      "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models",
    loading: "TinyASR の状態を読み込み中…",
    errorPrefix: "エラー：",
    packNames: {
      vad: "Silero VAD 音声区間検出（必須）",
      lid: "TinyLID 自動言語判定（auto 時必須）",
      zh: "中国語（普通話）",
      "en-es-it-pt": "英語 / スペイン語 / イタリア語 / ポルトガル語",
      ja: "日本語",
      ko: "韓国語",
      "fr-de": "フランス語 / ドイツ語",
      "ru-be-uk-bg-mk-sr": "ロシア語 / ウクライナ語 / スラブ語群",
    },
  },
};

export function resolveTinyAsrLocale(language?: string | null): TinyAsrLocale {
  const norm = (language ?? "").toLowerCase();
  if (norm.startsWith("zh")) return "zh";
  if (norm.startsWith("ja")) return "ja";
  return "en";
}

export function getTinyAsrCopy(language?: string | null): TinyAsrCopy {
  return COPY[resolveTinyAsrLocale(language)];
}
