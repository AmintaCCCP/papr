export interface ReadingAnalyticsSignalCopy {
  viewSwitchAria: string;
  viewDuration: string;
  viewSignal: string;
  highNoiseTitle: string;
  highNoiseSubtitle: string;
  highValueTitle: string;
  highValueSubtitle: string;
  highNoiseEmpty: string;
  highValueEmpty: string;
  signalErrorTitle: string;
  signalErrorDesc: string;
  retry: string;
  recentSummary: (recent: number, unread: number, days: number) => string;
  allTimeSummary: (total: number, unread: number) => string;
  readRateLabel: (percent: number) => string;
  pauseFeed: string;
  resumeFeed: string;
  slowToDaily: string;
  alreadyDaily: string;
  unsubscribe: string;
  pausedToast: (title: string) => string;
  resumedToast: (title: string) => string;
  slowedToDailyToast: (title: string) => string;
  unsubscribedToast: (title: string) => string;
  pausedBadge: string;
}

export function getReadingAnalyticsSignalCopy(
  language: string | undefined,
): ReadingAnalyticsSignalCopy {
  const lang = (language ?? "en").toLowerCase();
  if (lang.startsWith("zh")) {
    return {
      viewSwitchAria: "阅读统计视图切换",
      viewDuration: "阅读时长",
      viewSignal: "订阅源信噪比",
      highNoiseTitle: "高噪低读榜",
      highNoiseSubtitle: "发文频密但很少点开，可一键降噪",
      highValueTitle: "高价值精读榜",
      highValueSubtitle: "近期高阅读率的优质订阅源",
      highNoiseEmpty: "当前没有高噪低读订阅源，信息流很清爽。",
      highValueEmpty: "暂无足够阅读记录以生成高价值精读榜。",
      signalErrorTitle: "加载订阅源信噪比失败",
      signalErrorDesc: "无法获取订阅源健康统计，请稍后重试。",
      retry: "重试",
      recentSummary: (recent, unread, days) =>
        `近 ${days} 天 ${recent} 篇 · 未读 ${unread}`,
      allTimeSummary: (total, unread) => `历史共 ${total} 篇 · 未读 ${unread}`,
      readRateLabel: (percent) => `阅读率 ${percent}%`,
      pauseFeed: "暂停抓取",
      resumeFeed: "恢复抓取",
      slowToDaily: "降频至每日",
      alreadyDaily: "已降频",
      unsubscribe: "取消订阅",
      pausedToast: (title) => `已暂停抓取「${title}」`,
      resumedToast: (title) => `已恢复抓取「${title}」`,
      slowedToDailyToast: (title) => `已将「${title}」降频至每日抓取`,
      unsubscribedToast: (title) => `已取消订阅「${title}」`,
      pausedBadge: "已暂停",
    };
  }
  if (lang.startsWith("ja")) {
    return {
      viewSwitchAria: "読書統計ビュー切替",
      viewDuration: "読書時間",
      viewSignal: "購読シグナル比",
      highNoiseTitle: "高ノイズ・低既読",
      highNoiseSubtitle: "投稿が多く未読が溜まりやすいフィード",
      highValueTitle: "高価値・精読フィード",
      highValueSubtitle: "既読率が高い良質なフィード",
      highNoiseEmpty: "高ノイズなフィードはありません。とてもクリーンです。",
      highValueEmpty:
        "精読ランキングを表示するための読書データが不足しています。",
      signalErrorTitle: "購読シグナル比の読み込みに失敗しました",
      signalErrorDesc:
        "フィード統計を取得できませんでした。再試行してください。",
      retry: "再試行",
      recentSummary: (recent, unread, days) =>
        `直近${days}日 ${recent}件 · 未読 ${unread}`,
      allTimeSummary: (total, unread) => `累計 ${total}件 · 未読 ${unread}`,
      readRateLabel: (percent) => `既読率 ${percent}%`,
      pauseFeed: "取得を一時停止",
      resumeFeed: "取得を再開",
      slowToDaily: "1日1回に変更",
      alreadyDaily: "日次設定済み",
      unsubscribe: "購読解除",
      pausedToast: (title) => `「${title}」の取得を一時停止しました`,
      resumedToast: (title) => `「${title}」の取得を再開しました`,
      slowedToDailyToast: (title) => `「${title}」を1日1回更新に変更しました`,
      unsubscribedToast: (title) => `「${title}」の購読を解除しました`,
      pausedBadge: "一時停止中",
    };
  }
  return {
    viewSwitchAria: "Reading analytics view",
    viewDuration: "Reading time",
    viewSignal: "Feed signal",
    highNoiseTitle: "High-noise, low-read",
    highNoiseSubtitle: "Frequent updates with low open rate — quiet them fast",
    highValueTitle: "High-value reads",
    highValueSubtitle: "Feeds you consistently open and finish",
    highNoiseEmpty: "No high-noise feeds right now — your inbox is clean.",
    highValueEmpty: "Not enough reading activity yet to rank high-value feeds.",
    signalErrorTitle: "Failed to load feed signal stats",
    signalErrorDesc: "Could not read feed health metrics. Try again.",
    retry: "Retry",
    recentSummary: (recent, unread, days) =>
      `${recent} in ${days}d · ${unread} unread`,
    allTimeSummary: (total, unread) => `${total} all-time · ${unread} unread`,
    readRateLabel: (percent) => `${percent}% read`,
    pauseFeed: "Pause",
    resumeFeed: "Resume",
    slowToDaily: "Daily",
    alreadyDaily: "Daily ✓",
    unsubscribe: "Unsubscribe",
    pausedToast: (title) => `Paused “${title}”`,
    resumedToast: (title) => `Resumed “${title}”`,
    slowedToDailyToast: (title) => `Set “${title}” to daily refresh`,
    unsubscribedToast: (title) => `Unsubscribed from “${title}”`,
    pausedBadge: "Paused",
  };
}
