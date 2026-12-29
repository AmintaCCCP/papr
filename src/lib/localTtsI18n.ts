import type { LocalTtsVoicePreset } from "./localTtsApi";

export interface LocalTtsCopy {
  modeOptionLabel: string;
  modeStatusReady: string;
  modeStatusMissing: string;
  title: string;
  subtitle: string;
  zeroTelemetryBadge: string;
  statusReady: string;
  statusSetupNeeded: string;
  voiceLabel: string;
  voiceDesc: string;
  previewVoice: string;
  previewingVoice: string;
  previewOk: (ms: number) => string;
  langNames: Record<LocalTtsVoicePreset["lang"], string>;
  assetsHeading: string;
  runtimeLabel: string;
  runtimeDesc: string;
  runtimeNotPublishedHint: (runtimeDir: string) => string;
  modelsLabel: string;
  modelsDesc: string;
  modelsCustomBadge: string;
  jaDictLabel: string;
  jaDictDesc: string;
  jaDictRequiredHint: string;
  installedBadge: string;
  notInstalledBadge: string;
  downloadBtn: string;
  redownloadBtn: string;
  downloadingBtn: string;
  cancelBtn: string;
  diskUsageLabel: string;
  deleteAllBtn: string;
  deletingBtn: string;
  deletedToast: string;
  hfGuideTitle: string;
  hfStep1: string;
  hfStep1Link: string;
  hfStep2: string;
  hfStep2Link: string;
  hfTokenLabel: string;
  hfTokenDesc: string;
  hfTokenPlaceholder: string;
  hfTokenSavedPlaceholder: string;
  hfTokenSavedBadge: string;
  hfTokenNotSetBadge: string;
  hfTokenSaveBtn: string;
  hfTokenClearBtn: string;
  hfTokenShow: string;
  hfTokenHide: string;
  hfEndpointLabel: string;
  hfEndpointDesc: string;
  hfEndpointPlaceholder: string;
  customDirLabel: string;
  customDirDesc: string;
  customDirPlaceholder: string;
  customDirBrowse: string;
  customDirClear: string;
  savedToast: string;
  stageLabels: Record<string, string>;
  licenseTitle: string;
  licenseBody: string;
  advancedSummary: string;
  autoSummaryTitle: string;
  autoSummaryDesc: string;
  autoStepCloud: string;
  autoStepLocal: string;
  autoStepOs: string;
  autoConfigured: string;
  autoNotConfigured: string;
  autoAlwaysAvailable: string;
  autoConfigureBtn: string;
}

