export type TinyAsrLocale = "zh" | "en" | "ja";

export interface TinyAsrCopy {
  engineLabel: string;
  engineDesc: string;
  engineQwen3: string;
  engineTinyAsr: string;
  gplBadge: string;
  gplNoticeTitle: string;
  gplNoticeBody: string;
  binarySectionTitle: string;
  binarySectionDesc: string;
  binaryInstalled: string;
  binaryNotInstalled: string;
  binarySourceCustom: string;
  binarySourceManaged: string;
  binarySourcePath: string;
  binaryDownload: string;
  binaryDownloading: string;
  binaryRedownload: string;
  binaryCustomPathLabel: string;
  binaryCustomPathPlaceholder: string;
  binarySavePath: string;
  binaryClearPath: string;
  binaryPathSaved: string;
  packsSectionTitle: string;
  packsSectionDesc: string;
  totalStorageLabel: string;
  clearAll: string;
  packDownload: string;
  packDownloading: string;
  packDelete: string;
  packInstalled: string;
  packNotInstalled: string;
  cancel: string;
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
    engineTinyAsr: "TinyASR 轻量多语种 (~35 MB/语种)",
    gplBadge: "GPL-3.0 独立工具",
    gplNoticeTitle: "GPL-3.0 进程隔离说明",
    gplNoticeBody:
      "TinyASR（dkaraush/tinyasr）及其官方模型采用 GPL-3.0-or-later 许可。为保持 Papr 主体 MIT 许可边界，tinyasr-cli 以独立外部子进程按需下载运行，不静态链接进应用安装包。",
    binarySectionTitle: "TinyASR CLI 独立工具",
    binarySectionDesc:
      "首次使用需按需下载平台二进制，或指定本机已安装的 tinyasr-cli 路径。",
    binaryInstalled: "已就绪",
    binaryNotInstalled: "未安装",
    binarySourceCustom: "自定义路径",
    binarySourceManaged: "托管安装",
    binarySourcePath: "系统 PATH",
    binaryDownload: "按需下载工具",
    binaryDownloading: "正在下载 CLI…",
    binaryRedownload: "重新下载",
    binaryCustomPathLabel: "自定义 tinyasr-cli 路径",
    binaryCustomPathPlaceholder: "/usr/local/bin/tinyasr-cli",
    binarySavePath: "保存路径",
    binaryClearPath: "清除",
    binaryPathSaved: "已保存自定义路径",
    packsSectionTitle: "按需语种模型包",
    packsSectionDesc:
      "仅下载您需要的语言包（下载后自动解压），节省本地磁盘空间。",
    totalStorageLabel: "总占用空间",
    clearAll: "清理全部模型",
    packDownload: "下载",
    packDownloading: "下载中…",
    packDelete: "删除",
    packInstalled: "已安装",
    packNotInstalled: "未安装",
    cancel: "取消",
    mirrorLabel: "自定义镜像基础 URL（可选）",
    mirrorPlaceholder:
      "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models",
    loading: "正在读取 TinyASR 状态…",
    errorPrefix: "操作失败：",
    packNames: {
      vad: "Silero VAD 语音活动检测（推荐）",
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
    engineTinyAsr: "TinyASR Lightweight Multilingual (~35 MB/lang)",
    gplBadge: "GPL-3.0 Sidecar",
    gplNoticeTitle: "GPL-3.0 Process Isolation Notice",
    gplNoticeBody:
      "TinyASR (dkaraush/tinyasr) and its models are licensed under GPL-3.0-or-later. To preserve Papr's MIT license boundary, tinyasr-cli is downloaded on demand and executed strictly as an external subprocess — never linked into Papr.",
    binarySectionTitle: "TinyASR CLI Sidecar Binary",
    binarySectionDesc:
      "Download the standalone binary for your platform on demand, or point to an existing tinyasr-cli path.",
    binaryInstalled: "Ready",
    binaryNotInstalled: "Not Installed",
    binarySourceCustom: "Custom Path",
    binarySourceManaged: "Managed",
    binarySourcePath: "System PATH",
    binaryDownload: "Download Binary",
    binaryDownloading: "Downloading CLI…",
    binaryRedownload: "Re-download",
    binaryCustomPathLabel: "Custom tinyasr-cli path",
    binaryCustomPathPlaceholder: "/usr/local/bin/tinyasr-cli",
    binarySavePath: "Save Path",
    binaryClearPath: "Clear",
    binaryPathSaved: "Custom binary path saved",
    packsSectionTitle: "On-Demand Language Packs",
    packsSectionDesc:
      "Download only the language packs you need (auto-extracted from .gz) to minimize disk usage.",
    totalStorageLabel: "Total Storage",
    clearAll: "Clear All Packs",
    packDownload: "Download",
    packDownloading: "Downloading…",
    packDelete: "Delete",
    packInstalled: "Installed",
    packNotInstalled: "Not Installed",
    cancel: "Cancel",
    mirrorLabel: "Custom Mirror Base URL (Optional)",
    mirrorPlaceholder:
      "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models",
    loading: "Loading TinyASR status…",
    errorPrefix: "Error: ",
    packNames: {
      vad: "Silero VAD Speech Detection (Recommended)",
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
    engineTinyAsr: "TinyASR 軽量多言語 (~35 MB/言語)",
    gplBadge: "GPL-3.0 独立ツール",
    gplNoticeTitle: "GPL-3.0 プロセス分離について",
    gplNoticeBody:
      "TinyASR（dkaraush/tinyasr）および公式モデルは GPL-3.0-or-later ライセンスです。Papr 本体の MIT ライセンスを維持するため、tinyasr-cli はオンデマンドで取得し独立した外部サブプロセスとして実行されます。",
    binarySectionTitle: "TinyASR CLI サイドカー",
    binarySectionDesc:
      "プラットフォーム向けバイナリをオンデマンドでダウンロードするか、既存の tinyasr-cli パスを指定します。",
    binaryInstalled: "準備完了",
    binaryNotInstalled: "未インストール",
    binarySourceCustom: "カスタムパス",
    binarySourceManaged: "管理済み",
    binarySourcePath: "システム PATH",
    binaryDownload: "バイナリをダウンロード",
    binaryDownloading: "CLI をダウンロード中…",
    binaryRedownload: "再ダウンロード",
    binaryCustomPathLabel: "カスタム tinyasr-cli パス",
    binaryCustomPathPlaceholder: "/usr/local/bin/tinyasr-cli",
    binarySavePath: "パスを保存",
    binaryClearPath: "クリア",
    binaryPathSaved: "カスタムパスを保存しました",
    packsSectionTitle: "オンデマンド言語モデルパック",
    packsSectionDesc:
      "必要な言語パックのみをダウンロード（自動解凍）し、ディスク容量を節約します。",
    totalStorageLabel: "合計使用容量",
    clearAll: "すべて削除",
    packDownload: "ダウンロード",
    packDownloading: "ダウンロード中…",
    packDelete: "削除",
    packInstalled: "インストール済み",
    packNotInstalled: "未インストール",
    cancel: "キャンセル",
    mirrorLabel: "カスタムミラー URL（任意）",
    mirrorPlaceholder:
      "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models",
    loading: "TinyASR の状態を読み込み中…",
    errorPrefix: "エラー：",
    packNames: {
      vad: "Silero VAD 音声区間検出（推奨）",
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
