export type FeedErrorCategory =
  | "not_found"
  | "rate_limited"
  | "timeout_network"
  | "parse_error"
  | "tls_ssl"
  | "other";

export type FeedErrorSeverity = "permanent" | "transient" | "format";

export interface FeedErrorDiagnostic {
  category: FeedErrorCategory;
  label: string;
  chipLabel: string;
  severity: FeedErrorSeverity;
  advice: string;
}

export interface FeedHealthDiagnosticsCopy {
  allLabel: string;
  filterGroupAria: string;
  advicePrefix: string;
  showRawError: string;
  hideRawError: string;
  emptyFiltered: string;
  clearFilter: string;
}

export const FEED_ERROR_CATEGORY_ORDER: readonly FeedErrorCategory[] = [
  "not_found",
  "rate_limited",
  "timeout_network",
  "parse_error",
  "tls_ssl",
  "other",
];

type DiagnosticsLocale = "zh" | "ja" | "en";

function resolveDiagnosticsLocale(lang: string): DiagnosticsLocale {
  const normalized = lang.toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

function classifyByErrorClass(
  lastErrorClass?: string | null,
): FeedErrorCategory | null {
  switch (lastErrorClass) {
    case "not_found":
    case "gone":
      return "not_found";
    case "rate_limited":
      return "rate_limited";
    case "timeout":
    case "network_error":
      return "timeout_network";
    case "parse_error":
      return "parse_error";
    case "tls_error":
      return "tls_ssl";
    default:
      return null;
  }
}

export function classifyFeedError(
  lastError?: string | null,
  lastErrorClass?: string | null,
): FeedErrorCategory {
  const text = (lastError ?? "").trim();
  if (text) {
    if (
      /\b(404|410)\b|not[\s_-]*found|\bgone\b|does\s+not\s+exist|no\s+longer\s+exists/i.test(
        text,
      )
    ) {
      return "not_found";
    }
    if (
      /\b(429|403)\b|rate[\s_-]*limit|too\s+many\s+requests|\bforbidden\b|cloudflare|captcha|anti[\s_-]*bot|\bblocked\b/i.test(
        text,
      )
    ) {
      return "rate_limited";
    }
    if (
      /\b(tls|ssl|x509|cert|certificate|handshake)\b|self[\s_-]*signed|expired\s+cert/i.test(
        text,
      )
    ) {
      return "tls_ssl";
    }
    if (
      /\b(xml|rss|atom|json|utf-?8)\b|\bpars(e|ing)\b|\bdecod(e|ing)\b|malformed|syntax\s*error|unexpected\s*(token|eof|character)|invalid\s*feed|not\s+a\s+valid\s+feed/i.test(
        text,
      )
    ) {
      return "parse_error";
    }
    if (
      /timeout|timed[\s_-]*out|\bdns\b|enotfound|econnrefused|econnreset|connection\s*(refused|reset|closed|aborted)|network|unreachable|\bsocket\b|host\s*lookup|connect\s*error|broken\s*pipe/i.test(
        text,
      )
    ) {
      return "timeout_network";
    }
  }

  const fromClass = classifyByErrorClass(lastErrorClass);
  if (fromClass) return fromClass;
  return "other";
}

export function getFeedErrorDiagnostic(
  category: FeedErrorCategory,
  lang: string,
): FeedErrorDiagnostic {
  const locale = resolveDiagnosticsLocale(lang);
  switch (category) {
    case "not_found":
      if (locale === "zh") {
        return {
          category,
          label: "链接失效 (404/410)",
          chipLabel: "链接失效 404/410",
          severity: "permanent",
          advice:
            "站点可能已更换订阅地址或停更，可先点击编辑核对新链接，确认失效后取消订阅。",
        };
      }
      if (locale === "ja") {
        return {
          category,
          label: "リンク切れ (404/410)",
          chipLabel: "リンク切れ 404/410",
          severity: "permanent",
          advice:
            "フィードの URL が変更されたか終了した可能性があります。編集から新しい URL を確認するか、購読解除を検討してください。",
        };
      }
      return {
        category,
        label: "Link broken (404/410)",
        chipLabel: "Broken 404/410",
        severity: "permanent",
        advice:
          "The feed URL may have moved or been retired. Check for a new address or unsubscribe.",
      };
    case "rate_limited":
      if (locale === "zh") {
        return {
          category,
          label: "访问限流 (429/403)",
          chipLabel: "访问限流 429/403",
          severity: "transient",
          advice:
            "多为暂时限流或防爬拦截，建议稍后重试或适当拉长刷新间隔，不必急着退订。",
        };
      }
      if (locale === "ja") {
        return {
          category,
          label: "アクセス制限 (429/403)",
          chipLabel: "アクセス制限 429/403",
          severity: "transient",
          advice:
            "一時的なレート制限やボット対策によるブロックの可能性が高いです。時間をおいて再試行するか、更新間隔を長めに設定してください。",
        };
      }
      return {
        category,
        label: "Rate limited (429/403)",
        chipLabel: "Rate limited 429/403",
        severity: "transient",
        advice:
          "Usually temporary throttling or bot protection. Retry later or reduce refresh frequency before unsubscribing.",
      };
    case "timeout_network":
      if (locale === "zh") {
        return {
          category,
          label: "连接超时 / 网络波动",
          chipLabel: "连接超时",
          severity: "transient",
          advice:
            "多为临时网络波动或源站响应较慢，建议稍后重试，若长期不可达再考虑暂停或退订。",
        };
      }
      if (locale === "ja") {
        return {
          category,
          label: "接続タイムアウト / ネットワーク障害",
          chipLabel: "タイムアウト",
          severity: "transient",
          advice:
            "一時的なネットワーク不安定や配信元の応答遅延が考えられます。時間をおいて再試行してください。",
        };
      }
      return {
        category,
        label: "Timeout / network",
        chipLabel: "Timeout / network",
        severity: "transient",
        advice:
          "Likely a transient network hiccup or slow origin server. Retry later before unsubscribing.",
      };
    case "parse_error":
      if (locale === "zh") {
        return {
          category,
          label: "解析异常",
          chipLabel: "解析异常",
          severity: "format",
          advice:
            "源站返回的不是标准 RSS/Atom 内容（可能是网页或格式错误），可点击编辑检查订阅地址。",
        };
      }
      if (locale === "ja") {
        return {
          category,
          label: "解析エラー",
          chipLabel: "解析エラー",
          severity: "format",
          advice:
            "応答が有効な RSS/Atom XML ではありません（HTML ページや形式エラーの可能性があります）。編集からフィード URL を確認してください。",
        };
      }
      return {
        category,
        label: "Parse error",
        chipLabel: "Parse error",
        severity: "format",
        advice:
          "The response is not valid RSS/Atom XML (it may be an HTML page). Edit the feed to verify its URL.",
      };
    case "tls_ssl":
      if (locale === "zh") {
        return {
          category,
          label: "证书异常 (TLS/SSL)",
          chipLabel: "证书异常",
          severity: "format",
          advice:
            "源站 HTTPS 证书过期或配置有误，通常需等待站长续期，可先暂停刷新稍后再试。",
        };
      }
      if (locale === "ja") {
        return {
          category,
          label: "証明書エラー (TLS/SSL)",
          chipLabel: "TLS / SSL",
          severity: "format",
          advice:
            "サイトの HTTPS 証明書が期限切れまたは設定不備です。更新されるまで一時停止するか、後ほど再試行してください。",
        };
      }
      return {
        category,
        label: "Certificate error (TLS/SSL)",
        chipLabel: "TLS / SSL",
        severity: "format",
        advice:
          "The site's HTTPS certificate is expired or misconfigured. Pause or retry once the site renews it.",
      };
    case "other":
      if (locale === "zh") {
        return {
          category,
          label: "其他异常",
          chipLabel: "其他异常",
          severity: "format",
          advice:
            "源站返回了异常状态，建议先点击重试，若持续失败可展开原始报错排查或暂停该源。",
        };
      }
      if (locale === "ja") {
        return {
          category,
          label: "その他のエラー",
          chipLabel: "その他",
          severity: "format",
          advice:
            "配信元から予期しないエラーが返されました。まず再試行し、解消しない場合は元のエラー詳細を確認してください。",
        };
      }
      return {
        category,
        label: "Other error",
        chipLabel: "Other",
        severity: "format",
        advice:
          "The origin returned an unexpected error. Try retrying first, or inspect the raw error details.",
      };
  }
}

export function countErrorCategories(
  items: ReadonlyArray<{
    fetchError?: string | null;
    lastErrorClass?: string | null;
    last_error?: string | null;
  }>,
): Record<FeedErrorCategory, number> {
  const counts: Record<FeedErrorCategory, number> = {
    not_found: 0,
    rate_limited: 0,
    timeout_network: 0,
    parse_error: 0,
    tls_ssl: 0,
    other: 0,
  };
  for (const item of items) {
    const raw = item.fetchError ?? item.last_error ?? null;
    const cat = classifyFeedError(raw, item.lastErrorClass);
    counts[cat] += 1;
  }
  return counts;
}

export function getFeedHealthDiagnosticsCopy(
  lang: string,
): FeedHealthDiagnosticsCopy {
  const locale = resolveDiagnosticsLocale(lang);
  if (locale === "zh") {
    return {
      allLabel: "全部",
      filterGroupAria: "按错误类型筛选",
      advicePrefix: "建议：",
      showRawError: "查看原始报错",
      hideRawError: "收起原始报错",
      emptyFiltered: "当前错误类型下没有失败的订阅源。",
      clearFilter: "查看全部失败源",
    };
  }
  if (locale === "ja") {
    return {
      allLabel: "すべて",
      filterGroupAria: "エラー種別で絞り込み",
      advicePrefix: "対処案：",
      showRawError: "元のエラーを表示",
      hideRawError: "元のエラーを隠す",
      emptyFiltered: "このエラー種別に一致する失敗フィードはありません。",
      clearFilter: "すべての失敗フィードを表示",
    };
  }
  return {
    allLabel: "All",
    filterGroupAria: "Filter by error type",
    advicePrefix: "Advice: ",
    showRawError: "View raw error",
    hideRawError: "Hide raw error",
    emptyFiltered: "No failing feeds match this error type.",
    clearFilter: "Show all failing feeds",
  };
}
