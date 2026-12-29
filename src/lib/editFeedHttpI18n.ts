export type EditFeedHttpLocale = "zh" | "en" | "ja";

export interface EditFeedHttpStrings {
  panelTitle: string;
  summaryFollowGlobal: string;
  summaryOverridden: (count: number) => string;
  userAgentLabel: string;
  userAgentPlaceholder: string;
  clearUserAgent: string;
  cookieLabel: string;
  cookiePlaceholder: string;
  showCookie: string;
  hideCookie: string;
  headersLabel: string;
  headerNamePlaceholder: string;
  headerValuePlaceholder: string;
  headerNameAria: (index: number) => string;
  headerValueAria: (index: number) => string;
  addHeader: string;
  removeHeader: string;
  proxyLabel: string;
  proxyFollowGlobal: string;
  proxyDirect: string;
  proxyCustom: string;
  proxyUrlLabel: string;
  proxyUrlPlaceholder: string;
  ignoreCacheLabel: string;
  ignoreCacheDesc: string;
  errEmptyHeaderName: string;
  errInvalidHeaderName: (name: string) => string;
  errEmptyProxyUrl: string;
  errInvalidProxyProtocol: string;
}

const STRINGS: Record<EditFeedHttpLocale, EditFeedHttpStrings> = {
  zh: {
    panelTitle: "高级抓取选项",
    summaryFollowGlobal: "跟随全局",
    summaryOverridden: (count) => `已覆写 ${count} 项`,
    userAgentLabel: "自定义 User-Agent",
    userAgentPlaceholder: "留空以使用默认浏览器 User-Agent",
    clearUserAgent: "清空自定义 User-Agent",
    cookieLabel: "Cookie",
    cookiePlaceholder: "例如 session=abc; token=xyz",
    showCookie: "显示 Cookie",
    hideCookie: "隐藏 Cookie",
    headersLabel: "附加自定义请求头",
    headerNamePlaceholder: "Header-Name",
    headerValuePlaceholder: "Value",
    headerNameAria: (index) => `第 ${index + 1} 行请求头名称`,
    headerValueAria: (index) => `第 ${index + 1} 行请求头值`,
    addHeader: "+ 添加请求头",
    removeHeader: "删除请求头",
    proxyLabel: "单源代理覆写",
    proxyFollowGlobal: "跟随全局",
    proxyDirect: "强制直连",
    proxyCustom: "自定义代理",
    proxyUrlLabel: "自定义代理地址",
    proxyUrlPlaceholder: "http://127.0.0.1:7890 或 socks5h://127.0.0.1:1080",
    ignoreCacheLabel: "跳过 HTTP 缓存",
    ignoreCacheDesc: "刷新时忽略 ETag 与 Last-Modified，强制拉取最新内容",
    errEmptyHeaderName: "附加请求头名称不能为空",
    errInvalidHeaderName: (name) => `请求头名称不合法：${name}`,
    errEmptyProxyUrl: "请填写自定义代理地址",
    errInvalidProxyProtocol:
      "代理地址协议不受支持，仅支持 http://、https://、socks5://、socks5h://",
  },
  en: {
    panelTitle: "Advanced Fetch Options",
    summaryFollowGlobal: "Follow global",
    summaryOverridden: (count) => `${count} overridden`,
    userAgentLabel: "Custom User-Agent",
    userAgentPlaceholder: "Leave blank to use default browser User-Agent",
    clearUserAgent: "Clear custom User-Agent",
    cookieLabel: "Cookie",
    cookiePlaceholder: "e.g. session=abc; token=xyz",
    showCookie: "Show Cookie",
    hideCookie: "Hide Cookie",
    headersLabel: "Additional Custom Headers",
    headerNamePlaceholder: "Header-Name",
    headerValuePlaceholder: "Value",
    headerNameAria: (index) => `Custom header ${index + 1} name`,
    headerValueAria: (index) => `Custom header ${index + 1} value`,
    addHeader: "+ Add header",
    removeHeader: "Remove header",
    proxyLabel: "Per-Feed Proxy Override",
    proxyFollowGlobal: "Follow global",
    proxyDirect: "Direct",
    proxyCustom: "Custom proxy",
    proxyUrlLabel: "Custom proxy URL",
    proxyUrlPlaceholder: "http://127.0.0.1:7890 or socks5h://127.0.0.1:1080",
    ignoreCacheLabel: "Ignore HTTP cache",
    ignoreCacheDesc:
      "Skip ETag and Last-Modified headers on refresh to always fetch fresh content",
    errEmptyHeaderName: "Custom header name cannot be empty",
    errInvalidHeaderName: (name) => `Invalid custom header name: ${name}`,
    errEmptyProxyUrl: "Custom proxy URL is required",
    errInvalidProxyProtocol:
      "Unsupported proxy protocol. Use http://, https://, socks5://, or socks5h://",
  },
  ja: {
    panelTitle: "高度な取得オプション",
    summaryFollowGlobal: "グローバル設定",
    summaryOverridden: (count) => `${count} 件を上書き`,
    userAgentLabel: "カスタム User-Agent",
    userAgentPlaceholder: "空欄の場合はデフォルトのブラウザ User-Agent を使用",
    clearUserAgent: "カスタム User-Agent をクリア",
    cookieLabel: "Cookie",
    cookiePlaceholder: "例: session=abc; token=xyz",
    showCookie: "Cookie を表示",
    hideCookie: "Cookie を隠す",
    headersLabel: "追加カスタムヘッダー",
    headerNamePlaceholder: "Header-Name",
    headerValuePlaceholder: "Value",
    headerNameAria: (index) => `カスタムヘッダー ${index + 1} の名前`,
    headerValueAria: (index) => `カスタムヘッダー ${index + 1} の値`,
    addHeader: "+ ヘッダーを追加",
    removeHeader: "ヘッダーを削除",
    proxyLabel: "フィード個別プロキシ",
    proxyFollowGlobal: "グローバル設定",
    proxyDirect: "直接接続",
    proxyCustom: "カスタムプロキシ",
    proxyUrlLabel: "カスタムプロキシ URL",
    proxyUrlPlaceholder:
      "http://127.0.0.1:7890 または socks5h://127.0.0.1:1080",
    ignoreCacheLabel: "HTTP キャッシュを無視",
    ignoreCacheDesc:
      "更新時に ETag と Last-Modified を無視し、常に最新の内容を取得します",
    errEmptyHeaderName: "カスタムヘッダー名を入力してください",
    errInvalidHeaderName: (name) => `無効なヘッダー名です: ${name}`,
    errEmptyProxyUrl: "カスタムプロキシ URL を入力してください",
    errInvalidProxyProtocol:
      "未対応のプロキシプロトコルです。http://、https://、socks5://、socks5h:// を指定してください",
  },
};

export function resolveEditFeedHttpLocale(
  language?: string | null,
): EditFeedHttpLocale {
  const lower = (language ?? "").trim().toLowerCase();
  if (lower.startsWith("zh")) return "zh";
  if (lower.startsWith("ja")) return "ja";
  return "en";
}

export function getEditFeedHttpStrings(
  language?: string | null,
): EditFeedHttpStrings {
  return STRINGS[resolveEditFeedHttpLocale(language)];
}