const ZH_COPY: LocalTtsCopy = {
  modeOptionLabel: "本地神经语音（NeuTTS Mini 1）",
  modeStatusReady: "当前使用本地 NeuTTS Mini 1 神经语音（零遥测、完全离线）",
  modeStatusMissing:
    "本地 NeuTTS 尚未就绪，请在下方按需下载运行时与模型或导入本地模型目录",
  title: "本地神经语音（NeuTTS Mini 1）",
  subtitle:
    "按需下载零遥测 Sidecar 运行时与 CPU GGUF 权重，全部合成在本地设备完成，支持实时朗读与简报音频导出。",
  zeroTelemetryBadge: "零遥测 · 离线合成",
  statusReady: "已就绪",
  statusSetupNeeded: "待配置",
  voiceLabel: "预设音色（22 种）",
  voiceDesc: "按 9 种语言分组，内置参考音频与参考文本元数据",
  previewVoice: "试听音色",
  previewingVoice: "合成中…",
  previewOk: (ms) => `试听就绪（${ms} ms）`,
  langNames: {
    zh: "中文",
    en: "英语",
    ja: "日语",
    ko: "韩语",
    fr: "法语",
    de: "德语",
    es: "西班牙语",
    it: "意大利语",
    pt: "葡萄牙语",
  },
  assetsHeading: "按需资源管理",
  runtimeLabel: "NeuTTS 运行时（Sidecar）",
  runtimeDesc: "零遥测 CLI + libneutts + 22 个预设音色（约 11.5 MB）",
  runtimeNotPublishedHint: (runtimeDir) =>
    `未找到预编译的 NeuTTS 运行时发布（neutts-v1，HTTP 404）。请在 GitHub Actions 中手动触发「Build NeuTTS Sidecar (Zero Telemetry)」工作流以发布 neutts-v1，或在本地使用 -DNEUTTS_TELEMETRY_DEFAULT=-1 编译 neutts 并放入 ${runtimeDir || "运行时目录"}、自定义模型目录或系统 PATH。`,
  modelsLabel: "NeuTTS Mini 1 模型权重（CPU GGUF）",
  modelsDesc: "包含 backbone 与 decoder，下载后自动校验 SHA256SUMS",
  modelsCustomBadge: "使用本地目录",
  jaDictLabel: "日语词典（可选）",
  jaDictDesc: "仅在使用日语声音（Haruka / Kenji）时需要（约 107 MB）",
  jaDictRequiredHint: "当前已选择日语声音，请先下载日语词典以启用合成。",
  installedBadge: "已安装",
  notInstalledBadge: "未安装",
  downloadBtn: "下载",
  redownloadBtn: "重新下载",
  downloadingBtn: "下载中…",
  cancelBtn: "取消",
  diskUsageLabel: "本地占用空间",
  deleteAllBtn: "一键清理全部本地资源",
  deletingBtn: "清理中…",
  deletedToast: "已清理本地 NeuTTS 资源",
  hfGuideTitle: "Hugging Face 受限仓库两步引导（Gated Repo）",
  hfStep1: "第 1 步：前往仓库页面登录并同意 NeuTTS Open License v1.1 协议",
  hfStep1Link: "打开 neuphonic/neutts-mini-1 同意协议",
  hfStep2: "第 2 步：创建一个仅含 Read 权限的 Access Token 并粘贴至下方",
  hfStep2Link: "前往创建 Read Token",
  hfTokenLabel: "Hugging Face Token（只写保存）",
  hfTokenDesc:
    "仅用于下载受限模型，界面绝不回显明文 Token；也可直接导入离线模型目录免 Token 使用",
  hfTokenPlaceholder: "hf_…",
  hfTokenSavedPlaceholder: "已保存 Token（输入新值可覆盖）",
  hfTokenSavedBadge: "已保存 Token",
  hfTokenNotSetBadge: "未设置",
  hfTokenSaveBtn: "保存 Token",
  hfTokenClearBtn: "清除",
  hfTokenShow: "显示 Token",
  hfTokenHide: "隐藏 Token",
  hfEndpointLabel: "自定义 HF 镜像地址（HF_ENDPOINT）",
  hfEndpointDesc:
    "留空默认使用 https://huggingface.co，支持自定义镜像或局域网地址",
  hfEndpointPlaceholder: "https://hf-mirror.com",
  customDirLabel: "导入本地已下载模型目录（免 Token 离线启用）",
  customDirDesc: "选择包含 backbone 与 decoder GGUF 文件的本地目录即可离线使用",
  customDirPlaceholder: "留空使用默认托管目录",
  customDirBrowse: "选择目录",
  customDirClear: "清除",
  savedToast: "本地神经语音设置已保存",
  stageLabels: {
    runtime: "正在下载零遥测运行时…",
    backbone: "正在下载 Backbone 模型…",
    decoder: "正在下载 Decoder 模型…",
    ja_dict: "正在下载日语词典…",
    verifying: "正在校验 SHA256SUMS…",
    extracting: "正在解压资源…",
    completed: "下载完成",
    cancelled: "已取消下载",
    error: "下载失败",
  },
  licenseTitle: "NeuTTS Open License v1.1",
  licenseBody:
    "个人与非商业用途免费；商业实体年营收低于 100 万美元免费使用。模型权重与运行时不随主安装包分发，全部按需下载。",
  advancedSummary: "高级设置（镜像、离线目录与日语词典）",
  autoSummaryTitle: "自动模式回退优先级",
  autoSummaryDesc: "朗读与简报导出将按以下顺序自动选择第一个就绪的语音引擎：",
  autoStepCloud: "1. 云端 TTS",
  autoStepLocal: "2. 本地神经语音（NeuTTS）",
  autoStepOs: "3. 系统语音（OS）",
  autoConfigured: "已配置",
  autoNotConfigured: "未配置",
  autoAlwaysAvailable: "始终可用",
  autoConfigureBtn: "去配置",
};

