// Trilingual copy for the Topic Timeline local RSS / JSON Feed export popover.
// Kept self-contained so it stays isolated from shared locale bundles.

export type FeedExportLang = "zh" | "en" | "ja";

export interface TopicFeedExportCopy {
  triggerLabel: string;
  popoverTitle: string;
  popoverSubtitle: (topicName: string) => string;
  statusRunning: string;
  statusStopped: string;
  loading: string;
  stoppedTitle: string;
  stoppedDesc: string;
  startServer: string;
  startingServer: string;
  rssLabel: string;
  jsonLabel: string;
  rssUrlAria: string;
  jsonUrlAria: string;
  copy: string;
  copied: string;
  includeTokenLabel: string;
  includeTokenHint: string;
  hostLabel: string;
  hostLocal: string;
  hostLan: string;
  loadError: string;
  startError: string;
  retry: string;
  close: string;
}

const COPY: Record<FeedExportLang, TopicFeedExportCopy> = {
  zh: {
    triggerLabel: "订阅输出",
    popoverTitle: "本地订阅输出",
    popoverSubtitle: (topicName) =>
      `将「${topicName}」实时输出到外部阅读器或工作流`,
    statusRunning: "本地服务运行中",
    statusStopped: "本地服务未开启",
    loading: "正在读取本地服务状态…",
    stoppedTitle: "开启本地服务即可订阅",
    stoppedDesc:
      "Papr 通过本机 HTTP 服务实时提供 RSS 2.0 与 JSON Feed 1.1 地址，无需上传至云端。",
    startServer: "开启本地服务",
    startingServer: "正在开启…",
    rssLabel: "RSS 2.0",
    jsonLabel: "JSON Feed 1.1",
    rssUrlAria: "RSS 2.0 订阅地址",
    jsonUrlAria: "JSON Feed 1.1 订阅地址",
    copy: "复制链接",
    copied: "已复制",
    includeTokenLabel: "附带访问令牌",
    includeTokenHint: "方便不支持自定义请求头的阅读器直接订阅",
    hostLabel: "访问地址",
    hostLocal: "本机",
    hostLan: "局域网",
    loadError: "无法获取本地服务状态",
    startError: "开启本地服务失败，请重试",
    retry: "重试",
    close: "关闭",
  },
  en: {
    triggerLabel: "Feed export",
    popoverTitle: "Local feed export",
    popoverSubtitle: (topicName) =>
      `Stream "${topicName}" live to external readers or automations`,
    statusRunning: "Local server running",
    statusStopped: "Local server stopped",
    loading: "Checking local server status…",
    stoppedTitle: "Start the local server to subscribe",
    stoppedDesc:
      "Papr serves live RSS 2.0 and JSON Feed 1.1 endpoints directly from your device—nothing leaves your network.",
    startServer: "Start local server",
    startingServer: "Starting…",
    rssLabel: "RSS 2.0",
    jsonLabel: "JSON Feed 1.1",
    rssUrlAria: "RSS 2.0 feed URL",
    jsonUrlAria: "JSON Feed 1.1 feed URL",
    copy: "Copy link",
    copied: "Copied",
    includeTokenLabel: "Include access token",
    includeTokenHint:
      "Lets standard RSS readers authenticate without custom headers",
    hostLabel: "Address",
    hostLocal: "Localhost",
    hostLan: "LAN",
    loadError: "Unable to read local server status",
    startError: "Failed to start the local server",
    retry: "Retry",
    close: "Close",
  },
  ja: {
    triggerLabel: "フィード出力",
    popoverTitle: "ローカルフィード出力",
    popoverSubtitle: (topicName) =>
      `「${topicName}」を外部リーダーや自動化ツールへリアルタイム配信`,
    statusRunning: "ローカルサーバー稼働中",
    statusStopped: "ローカルサーバー停止中",
    loading: "ローカルサーバーの状態を確認中…",
    stoppedTitle: "ローカルサーバーを起動して購読",
    stoppedDesc:
      "Papr のローカル HTTP サーバーから RSS 2.0 と JSON Feed 1.1 を直接配信します。",
    startServer: "ローカルサーバーを起動",
    startingServer: "起動中…",
    rssLabel: "RSS 2.0",
    jsonLabel: "JSON Feed 1.1",
    rssUrlAria: "RSS 2.0 フィード URL",
    jsonUrlAria: "JSON Feed 1.1 フィード URL",
    copy: "コピー",
    copied: "コピー済み",
    includeTokenLabel: "アクセストークンを含める",
    includeTokenHint: "カスタムヘッダー非対応のリーダーでも直接購読できます",
    hostLabel: "接続先",
    hostLocal: "ローカル",
    hostLan: "LAN",
    loadError: "ローカルサーバーの状態を取得できませんでした",
    startError: "ローカルサーバーの起動に失敗しました",
    retry: "再試行",
    close: "閉じる",
  },
};

export function resolveFeedExportLang(lang?: string): FeedExportLang {
  const lower = (lang ?? "en").toLowerCase();
  if (lower.startsWith("zh")) return "zh";
  if (lower.startsWith("ja")) return "ja";
  return "en";
}

export function getTopicFeedExportCopy(lang?: string): TopicFeedExportCopy {
  return COPY[resolveFeedExportLang(lang)];
}