const EN_COPY: LocalTtsCopy = {
  modeOptionLabel: "Local Neural TTS (NeuTTS Mini 1)",
  modeStatusReady:
    "Using local NeuTTS Mini 1 neural speech (zero telemetry, fully offline)",
  modeStatusMissing:
    "Local NeuTTS assets not ready — download runtime & models below or import a local model folder",
  title: "Local Neural TTS (NeuTTS Mini 1)",
  subtitle:
    "Download the zero-telemetry sidecar runtime and CPU GGUF weights on demand. All synthesis runs locally on your device for read-aloud and briefing WAV export.",
  zeroTelemetryBadge: "Zero Telemetry · Offline",
  statusReady: "Ready",
  statusSetupNeeded: "Setup Needed",
  voiceLabel: "Preset Voice (22 voices)",
  voiceDesc: "Grouped across 9 languages with built-in reference metadata",
  previewVoice: "Preview Voice",
  previewingVoice: "Synthesizing…",
  previewOk: (ms) => `Preview ready (${ms} ms)`,
  langNames: {
    zh: "Chinese",
    en: "English",
    ja: "Japanese",
    ko: "Korean",
    fr: "French",
    de: "German",
    es: "Spanish",
    it: "Italian",
    pt: "Portuguese",
  },
  assetsHeading: "On-Demand Assets",
  runtimeLabel: "NeuTTS Runtime (Sidecar)",
  runtimeDesc: "Zero-telemetry CLI + libneutts + 22 preset voices (~11.5 MB)",
  runtimeNotPublishedHint: (runtimeDir) =>
    `Prebuilt NeuTTS runtime release (neutts-v1) was not found (HTTP 404). Trigger the "Build NeuTTS Sidecar (Zero Telemetry)" GitHub Actions workflow to publish neutts-v1, or build neutts locally with -DNEUTTS_TELEMETRY_DEFAULT=-1 and place it in ${runtimeDir || "the runtime directory"}, your custom model folder, or system PATH.`,
  modelsLabel: "NeuTTS Mini 1 Model Weights (CPU GGUF)",
  modelsDesc: "Backbone + decoder GGUF files verified against SHA256SUMS",
  modelsCustomBadge: "Custom Folder",
  jaDictLabel: "Japanese Dictionary (Optional)",
  jaDictDesc: "Only required for Japanese voices (Haruka / Kenji, ~107 MB)",
  jaDictRequiredHint:
    "A Japanese voice is selected. Download the Japanese dictionary to synthesize speech.",
  installedBadge: "Installed",
  notInstalledBadge: "Not Installed",
  downloadBtn: "Download",
  redownloadBtn: "Re-download",
  downloadingBtn: "Downloading…",
  cancelBtn: "Cancel",
  diskUsageLabel: "Disk Usage",
  deleteAllBtn: "Delete All Local Assets",
  deletingBtn: "Deleting…",
  deletedToast: "Local NeuTTS assets removed",
  hfGuideTitle: "Hugging Face Gated Repository Setup (2 Steps)",
  hfStep1:
    "Step 1: Visit the repository and accept the NeuTTS Open License v1.1 terms",
  hfStep1Link: "Accept license on neuphonic/neutts-mini-1",
  hfStep2: "Step 2: Create a Read-only Access Token and paste it below",
  hfStep2Link: "Create Hugging Face Read Token",
  hfTokenLabel: "Hugging Face Token (Write-Only)",
  hfTokenDesc:
    "Used only to download gated weights and never echoed back. Or import a local model directory below without a token.",
  hfTokenPlaceholder: "hf_…",
  hfTokenSavedPlaceholder: "Token saved (enter a new value to replace)",
  hfTokenSavedBadge: "Token Saved",
  hfTokenNotSetBadge: "Not Set",
  hfTokenSaveBtn: "Save Token",
  hfTokenClearBtn: "Clear",
  hfTokenShow: "Show Token",
  hfTokenHide: "Hide Token",
  hfEndpointLabel: "Custom HF Mirror (HF_ENDPOINT)",
  hfEndpointDesc:
    "Leave blank for https://huggingface.co; custom mirrors and LAN endpoints are supported",
  hfEndpointPlaceholder: "https://hf-mirror.com",
  customDirLabel: "Import Local Model Directory (Offline, No Token)",
  customDirDesc:
    "Point to a local folder containing backbone and decoder GGUF files for offline use",
  customDirPlaceholder: "Leave blank to use managed directory",
  customDirBrowse: "Browse…",
  customDirClear: "Clear",
  savedToast: "Local neural TTS settings saved",
  stageLabels: {
    runtime: "Downloading zero-telemetry runtime…",
    backbone: "Downloading backbone model…",
    decoder: "Downloading decoder model…",
    ja_dict: "Downloading Japanese dictionary…",
    verifying: "Verifying SHA256SUMS…",
    extracting: "Extracting assets…",
    completed: "Download complete",
    cancelled: "Download cancelled",
    error: "Download failed",
  },
  licenseTitle: "NeuTTS Open License v1.1",
  licenseBody:
    "Free for personal/non-commercial use and commercial organizations with under $1M annual revenue. Models and runtime are downloaded on demand and never bundled in the installer.",
  advancedSummary: "Advanced (Mirror, Offline Folder & Japanese Dictionary)",
  autoSummaryTitle: "Auto Mode Fallback Priority",
  autoSummaryDesc:
    "Read-aloud and briefing audio automatically pick the first ready engine in order:",
  autoStepCloud: "1. Cloud TTS",
  autoStepLocal: "2. Local Neural (NeuTTS)",
  autoStepOs: "3. System Speech (OS)",
  autoConfigured: "Configured",
  autoNotConfigured: "Not Configured",
  autoAlwaysAvailable: "Always Available",
  autoConfigureBtn: "Configure",
};

const JA_COPY: LocalTtsCopy = {
  modeOptionLabel: "ローカル神経音声（NeuTTS Mini 1）",
  modeStatusReady:
    "ローカル NeuTTS Mini 1 を使用中（テレメトリなし・完全オフライン）",
  modeStatusMissing:
    "ローカル NeuTTS が未準備です。下からランタイムとモデルをダウンロードするか、ローカルフォルダを指定してください",
  title: "ローカル神経音声（NeuTTS Mini 1）",
  subtitle:
    "ゼロテレメトリの Sidecar ランタイムと CPU GGUF モデルをオンデマンドで取得し、読み上げとブリーフィング WAV 書き出しをすべてローカルで実行します。",
  zeroTelemetryBadge: "ゼロテレメトリ・オフライン",
  statusReady: "準備完了",
  statusSetupNeeded: "要セットアップ",
  voiceLabel: "プリセット音声（22 種）",
  voiceDesc: "9 言語グループ別に整理された参照メタデータ付き音声",
  previewVoice: "音声を試し聞き",
  previewingVoice: "合成中…",
  previewOk: (ms) => `再生準備完了（${ms} ms）`,
  langNames: {
    zh: "中国語",
    en: "英語",
    ja: "日本語",
    ko: "韓国語",
    fr: "フランス語",
    de: "ドイツ語",
    es: "スペイン語",
    it: "イタリア語",
    pt: "ポルトガル語",
  },
  assetsHeading: "オンデマンドリソース管理",
  runtimeLabel: "NeuTTS ランタイム（Sidecar）",
  runtimeDesc:
    "ゼロテレメトリ CLI + libneutts + 22 プリセット音声（約 11.5 MB）",
  runtimeNotPublishedHint: (runtimeDir) =>
    `ビルド済み NeuTTS ランタイムリリース（neutts-v1）が見つかりません（HTTP 404）。GitHub Actions で「Build NeuTTS Sidecar (Zero Telemetry)」ワークフローを実行して neutts-v1 を公開するか、-DNEUTTS_TELEMETRY_DEFAULT=-1 でローカルビルドした neutts を ${runtimeDir || "ランタイムフォルダ"}・カスタムモデルフォルダ・システム PATH に配置してください。`,
  modelsLabel: "NeuTTS Mini 1 モデル（CPU GGUF）",
  modelsDesc: "backbone + decoder（SHA256SUMS 検証付き）",
  modelsCustomBadge: "ローカルフォルダ使用中",
  jaDictLabel: "日本語辞書（任意）",
  jaDictDesc: "日本語音声（Haruka / Kenji）使用時のみ必要（約 107 MB）",
  jaDictRequiredHint:
    "日本語音声が選択されています。合成を有効にするには日本語辞書をダウンロードしてください。",
  installedBadge: "導入済み",
  notInstalledBadge: "未導入",
  downloadBtn: "ダウンロード",
  redownloadBtn: "再ダウンロード",
  downloadingBtn: "ダウンロード中…",
  cancelBtn: "キャンセル",
  diskUsageLabel: "ローカル使用容量",
  deleteAllBtn: "ローカルリソースをすべて削除",
  deletingBtn: "削除中…",
  deletedToast: "ローカル NeuTTS リソースを削除しました",
  hfGuideTitle: "Hugging Face ゲート付きリポジトリ設定（2 ステップ）",
  hfStep1: "手順 1：リポジトリページで NeuTTS Open License v1.1 に同意",
  hfStep1Link: "neuphonic/neutts-mini-1 を開く",
  hfStep2: "手順 2：Read 権限の Access Token を作成して下に貼り付け",
  hfStep2Link: "Read Token を作成",
  hfTokenLabel: "Hugging Face Token（書き込み専用）",
  hfTokenDesc:
    "モデル取得のみに使用し平文は返却しません。下のローカルフォルダ指定なら Token 不要です。",
  hfTokenPlaceholder: "hf_…",
  hfTokenSavedPlaceholder: "Token 保存済み（新しい値で上書き）",
  hfTokenSavedBadge: "Token 保存済み",
  hfTokenNotSetBadge: "未設定",
  hfTokenSaveBtn: "Token を保存",
  hfTokenClearBtn: "クリア",
  hfTokenShow: "Token を表示",
  hfTokenHide: "Token を隠す",
  hfEndpointLabel: "カスタム HF ミラー（HF_ENDPOINT）",
  hfEndpointDesc: "空欄で https://huggingface.co を使用（ミラー・LAN 対応）",
  hfEndpointPlaceholder: "https://hf-mirror.com",
  customDirLabel: "ローカルモデルフォルダを読み込む（Token 不要）",
  customDirDesc: "取得済みの backbone / decoder GGUF が入ったフォルダを指定",
  customDirPlaceholder: "空欄で標準フォルダを使用",
  customDirBrowse: "フォルダ選択",
  customDirClear: "クリア",
  savedToast: "ローカル神経音声の設定を保存しました",
  stageLabels: {
    runtime: "ゼロテレメトリランタイムを取得中…",
    backbone: "Backbone モデルを取得中…",
    decoder: "Decoder モデルを取得中…",
    ja_dict: "日本語辞書を取得中…",
    verifying: "SHA256SUMS を検証中…",
    extracting: "ファイルを展開中…",
    completed: "ダウンロード完了",
    cancelled: "キャンセルしました",
    error: "ダウンロード失敗",
  },
  licenseTitle: "NeuTTS Open License v1.1",
  licenseBody:
    "個人・非商用利用および年間収益 100 万ドル未満の商用利用は無料です。モデルとランタイムはオンデマンドで取得され、インストーラーには含まれません。",
  advancedSummary: "詳細設定（ミラー・ローカルフォルダ・日本語辞書）",
  autoSummaryTitle: "自動モードのフォールバック優先順位",
  autoSummaryDesc:
    "読み上げとブリーフィング書き出しは次の順で利用可能なエンジンを選択します：",
  autoStepCloud: "1. クラウド TTS",
  autoStepLocal: "2. ローカル神経音声（NeuTTS）",
  autoStepOs: "3. システム音声（OS）",
  autoConfigured: "設定済み",
  autoNotConfigured: "未設定",
  autoAlwaysAvailable: "常に利用可能",
  autoConfigureBtn: "設定へ",
};

export function getLocalTtsCopy(lang: string | undefined): LocalTtsCopy {
  const lower = (lang ?? "en").toLowerCase();
  if (lower.startsWith("zh")) return ZH_COPY;
  if (lower.startsWith("ja")) return JA_COPY;
  return EN_COPY;
}
