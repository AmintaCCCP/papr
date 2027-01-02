(() => {
  if (window.navigator.standalone === true) {
    document.documentElement.classList.add("is-standalone");
  }

  const I18N = {
    zh: {
      unread: "未读",
      all: "全部文章",
      starred: "星标收藏",
      readLater: "稍后读",
      folders: "分类文件夹",
      feeds: "订阅源",
      searchPlaceholder: "搜索文章…",
      searchLabel: "搜索文章",
      empty: "暂无文章",
      loadMore: "加载更多",
      noIntegrations: "未在电脑端配置任何启用的集成",
      shareTitle: "分享到集成",
      cancel: "取消",
      translate: "翻译",
      original: "原文",
      bilingual: "双语",
      translation: "译文",
      translating: "翻译中…",
      bilingualBadge: "双语",
      highlights: "高亮笔记",
      highlightsEmpty: "还没有保存的高亮笔记",
      highlightsLoadError: "无法加载高亮笔记",
      highlightNoteTitle: "高亮笔记",
      highlightEditTitle: "编辑高亮笔记",
      highlightNoteOpen: "{{text}}（查看高亮笔记）",
      highlightEditOpen: "{{text}}（编辑高亮）",
      highlightNotFound: "在当前视图中未能定位到该高亮原文",
      highlightViewOriginal: "查看原文",
      highlightAction: "划线",
      highlightNoteAction: "记笔记",
      highlightNotePlaceholder: "写下你的想法或批注…",
      highlightSave: "保存",
      highlightDelete: "删除",
      highlightEdit: "编辑",
      highlightSaved: "已保存高亮",
      highlightUpdated: "已更新高亮",
      highlightDeleted: "已删除高亮",
      highlightDeleteTitle: "删除高亮",
      highlightDeleteConfirm: "确定要删除这条高亮及批注吗？",
      highlightColorLabel: "高亮颜色",
      highlightSelectionLabel: "划词高亮工具栏",
      highlightNoteInputLabel: "批注内容",
      hlColorYellow: "黄色",
      hlColorGreen: "绿色",
      hlColorBlue: "蓝色",
      hlColorPink: "粉色",
      hlColorPurple: "紫色",
      backToTop: "回到顶部",
      readingProgress: "阅读进度",
      summarize: "总结",
      summarizing: "总结中…",
      aiSummary: "AI 总结",
      star: "收藏",
      starredBtn: "已收藏",
      copy: "复制链接",
      copied: "已复制文章链接",
      copyFail: "复制失败",
      open: "浏览器",
      share: "集成",
      prevArticle: "上一篇",
      nextArticle: "下一篇",
      openApp: "点击打开应用",
      noUrl: "该文章没有原文链接",
      markAllConfirm: "将当前分类全部标为已读？",
      markedAllRead: "已全部标为已读",
      synced: "已同步",
      sentTo: "已发送到 {{name}}",
      fulltextDone: "已提取全文",
      translatedBadge: "已翻译",
      dedup: "AI 去重",
      dedupScanning: "正在分析 {{count}} 篇…",
      dedupMerging: "正在合并 {{done}}/{{total}}…",
      dedupMerged: "已合并 {{count}} 篇摘要",
      dedupMergedFailed: "已合并 {{merged}} 篇，{{failed}} 个聚类失败",
      dedupNoSimilar: "未发现相似文章",
      dedupFailed: "去重失败",
      dedupUnsupported: "星标与稍后读视图不支持 AI 去重",
      dedupRunning: "已有去重任务正在进行",
      dedupCancelled: "已取消去重",
      dedupSearchBlocked: "搜索时无法去重，请先清空搜索",
      dedupDisabled: "桌面端未开启手机端 AI 去重",
      backToSource: "返回：{{title}}",
      mergedBanner: "由 {{count}} 篇相似报道综合整理",
      sourceUnavailable: "该引用原文已被清理或退订",
      briefing: "AI 简报",
      briefingGenerate: "生成简报",
      briefingGenerating: "生成中…",
      briefingEmpty: "还没有简报，点上方「生成简报」",
      briefingLoadError: "无法加载 AI 简报",
      briefingNoArticles: "所选范围内近期没有文章",
      briefingScopeAll: "全部文章",
      briefingScopeUnread: "未读",
      briefingScopeStarred: "星标",
      briefingScopeLabel: "简报范围",
      briefingAiNotConfigured: "电脑端尚未配置 AI 服务",
      briefingAiEmpty: "AI 返回了空内容，请重试",
      briefingAiIncomplete: "AI 输出被截断，请重试",
      briefingAiBudget:
        "本月 AI 预算已用完。请在电脑端调整预算，或等待预算重置",
      briefingDays: "近 {{n}} 天",
      briefingDayOne: "近 1 天",
      briefingDaysLabel: "时间范围",
      expandFolder: "展开文件夹",
      collapseFolder: "折叠文件夹",
      pairTitle: "连接电脑端 Papr",
      pairExpiredTitle: "配对二维码已过期",
      pairExpiredDesc:
        "该配对码已过期或已被使用。请在电脑端「设置 → 同步」点击「刷新二维码」重新扫码，或粘贴 20 位访问 Token。",
      pairAuthDesc:
        "当前会话需要重新配对。请在电脑端「设置 → 同步」刷新二维码，或粘贴 20 位访问 Token。",
      pairTokenLabel: "访问 Token",
      pairTokenPlaceholder: "输入 20 位访问 Token",
      pairSubmit: "验证并连接",
      pairValidating: "正在验证…",
      pairTokenRequired: "请输入访问 Token",
      pairTokenInvalid: "Token 无效，请检查电脑端「设置 → 同步」中的访问 Token",
      pairNeededTitle: "尚未连接到电脑端",
      pairNeededDesc: "请重新扫描电脑端二维码，或手动输入访问 Token。",
      pairOpenBtn: "输入 Token",
      offlineBanner: "无法连接电脑端 Papr（可能已休眠或停止服务）",
      reconnectingBanner: "正在重新连接电脑端…",
      savedViews: "智能视图",
      topics: "专题",
      tags: "标签",
      offlineCachedBadge: "离线可读",
      offlineCachedOnly: "仅看离线缓存",
      offlineCachedView: "离线缓存",
      offlineListBanner: "当前离线，仅显示已缓存文章",
      offlineReaderBanner: "离线阅读 · 显示本地缓存正文",
      offlineUncachedTitle: "该文章尚未离线缓存",
      offlineUncachedDesc:
        "当前无法连接电脑端，且该文章未缓存在本地。你可以返回查看已缓存的离线文章。",
      offlineBackToCached: "返回已缓存列表",
      retry: "重试",
      retrying: "重试中…",
      listLoadErrorTitle: "无法加载文章列表",
      readerLoadErrorTitle: "无法加载文章内容",
      markAllTitle: "全部标为已读",
      markAllConfirmBtn: "确认标为已读",
      errNetworkOffline:
        "无法连接电脑端，请确认桌面应用正在运行且处于同一局域网",
      errTimeout: "请求超时，电脑端可能已休眠或网络较慢",
      errNoAiKey:
        "电脑端尚未配置 AI 服务，请在「设置 → AI 与模型」中填写 API Key",
      errNoArticleBody: "该文章没有可供处理的正文内容",
      errAiEmpty: "AI 返回了空内容，请重试",
      errAiIncomplete: "AI 输出被截断，请重试",
      errAiBudget: "本月 AI 预算已用完。请在电脑端调整预算，或等待预算重置",
      errArticleChanged: "文章内容在处理过程中发生了变化，请重试",
      errNoExtractableContent: "未能从该页面提取到正文",
      errIntegrationUnknown: "该集成未启用或配置已变更，请刷新后重试",
      errUnauthorized: "未授权，请重新配对",
      more: "更多",
      moreActions: "更多操作",
      openInBrowser: "在浏览器中打开",
      removeReadLater: "移出稍后读",
      addedReadLater: "已加入稍后读",
      removedReadLater: "已移出稍后读",
      untitled: "(无标题)",
      close: "关闭",
      categories: "分类",
      unreadOnly: "仅看未读",
      markAllRead: "全部标为已读",
      sync: "同步",
      back: "返回",
      toggleRead: "切换已读状态",
      extractFulltext: "提取全文",
      typography: "阅读排版",
      typoFont: "字体",
      typoSerif: "衬线",
      typoSans: "无衬线",
      typoMono: "等宽",
      typoSize: "字号",
      typoLeading: "行高",
      typoParagraphGap: "段间距",
      typoAlign: "对齐方式",
      typoAlignLeft: "左对齐",
      typoAlignJustify: "两端对齐",
      typoReset: "恢复默认",
      justNow: "刚刚",
      minsAgo: "{{n}}分钟前",
      hoursAgo: "{{n}}小时前",
      daysAgo: "{{n}}天前",
      podcast: "播客",
      podcastPlay: "播放",
      podcastPause: "暂停",
      podcastSeekBack: "-15s 快退 15 秒",
      podcastSeekForward: "+30s 快进 30 秒",
      podcastSpeed: "播放倍速",
      podcastScrub: "播放进度",
      podcastSynced: "已同步",
      podcastSyncing: "同步中…",
      podcastSyncOffline: "离线 · 待同步",
      podcastLoadError: "音频加载失败或缓冲超时",
      podcastShowNotes: "节目简介",
      podcastEpisodeGuide: "单集导读",
      podcastDeepRead: "深度精读",
      podcastMiniPlayer: "迷你播客播放器",
      podcastCloseMini: "关闭播放器",
      swipeMarkRead: "标为已读",
      swipeMarkUnread: "标为未读",
      swipeMarkedRead: "已标为已读",
      swipeMarkedUnread: "已标为未读",
      swipeReadLater: "稍后阅读",
      swipeSavedReadLater: "已加稍后阅读",
      swipeStarred: "已收藏",
      swipeUnstarred: "已取消收藏",
      articleActions: "文章操作",
      starAction: "收藏",
      unstarAction: "取消收藏",
      undo: "撤销",
      pullToRefresh: "下拉刷新",
      releaseToRefresh: "松手刷新订阅流",
      refreshing: "正在同步…",
    },
    en: {
      unread: "Unread",
      all: "All Articles",
      starred: "Starred",
      readLater: "Read Later",
      folders: "Folders",
      feeds: "Feeds",
      searchPlaceholder: "Search articles…",
      searchLabel: "Search articles",
      empty: "No articles",
      loadMore: "Load more",
      noIntegrations: "No enabled integrations configured on desktop",
      shareTitle: "Share to Integration",
      cancel: "Cancel",
      translate: "Translate",
      original: "Original",
      bilingual: "Bilingual",
      translation: "Translation",
      translating: "Translating…",
      bilingualBadge: "Bilingual",
      highlights: "Highlights",
      highlightsEmpty: "No highlights saved yet",
      highlightsLoadError: "Couldn't load highlights",
      highlightNoteTitle: "Highlight Note",
      highlightEditTitle: "Edit Highlight Note",
      highlightNoteOpen: "{{text}} (View highlight note)",
      highlightEditOpen: "{{text}} (Edit highlight)",
      highlightNotFound: "Couldn't locate this highlight in the current view",
      highlightViewOriginal: "View Original",
      highlightAction: "Highlight",
      highlightNoteAction: "Note",
      highlightNotePlaceholder: "Add a note…",
      highlightSave: "Save",
      highlightDelete: "Delete",
      highlightEdit: "Edit",
      highlightSaved: "Highlight saved",
      highlightUpdated: "Highlight updated",
      highlightDeleted: "Highlight deleted",
      highlightDeleteTitle: "Delete highlight",
      highlightDeleteConfirm: "Delete this highlight and its note?",
      highlightColorLabel: "Highlight color",
      highlightSelectionLabel: "Highlight selection toolbar",
      highlightNoteInputLabel: "Highlight note",
      hlColorYellow: "Yellow",
      hlColorGreen: "Green",
      hlColorBlue: "Blue",
      hlColorPink: "Pink",
      hlColorPurple: "Purple",
      backToTop: "Back to top",
      readingProgress: "Reading progress",
      summarize: "Summary",
      summarizing: "Summarizing…",
      aiSummary: "AI Summary",
      star: "Star",
      starredBtn: "Starred",
      copy: "Copy Link",
      copied: "Article link copied",
      copyFail: "Copy failed",
      open: "Browser",
      share: "Share",
      prevArticle: "Previous article",
      nextArticle: "Next article",
      openApp: "Open App",
      noUrl: "Article has no URL",
      markAllConfirm: "Mark all articles in this view as read?",
      markedAllRead: "Marked all as read",
      synced: "Synced",
      sentTo: "Sent to {{name}}",
      fulltextDone: "Full text extracted",
      translatedBadge: "Translated",
      dedup: "AI dedup",
      dedupScanning: "Analyzing {{count}} articles…",
      dedupMerging: "Merging {{done}}/{{total}}…",
      dedupMerged: "Merged {{count}} digests",
      dedupMergedFailed: "Merged {{merged}}, {{failed}} cluster(s) failed",
      dedupNoSimilar: "No similar articles found",
      dedupFailed: "Dedup failed",
      dedupUnsupported: "AI dedup is unavailable for Starred and Read Later",
      dedupRunning: "A dedup run is already in progress",
      dedupCancelled: "Dedup cancelled",
      dedupSearchBlocked: "Clear the search before running dedup",
      dedupDisabled: "AI dedup is disabled for the mobile web service",
      backToSource: "Back to {{title}}",
      mergedBanner: "Synthesized from {{count}} overlapping articles",
      sourceUnavailable: "Original article was purged or unsubscribed",
      briefing: "AI Briefing",
      briefingGenerate: "Generate",
      briefingGenerating: "Generating…",
      briefingEmpty: "No briefings yet. Tap Generate above.",
      briefingLoadError: "Couldn't load AI briefings",
      briefingNoArticles: "No recent articles in this scope",
      briefingScopeAll: "All articles",
      briefingScopeUnread: "Unread",
      briefingScopeStarred: "Starred",
      briefingScopeLabel: "Briefing scope",
      briefingAiNotConfigured: "No AI provider is set up on the desktop",
      briefingAiEmpty: "The AI returned nothing. Try again",
      briefingAiIncomplete: "The AI reply was cut off. Try again",
      briefingAiBudget:
        "This month's AI budget is used up. Change the budget on the desktop, or wait for it to reset",
      briefingDays: "Last {{n}} days",
      briefingDayOne: "Last 1 day",
      briefingDaysLabel: "Time range",
      expandFolder: "Expand folder",
      collapseFolder: "Collapse folder",
      pairTitle: "Pair with desktop Papr",
      pairExpiredTitle: "Pairing code expired",
      pairExpiredDesc:
        "This QR pairing code has expired or was already used. Click Refresh QR code in desktop Settings → Sync to scan a new one, or paste the 20-character access token below.",
      pairAuthDesc:
        "Your session needs to be paired again. Refresh the QR code in desktop Settings → Sync, or paste the 20-character access token below.",
      pairTokenLabel: "Access token",
      pairTokenPlaceholder: "Paste 20-character token",
      pairSubmit: "Connect",
      pairValidating: "Verifying…",
      pairTokenRequired: "Please enter the access token",
      pairTokenInvalid:
        "Invalid token. Check the access token in desktop Settings → Sync.",
      pairNeededTitle: "Pairing required",
      pairNeededDesc:
        "Scan a fresh QR code from desktop Settings or enter your access token.",
      pairOpenBtn: "Enter token",
      offlineBanner: "Desktop host unreachable — Papr may be asleep or stopped",
      reconnectingBanner: "Reconnecting to desktop…",
      savedViews: "Smart Views",
      topics: "Topics",
      tags: "Tags",
      offlineCachedBadge: "Offline ready",
      offlineCachedOnly: "Cached only",
      offlineCachedView: "Offline Cache",
      offlineListBanner: "Offline — showing cached articles",
      offlineReaderBanner: "Offline reading · local cached copy",
      offlineUncachedTitle: "Article not cached offline",
      offlineUncachedDesc:
        "Desktop host is unreachable and this article is not cached locally yet. Return to browse cached articles.",
      offlineBackToCached: "Back to cached list",
      retry: "Retry",
      retrying: "Retrying…",
      listLoadErrorTitle: "Couldn't load articles",
      readerLoadErrorTitle: "Couldn't load article",
      markAllTitle: "Mark all as read",
      markAllConfirmBtn: "Mark all read",
      errNetworkOffline:
        "Could not reach desktop Papr. Make sure it is running on the same network.",
      errTimeout:
        "Request timed out. The desktop host may be asleep or unreachable.",
      errNoAiKey:
        "No AI provider is configured on desktop. Add an API key in Settings → AI & Models.",
      errNoArticleBody: "This article has no body text to process.",
      errAiEmpty: "The AI returned an empty response. Try again.",
      errAiIncomplete: "The AI reply was cut off. Try again.",
      errAiBudget:
        "This month's AI budget is used up. Adjust the budget on desktop or wait for it to reset.",
      errArticleChanged: "The article changed while processing. Try again.",
      errNoExtractableContent:
        "Couldn't extract readable content from this page.",
      errIntegrationUnknown:
        "This integration is disabled or no longer configured.",
      errUnauthorized: "Unauthorized — please pair again.",
      more: "More",
      moreActions: "More Actions",
      openInBrowser: "Open in Browser",
      removeReadLater: "Remove from Read Later",
      addedReadLater: "Added to Read Later",
      removedReadLater: "Removed from Read Later",
      untitled: "(Untitled)",
      close: "Close",
      categories: "Categories",
      unreadOnly: "Unread only",
      markAllRead: "Mark all read",
      sync: "Sync",
      back: "Back",
      toggleRead: "Toggle read",
      extractFulltext: "Extract full text",
      typography: "Reading appearance",
      typoFont: "Font",
      typoSerif: "Serif",
      typoSans: "Sans",
      typoMono: "Mono",
      typoSize: "Font size",
      typoLeading: "Line spacing",
      typoParagraphGap: "Paragraph spacing",
      typoAlign: "Alignment",
      typoAlignLeft: "Left",
      typoAlignJustify: "Justify",
      typoReset: "Reset",
      justNow: "now",
      minsAgo: "{{n}}m",
      hoursAgo: "{{n}}h",
      daysAgo: "{{n}}d",
      podcast: "Podcast",
      podcastPlay: "Play",
      podcastPause: "Pause",
      podcastSeekBack: "-15s Rewind 15 seconds",
      podcastSeekForward: "+30s Forward 30 seconds",
      podcastSpeed: "Playback speed",
      podcastScrub: "Playback progress",
      podcastSynced: "Synced",
      podcastSyncing: "Syncing…",
      podcastSyncOffline: "Offline · Pending",
      podcastLoadError: "Audio failed to load or stalled",
      podcastShowNotes: "Show Notes",
      podcastEpisodeGuide: "Episode Guide",
      podcastDeepRead: "Deep Read",
      podcastMiniPlayer: "Podcast mini player",
      podcastCloseMini: "Close mini player",
      swipeMarkRead: "Mark read",
      swipeMarkUnread: "Mark unread",
      swipeMarkedRead: "Marked as read",
      swipeMarkedUnread: "Marked as unread",
      swipeReadLater: "Read later",
      swipeSavedReadLater: "In Read Later",
      swipeStarred: "Starred",
      swipeUnstarred: "Removed star",
      articleActions: "Article actions",
      starAction: "Star",
      unstarAction: "Remove star",
      undo: "Undo",
      pullToRefresh: "Pull to refresh",
      releaseToRefresh: "Release to refresh",
      refreshing: "Syncing…",
    },
    ja: {
      unread: "未読",
      all: "すべて",
      starred: "スター付き",
      readLater: "あとで読む",
      folders: "フォルダ",
      feeds: "フィード",
      searchPlaceholder: "記事を検索…",
      searchLabel: "記事を検索",
      empty: "記事がありません",
      loadMore: "もっと読み込む",
      noIntegrations: "PC側で有効な連携が設定されていません",
      shareTitle: "連携サービスへ共有",
      cancel: "キャンセル",
      translate: "翻訳",
      original: "原文",
      bilingual: "対訳",
      translation: "翻訳文",
      translating: "翻訳中…",
      bilingualBadge: "対訳",
      highlights: "ハイライト",
      highlightsEmpty: "保存されたハイライトはありません",
      highlightsLoadError: "ハイライトを読み込めませんでした",
      highlightNoteTitle: "ハイライトのメモ",
      highlightEditTitle: "ハイライトを編集",
      highlightNoteOpen: "{{text}}（ハイライトのメモを表示）",
      highlightEditOpen: "{{text}}（ハイライトを編集）",
      highlightNotFound:
        "現在の表示ではこのハイライトの位置を見つけられませんでした",
      highlightViewOriginal: "原文を表示",
      highlightAction: "ハイライト",
      highlightNoteAction: "メモ",
      highlightNotePlaceholder: "メモを入力…",
      highlightSave: "保存",
      highlightDelete: "削除",
      highlightEdit: "編集",
      highlightSaved: "ハイライトを保存しました",
      highlightUpdated: "ハイライトを更新しました",
      highlightDeleted: "ハイライトを削除しました",
      highlightDeleteTitle: "ハイライトを削除",
      highlightDeleteConfirm: "このハイライトとメモを削除しますか？",
      highlightColorLabel: "ハイライトの色",
      highlightSelectionLabel: "ハイライトツールバー",
      highlightNoteInputLabel: "メモの内容",
      hlColorYellow: "黄色",
      hlColorGreen: "緑",
      hlColorBlue: "青",
      hlColorPink: "ピンク",
      hlColorPurple: "紫",
      backToTop: "先頭に戻る",
      readingProgress: "読書進捗",
      summarize: "要約",
      summarizing: "要約中…",
      aiSummary: "AI 要約",
      star: "お気に入り",
      starredBtn: "保存済み",
      copy: "リンクをコピー",
      copied: "リンクをコピーしました",
      copyFail: "コピーに失敗しました",
      open: "ブラウザ",
      share: "共有",
      prevArticle: "前の記事",
      nextArticle: "次の記事",
      openApp: "アプリを開く",
      noUrl: "記事のURLがありません",
      markAllConfirm: "この一覧をすべて既読にしますか？",
      markedAllRead: "すべて既読にしました",
      synced: "同期しました",
      sentTo: "{{name}} に送信しました",
      fulltextDone: "全文を取得しました",
      translatedBadge: "翻訳済み",
      dedup: "AI 重複整理",
      dedupScanning: "{{count}} 件を分析中…",
      dedupMerging: "統合中 {{done}}/{{total}}…",
      dedupMerged: "{{count}} 件のダイジェストを統合しました",
      dedupMergedFailed:
        "{{merged}} 件を統合し、{{failed}} 件のクラスタが失敗しました",
      dedupNoSimilar: "類似記事は見つかりませんでした",
      dedupFailed: "重複整理に失敗しました",
      dedupUnsupported:
        "スター付きとあとで読むでは AI 重複整理を利用できません",
      dedupRunning: "重複整理はすでに実行中です",
      dedupCancelled: "重複整理をキャンセルしました",
      dedupSearchBlocked:
        "検索中は重複整理を実行できません。検索をクリアしてください",
      dedupDisabled: "モバイル Web の AI 重複整理が無効になっています",
      backToSource: "{{title}} に戻る",
      mergedBanner: "{{count}} 件の関連記事を統合",
      sourceUnavailable: "元の記事は削除または購読解除されています",
      briefing: "AI ブリーフィング",
      briefingGenerate: "生成",
      briefingGenerating: "生成中…",
      briefingEmpty:
        "まだブリーフィングがありません。上の「生成」を押してください。",
      briefingLoadError: "AI ブリーフィングを読み込めませんでした",
      briefingNoArticles: "この範囲に最近の記事がありません",
      briefingScopeAll: "すべての記事",
      briefingScopeUnread: "未読",
      briefingScopeStarred: "スター付き",
      briefingScopeLabel: "ブリーフィングの範囲",
      briefingAiNotConfigured: "PC 側で AI が設定されていません",
      briefingAiEmpty: "AI の応答が空でした。もう一度お試しください",
      briefingAiIncomplete:
        "AI の応答が途中で切れました。もう一度お試しください",
      briefingAiBudget:
        "今月の AI 予算を使い切りました。PC 側で予算を変更するか、リセットまでお待ちください",
      briefingDays: "過去 {{n}} 日",
      briefingDayOne: "過去 1 日",
      briefingDaysLabel: "期間",
      expandFolder: "フォルダを展開",
      collapseFolder: "フォルダを折りたたむ",
      pairTitle: "PC 版 Papr とペアリング",
      pairExpiredTitle: "ペアリングコードの期限切れ",
      pairExpiredDesc:
        "この QR ペアリングコードは期限切れまたは使用済みです。PC 側の「設定 → 同期」で「QR コードを更新」を押して再スキャンするか、20 文字のアクセス Token を貼り付けてください。",
      pairAuthDesc:
        "再ペアリングが必要です。PC 側の「設定 → 同期」で QR コードを更新するか、20 文字のアクセス Token を貼り付けてください。",
      pairTokenLabel: "アクセス Token",
      pairTokenPlaceholder: "20 文字の Token を入力",
      pairSubmit: "接続",
      pairValidating: "確認中…",
      pairTokenRequired: "アクセス Token を入力してください",
      pairTokenInvalid:
        "Token が無効です。PC 側の「設定 → 同期」でアクセス Token を確認してください",
      pairNeededTitle: "ペアリングが必要です",
      pairNeededDesc:
        "PC 側の設定から新しい QR コードを読み取るか、アクセス Token を入力してください。",
      pairOpenBtn: "Token を入力",
      offlineBanner:
        "PC 版 Papr に接続できません（スリープ中または停止中の可能性があります）",
      reconnectingBanner: "PC に再接続中…",
      savedViews: "スマートビュー",
      topics: "トピック",
      tags: "タグ",
      offlineCachedBadge: "オフライン可",
      offlineCachedOnly: "キャッシュのみ",
      offlineCachedView: "オフラインキャッシュ",
      offlineListBanner: "オフライン中：キャッシュ済み記事のみ表示",
      offlineReaderBanner: "オフライン閲覧 · ローカルキャッシュ表示中",
      offlineUncachedTitle: "この記事はオフライン未キャッシュです",
      offlineUncachedDesc:
        "PC 版に接続できず、この記事はまだキャッシュされていません。キャッシュ済み記事一覧に戻れます。",
      offlineBackToCached: "キャッシュ一覧へ戻る",
      retry: "再試行",
      retrying: "再試行中…",
      listLoadErrorTitle: "記事一覧を読み込めませんでした",
      readerLoadErrorTitle: "記事を読み込めませんでした",
      markAllTitle: "すべて既読にする",
      markAllConfirmBtn: "すべて既読にする",
      errNetworkOffline:
        "PC 版 Papr に接続できませんでした。同じネットワーク上で起動しているか確認してください。",
      errTimeout:
        "リクエストがタイムアウトしました。PC がスリープ中か応答していない可能性があります。",
      errNoAiKey:
        "PC 側で AI サービスが未設定です。「設定 → AI とモデル」で API キーを設定してください。",
      errNoArticleBody: "この記事には処理できる本文がありません。",
      errAiEmpty: "AI の応答が空でした。もう一度お試しください。",
      errAiIncomplete: "AI の応答が途中で切れました。もう一度お試しください。",
      errAiBudget:
        "今月の AI 予算を使い切りました。PC 側で予算を変更するか、リセットまでお待ちください。",
      errArticleChanged:
        "処理中に記事の内容が変更されました。もう一度お試しください。",
      errNoExtractableContent: "このページから本文を抽出できませんでした。",
      errIntegrationUnknown: "この連携は無効か設定が変更されています。",
      errUnauthorized: "認証が必要です。再ペアリングしてください。",
      more: "その他",
      moreActions: "その他の操作",
      openInBrowser: "ブラウザで開く",
      removeReadLater: "あとで読むから削除",
      addedReadLater: "あとで読むに追加しました",
      removedReadLater: "あとで読むから削除しました",
      untitled: "(無題)",
      close: "閉じる",
      categories: "カテゴリ",
      unreadOnly: "未読のみ",
      markAllRead: "すべて既読にする",
      sync: "同期",
      back: "戻る",
      toggleRead: "既読/未読を切り替え",
      extractFulltext: "全文を取得",
      typography: "閲覧スタイル",
      typoFont: "フォント",
      typoSerif: "明朝体",
      typoSans: "ゴシック",
      typoMono: "等幅",
      typoSize: "文字サイズ",
      typoLeading: "行間",
      typoParagraphGap: "段落間隔",
      typoAlign: "揃え位置",
      typoAlignLeft: "左揃え",
      typoAlignJustify: "両端揃え",
      typoReset: "初期値に戻す",
      justNow: "たった今",
      minsAgo: "{{n}}分前",
      hoursAgo: "{{n}}時間前",
      daysAgo: "{{n}}日前",
      podcast: "ポッドキャスト",
      podcastPlay: "再生",
      podcastPause: "一時停止",
      podcastSeekBack: "15秒戻る",
      podcastSeekForward: "30秒進む",
      podcastSpeed: "再生速度",
      podcastScrub: "再生位置",
      podcastSynced: "同期済み",
      podcastSyncing: "同期中…",
      podcastSyncOffline: "オフライン・未同期",
      podcastLoadError: "音声の読み込みに失敗しました",
      podcastShowNotes: "番組ノート",
      podcastEpisodeGuide: "エピソードガイド",
      podcastDeepRead: "ディープリード",
      podcastMiniPlayer: "ミニポッドキャストプレーヤー",
      podcastCloseMini: "ミニプレーヤーを閉じる",
      swipeMarkRead: "既読にする",
      swipeMarkUnread: "未読にする",
      swipeMarkedRead: "既読にしました",
      swipeMarkedUnread: "未読にしました",
      swipeReadLater: "あとで読む",
      swipeSavedReadLater: "保存済み",
      swipeStarred: "お気に入りに追加",
      swipeUnstarred: "お気に入りを解除",
      undo: "元に戻す",
      pullToRefresh: "引き下げて更新",
      releaseToRefresh: "離して更新",
      refreshing: "同期中…",
    },
  };

  const BUILTIN_NAMES = {
    zh: {
      cubox: "Cubox",
      readwise: "Readwise",
      instapaper: "Instapaper",
      outline: "Outline",
      readeck: "Readeck",
      zotero: "Zotero",
      obsidian: "Obsidian",
      eagle: "Eagle",
    },
    en: {
      cubox: "Cubox",
      readwise: "Readwise",
      instapaper: "Instapaper",
      outline: "Outline",
      readeck: "Readeck",
      zotero: "Zotero",
      obsidian: "Obsidian",
      eagle: "Eagle",
    },
    ja: {
      cubox: "Cubox",
      readwise: "Readwise",
      instapaper: "Instapaper",
      outline: "Outline",
      readeck: "Readeck",
      zotero: "Zotero",
      obsidian: "Obsidian",
      eagle: "Eagle",
    },
  };

  const COLLAPSED_FOLDERS_KEY = "papr_mobile_collapsed_folders";
  function loadCollapsedFolders() {
    try {
      const raw = localStorage.getItem(COLLAPSED_FOLDERS_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {};
    } catch {
      return {};
    }
  }
  function saveCollapsedFolders() {
    try {
      localStorage.setItem(
        COLLAPSED_FOLDERS_KEY,
        JSON.stringify(state.collapsedFolders),
      );
    } catch {}
  }

  const LANG_KEY = "papr_mobile_lang";
  function normalizeLang(raw) {
    if (!raw || typeof raw !== "string") return null;
    const lower = raw.trim().toLowerCase();
    if (lower.startsWith("zh")) return "zh";
    if (lower.startsWith("ja")) return "ja";
    if (lower.startsWith("en")) return "en";
    return null;
  }
  function detectInitialLang() {
    try {
      const saved = normalizeLang(localStorage.getItem(LANG_KEY));
      if (saved && I18N[saved]) return saved;
    } catch {}
    const candidates =
      Array.isArray(navigator.languages) && navigator.languages.length
        ? navigator.languages
        : [navigator.language];
    for (const c of candidates) {
      const norm = normalizeLang(c);
      if (norm && I18N[norm]) return norm;
    }
    return "en";
  }
  function saveLang(lang) {
    try {
      localStorage.setItem(LANG_KEY, lang);
    } catch {}
  }
  function normalizeBcp47Lang(raw) {
    if (typeof raw !== "string") return "";
    const trimmed = raw.trim().replace(/_/g, "-");
    if (!trimmed) return "";
    const lower = trimmed.toLowerCase();
    if (lower === "zh" || lower === "zh-cn" || lower === "zh-hans") {
      return "zh-CN";
    }
    if (lower === "zh-tw" || lower === "zh-hant") {
      return "zh-TW";
    }
    if (lower === "zh-hk") {
      return "zh-HK";
    }
    return trimmed;
  }

  function applyDocumentLang(lang) {
    document.documentElement.lang =
      normalizeBcp47Lang(
        lang === "zh" ? "zh-CN" : lang === "ja" ? "ja" : "en",
      ) || "en";
  }

  const state = {
    lang: detectInitialLang(),
    connection: navigator.onLine === false ? "offline" : "online",
    authNeeded: false,
    listError: null,
    readerError: null,
    lastArticleId: null,
    folders: [],
    feeds: [],
    savedViews: [],
    tags: [],
    topics: [],
    cachedArticleIds: new Set(),
    offlineFallbackActive: false,
    readingOfflineCopy: false,
    collapsedFolders: loadCollapsedFolders(),
    counts: { unread: 0, starred: 0, readLater: 0, aiDedup: 0, highlights: 0 },
    integrations: null,
    dedupEnabled: false,
    translateEngine: "llm",
    translateTargetLang: "zh",
    query: { kind: "unread", value: null, label: "" },
    unreadOnly: false,
    search: "",
    articles: [],
    hasMore: false,
    loadingList: false,
    loadingReader: false,
    currentArticle: null,
    podcastTab: "show-notes",
    articleHighlights: [],
    unmatchedHighlightId: null,
    lastHighlightColor: "yellow",
    readerNavStack: [],
    translationMode: "original",
    translating: false,
    summarizing: false,
    dedupRunId: null,
    briefingOpen: false,
    briefings: [],
    briefingId: null,
    briefingDays: 1,
    briefingScope: "all",
    briefingBusy: false,
    loadingBriefings: false,
    briefingError: null,
    highlightsOpen: false,
    highlights: [],
    loadingHighlights: false,
    highlightsLoadingMore: false,
    highlightsHasMore: false,
    highlightsCursor: null,
    highlightsError: null,
  };
  applyDocumentLang(state.lang);

  function tr(key, vars) {
    const dict = I18N[state.lang] || I18N.zh;
    let s = dict[key] || I18N.en[key] || key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        s = s.replace(`{{${k}}}`, String(v));
      }
    }
    return s;
  }

  function $(id) {
    return document.getElementById(id);
  }

  // ── Shared Native JS Accessibility Primitives ──
  const OVERLAY_BACKGROUND_IDS = [
    "list-view",
    "briefing-view",
    "highlights-view",
    "reader-view",
    "podcast-mini-player",
  ];
  const FOCUSABLE_SELECTOR = [
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    '[tabindex]:not([tabindex="-1"])',
  ].join(", ");
  const overlayStack = [];

  function setElementInert(el, isInert) {
    if (!el) return;
    const next = Boolean(isInert);
    if ("inert" in el) {
      el.inert = next;
    }
    if (next) {
      el.setAttribute("inert", "");
    } else {
      el.removeAttribute("inert");
    }
  }

  function isElementFocusable(el) {
    if (!el || !(el instanceof HTMLElement)) return false;
    if (el.hasAttribute("disabled") || el.hidden) return false;
    if (el.tabIndex < 0) return false;
    if (el.classList.contains("hidden")) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (el.closest(".hidden, [hidden], [inert], [aria-hidden='true']")) {
      return false;
    }
    return true;
  }

  function getFocusableElements(container) {
    if (!container) return [];
    return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
      isElementFocusable,
    );
  }

  function syncBackgroundInert() {
    const hasOverlay = overlayStack.length > 0;
    for (const id of OVERLAY_BACKGROUND_IDS) {
      setElementInert($(id), hasOverlay);
    }
    const topEl = hasOverlay ? overlayStack[overlayStack.length - 1].el : null;
    for (const entry of overlayStack) {
      setElementInert(entry.el, entry.el !== topEl);
    }
  }

  function openOverlay(el, options = {}) {
    if (!el) return;
    const existingIdx = overlayStack.findIndex((entry) => entry.el === el);
    const active =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    if (existingIdx !== -1) {
      const [existing] = overlayStack.splice(existingIdx, 1);
      overlayStack.push(existing);
    } else {
      const triggerEl =
        options.triggerEl instanceof HTMLElement
          ? options.triggerEl
          : active && !el.contains(active)
            ? active
            : null;
      overlayStack.push({ el, triggerEl });
    }
    syncBackgroundInert();
    const initial =
      options.initialFocus && isElementFocusable(options.initialFocus)
        ? options.initialFocus
        : getFocusableElements(el)[0] || el;
    if (initial === el && !el.hasAttribute("tabindex")) {
      el.setAttribute("tabindex", "-1");
    }
    try {
      initial.focus();
    } catch {}
  }

  function closeOverlay(el, options = {}) {
    if (!el) return;
    const idx = overlayStack.findIndex((entry) => entry.el === el);
    let entry = null;
    if (idx !== -1) {
      [entry] = overlayStack.splice(idx, 1);
    }
    if (el === $("drawer")) {
      setElementInert(el, true);
    }
    syncBackgroundInert();
    if (options.restoreFocus === false) return;
    const target = entry && entry.triggerEl;
    if (
      target &&
      target.isConnected &&
      isElementFocusable(target) &&
      (overlayStack.length === 0 ||
        overlayStack[overlayStack.length - 1].el.contains(target))
    ) {
      try {
        target.focus();
      } catch {}
    }
  }

  function trapOverlayFocus(e) {
    if (e.key !== "Tab" || overlayStack.length === 0) return;
    const top = overlayStack[overlayStack.length - 1].el;
    if (!top) return;
    const focusables = getFocusableElements(top);
    if (focusables.length === 0) {
      e.preventDefault();
      try {
        top.focus();
      } catch {}
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || !top.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || !top.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  }

  function syncRovingTabindex(items, activeItem) {
    if (!items || !items.length) return;
    const chosen =
      activeItem && items.includes(activeItem) ? activeItem : items[0];
    for (const item of items) {
      item.setAttribute("tabindex", item === chosen ? "0" : "-1");
    }
  }

  function handleRovingKeydown(e, items, onActivate, options = {}) {
    if (!items || items.length === 0) return false;
    const current =
      e.target instanceof Element
        ? items.find((item) => item === e.target || item.contains(e.target))
        : null;
    if (!current) return false;
    const idx = items.indexOf(current);
    if (idx === -1) return false;

    const allowVertical = options.vertical !== false;
    const allowHomeEnd = options.homeEnd !== false;
    let nextIdx = -1;
    if (e.key === "ArrowRight" || (allowVertical && e.key === "ArrowDown")) {
      nextIdx = (idx + 1) % items.length;
    } else if (
      e.key === "ArrowLeft" ||
      (allowVertical && e.key === "ArrowUp")
    ) {
      nextIdx = (idx - 1 + items.length) % items.length;
    } else if (allowHomeEnd && e.key === "Home") {
      nextIdx = 0;
    } else if (allowHomeEnd && e.key === "End") {
      nextIdx = items.length - 1;
    }
    if (nextIdx === -1) return false;

    e.preventDefault();
    const nextItem = items[nextIdx];
    syncRovingTabindex(items, nextItem);
    try {
      nextItem.focus();
    } catch {}
    if (typeof onActivate === "function") {
      onActivate(nextItem);
    }
    return true;
  }

  function setToggleActiveState(el, active, attr = "aria-pressed") {
    if (!el) return;
    const isActive = Boolean(active);
    el.classList.toggle("active", isActive);
    if (attr === "aria-current") {
      if (isActive) {
        el.setAttribute("aria-current", "page");
      } else {
        el.removeAttribute("aria-current");
      }
    } else {
      el.setAttribute(attr, isActive ? "true" : "false");
    }
  }

  function bindRovingRadioGroup(container, itemSelector, onSelect) {
    if (!container) return;
    const getItems = () => Array.from(container.querySelectorAll(itemSelector));
    const sync = () => {
      const items = getItems();
      const active =
        items.find((el) => el.getAttribute("aria-checked") === "true") ||
        items[0];
      syncRovingTabindex(items, active);
    };
    sync();
    container.addEventListener("keydown", (e) => {
      const items = getItems();
      handleRovingKeydown(
        e,
        items,
        (nextItem) => {
          if (typeof onSelect === "function") onSelect(nextItem);
        },
        { vertical: true, homeEnd: true },
      );
    });
  }

  function bindRovingTablist(container, itemSelector, onSelect) {
    if (!container) return;
    const getItems = () => Array.from(container.querySelectorAll(itemSelector));
    const sync = () => {
      const items = getItems();
      const active =
        items.find((el) => el.getAttribute("aria-selected") === "true") ||
        items[0];
      syncRovingTabindex(items, active);
    };
    sync();
    container.addEventListener("keydown", (e) => {
      const items = getItems();
      handleRovingKeydown(
        e,
        items,
        (nextItem) => {
          if (typeof onSelect === "function") onSelect(nextItem);
        },
        { vertical: false, homeEnd: true },
      );
    });
  }

  function formatPodcastSpeedAriaLabel(rate) {
    return `${formatRateLabel(rate)} ${tr("podcastSpeed")}`;
  }

  function syncPodcastButtonLabels(card, rate) {
    if (!card) return;
    const speedBtn = card.querySelector(".podcast-speed-btn");
    if (speedBtn) {
      const label = formatRateLabel(rate);
      speedBtn.textContent = label;
      speedBtn.setAttribute("aria-label", formatPodcastSpeedAriaLabel(rate));
    }
    const seekBack = card.querySelector(
      '.podcast-seek-btn[data-seek-delta="-15"]',
    );
    if (seekBack) {
      seekBack.setAttribute("aria-label", tr("podcastSeekBack"));
    }
    const seekFwd = card.querySelector(
      '.podcast-seek-btn[data-seek-delta="30"]',
    );
    if (seekFwd) {
      seekFwd.setAttribute("aria-label", tr("podcastSeekForward"));
    }
  }

  let toastTimer = null;
  function showToast(msg, actionHrefOrOpts, actionLabel) {
    const el = $("toast");
    el.innerHTML = "";
    el.classList.remove("has-action");
    const span = document.createElement("span");
    span.textContent = msg;
    el.appendChild(span);
    let durationMs = 2400;
    if (
      actionHrefOrOpts &&
      typeof actionHrefOrOpts === "object" &&
      actionHrefOrOpts.actionLabel &&
      typeof actionHrefOrOpts.onAction === "function"
    ) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-action toast-action-btn";
      btn.textContent = actionHrefOrOpts.actionLabel;
      btn.addEventListener("click", () => {
        clearTimeout(toastTimer);
        el.classList.add("hidden");
        el.classList.remove("has-action");
        actionHrefOrOpts.onAction();
      });
      el.appendChild(btn);
      el.classList.add("has-action");
      durationMs = actionHrefOrOpts.durationMs || 4500;
    } else if (actionHrefOrOpts && actionLabel) {
      const a = document.createElement("a");
      a.href = actionHrefOrOpts;
      a.textContent = ` ${actionLabel}`;
      a.className = "toast-action";
      el.appendChild(a);
      durationMs = 5000;
    }
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add("hidden");
      el.classList.remove("has-action");
    }, durationMs);
  }

  const TOKEN_KEY = "papr_mobile_token";
  function getToken() {
    try {
      return localStorage.getItem(TOKEN_KEY) || "";
    } catch {
      return "";
    }
  }
  let bootstrapEtag = null;
  let lastLoadedQueryKey = null;
  let bootstrapInvalidated = false;
  let syncInFlight = null;
  let lastSyncAt = 0;
  const VISIBILITY_SYNC_COOLDOWN_MS = 5000;

  function currentQueryKey() {
    return JSON.stringify([
      state.query.kind,
      state.query.value,
      state.unreadOnly,
      state.search.trim(),
    ]);
  }

  function setToken(t) {
    bootstrapEtag = null;
    try {
      if (t) localStorage.setItem(TOKEN_KEY, t);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {}
  }

  const DEFAULT_TIMEOUT_MS = 10000;
  const LONG_TIMEOUT_MS = 60000;

  function makeApiError(message, extra = {}) {
    const err = new Error(message);
    Object.assign(err, extra);
    return err;
  }

  function formatApiError(err) {
    if (!err) return tr("errNetworkOffline");
    if (err.isTimeout) return tr("errTimeout");
    if (err.isNetwork) return tr("errNetworkOffline");
    const raw = String(err.code || err.message || "").trim();
    if (!raw) return tr("errNetworkOffline");
    if (/\bnoAiKey\b/.test(raw)) return tr("errNoAiKey");
    if (/\bnoArticleBody\b/.test(raw)) return tr("errNoArticleBody");
    if (/\baiEmptyResponse\b/.test(raw)) return tr("errAiEmpty");
    if (/\baiIncompleteResponse\b/.test(raw)) return tr("errAiIncomplete");
    if (/\baiBudgetExceeded\b/.test(raw)) return tr("errAiBudget");
    if (/\barticleChanged\b/.test(raw)) return tr("errArticleChanged");
    if (/\bnoArticles\b/.test(raw)) return tr("briefingNoArticles");
    if (/\bdedupUnsupportedScope\b/.test(raw)) return tr("dedupUnsupported");
    if (/\bdedupAlreadyRunning\b/.test(raw)) return tr("dedupRunning");
    if (/\bdedupDisabledOnLan\b|\baiConsentRequired\b/.test(raw))
      return tr("dedupDisabled");
    if (/\bnoExtractableContent\b/.test(raw))
      return tr("errNoExtractableContent");
    if (/\bnoArticleUrl\b/.test(raw)) return tr("noUrl");
    if (/\bintegrationUnknown\b/.test(raw)) return tr("errIntegrationUnknown");
    if (/\bUnauthorized\b/i.test(raw) || err.status === 401)
      return tr("errUnauthorized");
    if (/AbortError|timed?\s*out/i.test(raw)) return tr("errTimeout");
    if (/Failed to fetch|NetworkError|Load failed/i.test(raw))
      return tr("errNetworkOffline");
    return raw;
  }

  function renderConnectionBanners() {
    const ids = [
      "list-connection-banner",
      "reader-connection-banner",
      "briefing-connection-banner",
      "highlights-connection-banner",
    ];
    const isOffline = state.connection === "offline";
    const isReconnecting = state.connection === "reconnecting";
    const visible =
      isOffline ||
      isReconnecting ||
      state.offlineFallbackActive ||
      state.readingOfflineCopy;
    const btnLabel = isReconnecting ? tr("retrying") : tr("retry");
    for (const id of ids) {
      const el = $(id);
      if (!el) continue;
      let text = isReconnecting
        ? tr("reconnectingBanner")
        : tr("offlineBanner");
      if (id === "list-connection-banner" && !isReconnecting) {
        if (
          state.offlineFallbackActive ||
          state.query.kind === "offlineCache"
        ) {
          text = tr("offlineListBanner");
        }
      } else if (
        id === "reader-connection-banner" &&
        !isReconnecting &&
        state.readingOfflineCopy
      ) {
        text = tr("offlineReaderBanner");
      }
      el.classList.toggle("hidden", !visible);
      el.classList.toggle("is-reconnecting", isReconnecting);
      const textEl = el.querySelector(".connection-text");
      if (textEl) textEl.textContent = text;
      const cachedBtn = el.querySelector("#list-offline-cached-btn");
      if (cachedBtn) {
        const showCachedBtn =
          visible &&
          !isReconnecting &&
          state.cachedArticleIds.size > 0 &&
          state.query.kind !== "offlineCache";
        cachedBtn.classList.toggle("hidden", !showCachedBtn);
        setTextIfChanged(cachedBtn, tr("offlineCachedOnly"));
      }
      const btnEl = el.querySelector(".connection-retry-btn");
      if (btnEl) {
        btnEl.textContent = btnLabel;
        btnEl.disabled = isReconnecting;
      }
    }
  }

  function setConnectionState(next) {
    if (state.connection === next) return;
    state.connection = next;
    renderConnectionBanners();
  }

  async function fetchWithTimeout(
    url,
    options = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {
    const controller =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    let timedOut = false;
    let timer = null;
    if (controller && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }
    try {
      const res = await fetch(url, {
        ...options,
        signal: controller ? controller.signal : options.signal,
      });
      return res;
    } catch (e) {
      if (timedOut || (e && e.name === "AbortError")) {
        throw makeApiError("Request timeout", {
          isNetwork: true,
          isTimeout: true,
        });
      }
      throw makeApiError("Network error", {
        isNetwork: true,
        isTimeout: false,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  // ── In-app Pairing Sheet (single-flight) ──
  let activePairPromise = null;
  let activePairResolve = null;
  let pairSubmitting = false;
  let pairReason = "unauthorized";

  function setPairError(msg) {
    const errEl = $("pair-error");
    const inputEl = $("pair-token-input");
    if (!errEl) return;
    if (msg) {
      errEl.textContent = msg;
      errEl.classList.remove("hidden");
      if (inputEl) {
        inputEl.setAttribute("aria-invalid", "true");
        inputEl.setAttribute("aria-describedby", "pair-error");
      }
    } else {
      errEl.textContent = "";
      errEl.classList.add("hidden");
      if (inputEl) {
        inputEl.removeAttribute("aria-invalid");
        inputEl.removeAttribute("aria-describedby");
      }
    }
  }

  function updatePairSheetCopy() {
    const titleEl = $("pair-title");
    const descEl = $("pair-desc");
    const labelEl = $("pair-input-label");
    const inputEl = $("pair-token-input");
    const submitEl = $("pair-submit");
    const cancelEl = $("pair-cancel");
    if (!titleEl) return;
    titleEl.textContent =
      pairReason === "expired" ? tr("pairExpiredTitle") : tr("pairTitle");
    descEl.textContent =
      pairReason === "expired" ? tr("pairExpiredDesc") : tr("pairAuthDesc");
    labelEl.textContent = tr("pairTokenLabel");
    inputEl.placeholder = tr("pairTokenPlaceholder");
    submitEl.textContent = pairSubmitting
      ? tr("pairValidating")
      : tr("pairSubmit");
    submitEl.disabled = pairSubmitting;
    cancelEl.textContent = tr("cancel");
  }

  function closePairSheet(paired) {
    const sheet = $("pair-sheet");
    $("pair-backdrop").classList.add("hidden");
    sheet.classList.add("hidden");
    closeOverlay(sheet);
    setPairError("");
    pairSubmitting = false;
    const resolve = activePairResolve;
    activePairResolve = null;
    activePairPromise = null;
    if (resolve) resolve(Boolean(paired));
  }

  function requestPairing(reason = "unauthorized") {
    if (activePairPromise) {
      if (reason === "expired" && pairReason !== "expired") {
        pairReason = "expired";
        updatePairSheetCopy();
      }
      return activePairPromise;
    }
    pairReason = reason;
    pairSubmitting = false;
    updatePairSheetCopy();
    setPairError("");
    const inputEl = $("pair-token-input");
    inputEl.value = "";
    const sheet = $("pair-sheet");
    $("pair-backdrop").classList.remove("hidden");
    sheet.classList.remove("hidden");
    openOverlay(sheet, { initialFocus: inputEl });
    setTimeout(() => {
      try {
        if (!sheet.classList.contains("hidden")) inputEl.focus();
      } catch {}
    }, 50);
    activePairPromise = new Promise((resolve) => {
      activePairResolve = resolve;
    });
    return activePairPromise;
  }

  async function submitPairForm(e) {
    e.preventDefault();
    if (pairSubmitting) return;
    const inputEl = $("pair-token-input");
    const candidate = String(inputEl.value || "").trim();
    if (!candidate) {
      setPairError(tr("pairTokenRequired"));
      inputEl.focus();
      return;
    }
    pairSubmitting = true;
    setPairError("");
    updatePairSheetCopy();
    try {
      const res = await fetchWithTimeout(
        "/api/auth",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${candidate}`,
          },
          body: "{}",
        },
        DEFAULT_TIMEOUT_MS,
      );
      setConnectionState("online");
      if (res.ok) {
        setToken(candidate);
        state.authNeeded = false;
        closePairSheet(true);
        return;
      }
      setPairError(tr("pairTokenInvalid"));
      inputEl.focus();
    } catch (err) {
      if (err && err.isNetwork) setConnectionState("offline");
      setPairError(formatApiError(err));
    } finally {
      if (activePairPromise) {
        pairSubmitting = false;
        updatePairSheetCopy();
      }
    }
  }

  // ── In-app Confirmation Action Sheet ──
  let activeConfirmResolve = null;

  function closeConfirmSheet(confirmed) {
    const sheet = $("confirm-sheet");
    $("confirm-backdrop").classList.add("hidden");
    sheet.classList.add("hidden");
    closeOverlay(sheet);
    const resolve = activeConfirmResolve;
    activeConfirmResolve = null;
    if (resolve) resolve(Boolean(confirmed));
  }

  function openConfirmSheet({ title, message, confirmLabel }) {
    if (activeConfirmResolve) {
      closeConfirmSheet(false);
    }
    $("confirm-title").textContent = title || "";
    $("confirm-message").textContent = message || "";
    $("confirm-ok").textContent = confirmLabel || tr("markAllConfirmBtn");
    $("confirm-cancel").textContent = tr("cancel");
    const sheet = $("confirm-sheet");
    $("confirm-backdrop").classList.remove("hidden");
    sheet.classList.remove("hidden");
    openOverlay(sheet, { initialFocus: $("confirm-cancel") });
    return new Promise((resolve) => {
      activeConfirmResolve = resolve;
    });
  }

  async function apiFetch(url, options = {}) {
    const {
      timeoutMs = DEFAULT_TIMEOUT_MS,
      silentAuth = false,
      _authRetry = false,
      ifNoneMatch = null,
      returnMeta = false,
      ...fetchOptions
    } = options;
    const tok = getToken();
    const headers = {
      "Content-Type": "application/json",
      ...(fetchOptions.headers || {}),
    };
    if (tok) {
      headers.Authorization = `Bearer ${tok}`;
    }
    if (ifNoneMatch) {
      headers["If-None-Match"] = ifNoneMatch;
    }
    let res;
    try {
      res = await fetchWithTimeout(
        url,
        {
          ...fetchOptions,
          headers,
        },
        timeoutMs,
      );
    } catch (err) {
      if (err && err.isNetwork) {
        setConnectionState("offline");
      }
      throw err;
    }

    setConnectionState("online");

    if (res.status === 401) {
      bootstrapEtag = null;
      if (silentAuth || _authRetry) {
        state.authNeeded = true;
        throw makeApiError("Unauthorized", {
          status: 401,
          code: "unauthorized",
          authCancelled: true,
        });
      }
      const paired = await requestPairing("unauthorized");
      if (paired) {
        return apiFetch(url, { ...options, _authRetry: true });
      }
      state.authNeeded = true;
      renderArticleList();
      throw makeApiError("Unauthorized", {
        status: 401,
        code: "unauthorized",
        authCancelled: true,
      });
    }

    state.authNeeded = false;
    const etag =
      res.headers && typeof res.headers.get === "function"
        ? res.headers.get("etag")
        : null;
    if (res.status === 304) {
      return returnMeta
        ? { notModified: true, etag: etag || ifNoneMatch, data: null }
        : null;
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) {
      const code = data && typeof data.error === "string" ? data.error : "";
      throw makeApiError(code || text || `HTTP ${res.status}`, {
        status: res.status,
        code,
      });
    }
    return returnMeta ? { notModified: false, etag, data } : data;
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function docLang() {
    if (state.lang === "en") return "en";
    if (state.lang === "ja") return "ja";
    return "zh-CN";
  }

  function relTime(iso) {
    if (!iso) return "";
    // SQLite `datetime('now')` rows read "YYYY-MM-DD HH:MM:SS" (UTC); Safari
    // rejects that form, so normalise it to ISO before parsing.
    const raw =
      typeof iso === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(iso)
        ? `${iso.replace(" ", "T")}Z`
        : iso;
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return "";
    const mins = Math.floor((Date.now() - d.getTime()) / 60000);
    if (mins < 1) return tr("justNow");
    if (mins < 60) return tr("minsAgo", { n: mins });
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return tr("hoursAgo", { n: hrs });
    const days = Math.floor(hrs / 24);
    if (days < 30) return tr("daysAgo", { n: days });
    return d.toLocaleDateString(docLang());
  }

  function proxyImageUrl(url, pageUrl) {
    if (!url || !/^https?:\/\//i.test(url)) return url;
    const p = new URLSearchParams({ url });
    if (pageUrl) p.set("pageUrl", pageUrl);
    return `/api/image?${p.toString()}`;
  }

  function rewriteHtmlImages(html, pageUrl) {
    if (!html) return "";
    const tpl = document.createElement("template");
    tpl.innerHTML = html;
    tpl.content.querySelectorAll("img").forEach((img) => {
      const src = img.getAttribute("src");
      if (src && /^https?:\/\//i.test(src)) {
        img.setAttribute("data-orig-src", src);
        img.setAttribute("src", proxyImageUrl(src, pageUrl));
        img.setAttribute("loading", "lazy");
      }
    });
    tpl.content.querySelectorAll("a").forEach((a) => {
      const href = (a.getAttribute("href") || "").trim();
      if (/^papr:\/\/article\/\d+$/i.test(href)) {
        a.removeAttribute("target");
        a.removeAttribute("rel");
      } else {
        a.setAttribute("target", "_blank");
        a.setAttribute("rel", "noopener noreferrer");
      }
    });
    return tpl.innerHTML;
  }

  // Deterministic block-aligned bilingual HTML interleaver (mirrors desktop
  // `src/lib/bilingualHtml.ts` and Rust's `extract_translatable_blocks`).
  const BILINGUAL_UNWRAP_TAGS = new Set(["div", "article", "section", "main"]);
  const BILINGUAL_SKIP_TEXT_TAGS = new Set([
    "script",
    "style",
    "code",
    "pre",
    "kbd",
    "samp",
  ]);
  const BILINGUAL_BLOCK_TAGS = new Set([
    "p",
    "li",
    "blockquote",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "figcaption",
  ]);

  function buildTranslatedBlocksMap(translatedBlocks) {
    const map = {};
    if (Array.isArray(translatedBlocks)) {
      for (const b of translatedBlocks) {
        if (
          b &&
          typeof b.key === "string" &&
          typeof b.html === "string" &&
          b.html.trim()
        ) {
          map[b.key] = b.html;
        }
      }
    } else if (translatedBlocks && typeof translatedBlocks === "object") {
      for (const [k, v] of Object.entries(translatedBlocks)) {
        if (typeof v === "string" && v.trim()) map[k] = v;
      }
    }
    return map;
  }

  function hasTranslatedBlocks(article) {
    if (!article) return false;
    return (
      Object.keys(buildTranslatedBlocksMap(article.translatedBlocks)).length > 0
    );
  }

  function bilingualUnwrapSingleContainers(root) {
    let nodes = Array.from(root.childNodes);
    while (true) {
      const elems = nodes.filter((n) => n.nodeType === Node.ELEMENT_NODE);
      if (
        elems.length === 1 &&
        BILINGUAL_UNWRAP_TAGS.has(elems[0].tagName.toLowerCase())
      ) {
        nodes = Array.from(elems[0].childNodes);
      } else {
        break;
      }
    }
    return nodes;
  }

  function bilingualHasTranslatableText(node) {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE) {
        if ((child.textContent || "").trim().length > 0) return true;
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const tag = child.tagName.toLowerCase();
        if (
          !BILINGUAL_SKIP_TEXT_TAGS.has(tag) &&
          bilingualHasTranslatableText(child)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  function bilingualUnwrapMatchingTag(translatedHtml, expectedTag) {
    const parser = new DOMParser();
    const frag = parser.parseFromString(translatedHtml, "text/html");
    const elems = Array.from(frag.body.children);
    const nonWsText = Array.from(frag.body.childNodes).some(
      (n) =>
        n.nodeType === Node.TEXT_NODE && (n.textContent || "").trim() !== "",
    );
    if (
      !nonWsText &&
      elems.length === 1 &&
      elems[0].tagName.toLowerCase() === expectedTag
    ) {
      return elems[0].innerHTML;
    }
    return translatedHtml;
  }

  function bilingualBuildTranslatedNode(
    doc,
    key,
    sourceTag,
    translatedHtml,
    targetLang,
  ) {
    const wrap = doc.createElement("div");
    wrap.className = "papr-bilingual-tr";
    wrap.dataset.bilingualKey = key;
    if (targetLang) {
      wrap.setAttribute("lang", targetLang);
    }
    if (/^h[1-6]$/.test(sourceTag)) {
      wrap.classList.add(
        "papr-bilingual-heading",
        `papr-bilingual-${sourceTag}`,
      );
      wrap.innerHTML = bilingualUnwrapMatchingTag(translatedHtml, sourceTag);
    } else if (sourceTag === "li") {
      wrap.classList.add("papr-bilingual-li");
      wrap.innerHTML = bilingualUnwrapMatchingTag(translatedHtml, "li");
    } else if (sourceTag === "blockquote") {
      wrap.classList.add("papr-bilingual-quote");
      wrap.innerHTML = bilingualUnwrapMatchingTag(translatedHtml, "blockquote");
    } else if (sourceTag === "figcaption") {
      wrap.classList.add("papr-bilingual-caption");
      wrap.innerHTML = bilingualUnwrapMatchingTag(translatedHtml, "figcaption");
    } else {
      wrap.innerHTML = translatedHtml;
    }
    return wrap;
  }

  function interleaveBilingualHtml(sourceHtml, blocks, targetLang = "") {
    if (!sourceHtml || !blocks || Object.keys(blocks).length === 0)
      return sourceHtml;
    const normalizedLang = normalizeBcp47Lang(targetLang);
    const doc = new DOMParser().parseFromString(sourceHtml, "text/html");
    const tweetBodies = Array.from(doc.body.querySelectorAll(".x-tweet-body"));
    if (tweetBodies.length > 0) {
      let inserted = false;
      tweetBodies.forEach((bodyEl, index) => {
        const key = `t${index}`;
        const trHtml = blocks[key];
        if (!trHtml || !trHtml.trim()) return;
        const trNode = doc.createElement("div");
        trNode.className = "papr-bilingual-tr papr-bilingual-tweet-tr";
        trNode.dataset.bilingualKey = key;
        if (normalizedLang) {
          trNode.setAttribute("lang", normalizedLang);
        }
        trNode.innerHTML = trHtml;
        bodyEl.appendChild(trNode);
        inserted = true;
      });
      return inserted ? doc.body.innerHTML : sourceHtml;
    }

    const targets = [];
    let nextIdx = 0;
    const walk = (nodes) => {
      for (const node of nodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const tag = node.tagName.toLowerCase();
        if (BILINGUAL_SKIP_TEXT_TAGS.has(tag)) continue;
        if (BILINGUAL_BLOCK_TAGS.has(tag)) {
          if (bilingualHasTranslatableText(node)) {
            targets.push({ el: node, key: `b${nextIdx++}`, tag });
          }
          continue;
        }
        if (node.childNodes.length > 0) {
          walk(Array.from(node.childNodes));
        }
      }
    };
    walk(bilingualUnwrapSingleContainers(doc.body));

    let inserted = false;
    for (const { el, key, tag } of targets) {
      const trHtml = blocks[key];
      if (!trHtml || !trHtml.trim()) continue;
      const trNode = bilingualBuildTranslatedNode(
        doc,
        key,
        tag,
        trHtml,
        normalizedLang,
      );
      if (tag === "li" || tag === "figcaption") {
        el.appendChild(trNode);
      } else {
        el.insertAdjacentElement("afterend", trNode);
      }
      inserted = true;
    }
    return inserted ? doc.body.innerHTML : sourceHtml;
  }

  function renderMarkdown(md) {
    const lines = escapeHtml(md).split(/\r?\n/);
    let html = "";
    let inUl = false;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) {
        if (inUl) {
          html += "</ul>";
          inUl = false;
        }
        continue;
      }
      const li = line.match(/^[-*•]\s+(.*)$/);
      if (li) {
        if (!inUl) {
          html += "<ul>";
          inUl = true;
        }
        html += `<li>${inlineMd(li[1])}</li>`;
        continue;
      }
      if (inUl) {
        html += "</ul>";
        inUl = false;
      }
      const h = line.match(/^#{1,4}\s+(.*)$/);
      if (h) {
        html += `<p><strong>${inlineMd(h[1])}</strong></p>`;
      } else {
        html += `<p>${inlineMd(line)}</p>`;
      }
    }
    if (inUl) html += "</ul>";
    return html;
  }

  function inlineMd(s) {
    return (
      s
        .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        // Only in-app citations and http(s) links become anchors; anything else
        // stays plain text, so a feed cannot inject a javascript: URL.
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, href) => {
          if (!/^(https?:\/\/|papr:\/\/article\/\d+$)/i.test(href)) return text;
          const target = /^https?:/i.test(href)
            ? ' target="_blank" rel="noopener noreferrer"'
            : "";
          return `<a href="${href}"${target}>${text}</a>`;
        })
    );
  }

  function getActiveIntegrations() {
    const raw = state.integrations;
    if (!raw || !Array.isArray(raw.items))
      return { useAiSummary: false, items: [] };
    const names = BUILTIN_NAMES[state.lang] || BUILTIN_NAMES.en;
    const items = raw.items.map((item) => ({
      id: item.id,
      kind: item.kind,
      name: names[item.kind] || item.name || item.kind,
    }));
    return { useAiSummary: raw.useAiSummary === true, items };
  }

  function updateStaticLabels() {
    const searchInput = $("search-input");
    searchInput.placeholder = tr("searchPlaceholder");
    searchInput.setAttribute("aria-label", tr("searchLabel"));
    const drawerEl = $("drawer");
    if (drawerEl) drawerEl.setAttribute("aria-label", tr("categories"));
    const briefingDaysEl = $("briefing-days");
    if (briefingDaysEl) {
      briefingDaysEl.setAttribute("aria-label", tr("briefingDaysLabel"));
    }
    const briefingScopeEl = $("briefing-scope");
    if (briefingScopeEl) {
      briefingScopeEl.setAttribute("aria-label", tr("briefingScopeLabel"));
    }
    $("briefing-head-title").textContent = tr("briefing");
    $("highlights-head-title").textContent = tr("highlights");
    $("more-sheet-title").textContent = tr("moreActions");
    $("more-sheet-cancel").textContent = tr("cancel");
    $("sheet-title").textContent = tr("shareTitle");
    $("sheet-cancel").textContent = tr("cancel");
    $("typo-sheet-title").textContent = tr("typography");
    $("typo-font-label").textContent = tr("typoFont");
    $("typo-size-label").textContent = tr("typoSize");
    $("typo-leading-label").textContent = tr("typoLeading");
    $("typo-gap-label").textContent = tr("typoParagraphGap");
    $("typo-align-label").textContent = tr("typoAlign");
    $("typo-reset-btn").textContent = tr("typoReset");
    $("typo-close-btn").textContent = tr("close");
    if ($("hl-note-sheet-title")) {
      $("hl-note-sheet-title").textContent = tr("highlightEditTitle");
    }
    if ($("hl-note-sheet-close")) {
      $("hl-note-sheet-close").textContent = tr("close");
    }
    const selBar = $("hl-selection-bar");
    if (selBar) {
      selBar.setAttribute("aria-label", tr("highlightSelectionLabel"));
    }
    const selColors = $("hl-selection-colors");
    if (selColors) {
      selColors.setAttribute("aria-label", tr("highlightColorLabel"));
      selColors.querySelectorAll(".hl-color-dot").forEach((dot) => {
        const c = dot.getAttribute("data-color");
        dot.setAttribute("aria-label", highlightColorLabel(c));
      });
    }
    if ($("hl-sel-highlight-btn")) {
      $("hl-sel-highlight-btn").textContent = tr("highlightAction");
    }
    if ($("hl-sel-note-btn")) {
      $("hl-sel-note-btn").textContent = tr("highlightNoteAction");
    }
    document.querySelectorAll("#typo-font-pills .typo-pill").forEach((btn) => {
      const f = btn.dataset.font;
      btn.textContent =
        f === "sans"
          ? tr("typoSans")
          : f === "mono"
            ? tr("typoMono")
            : tr("typoSerif");
    });
    document.querySelectorAll("#typo-align-pills .typo-pill").forEach((btn) => {
      btn.textContent =
        btn.dataset.align === "justify"
          ? tr("typoAlignJustify")
          : tr("typoAlignLeft");
    });
    $("dedup-cancel-btn").textContent = tr("cancel");
    for (const [id, key] of [
      ["drawer-close", "close"],
      ["menu-btn", "categories"],
      ["unread-filter-btn", "unreadOnly"],
      ["mark-all-btn", "markAllRead"],
      ["sync-btn", "sync"],
      ["dedup-btn", "dedup"],
      ["briefing-back-btn", "back"],
      ["highlights-back-btn", "back"],
      ["back-btn", "back"],
      ["reader-back-to-top", "backToTop"],
      ["reader-typo-btn", "typography"],
      ["reader-read-btn", "toggleRead"],
      ["reader-fulltext-btn", "extractFulltext"],
      ["reader-prev-btn", "prevArticle"],
      ["reader-next-btn", "nextArticle"],
      ["reader-hl-fallback-close", "close"],
    ]) {
      const el = $(id);
      if (!el) continue;
      const label = tr(key);
      el.title = label;
      el.setAttribute("aria-label", label);
    }
    const progressEl = $("reader-progress");
    if (progressEl) {
      progressEl.setAttribute("aria-label", tr("readingProgress"));
    }
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const key = el.getAttribute("data-i18n");
      if (key) el.textContent = tr(key);
    });
    if (state.currentArticle) updateReaderBarLabels();
    updateHighlightFallbackAction();
    updateReaderReturnPill();
    applyDocumentLang(state.lang);
    renderConnectionBanners();
    updatePairSheetCopy();
  }

  function currentCategoryLabel() {
    const q = state.query;
    if (q.kind === "unread") return tr("unread");
    if (q.kind === "all") return tr("all");
    if (q.kind === "starred") return tr("starred");
    if (q.kind === "readLater") return tr("readLater");
    if (q.kind === "aiDedup") return tr("dedup");
    if (q.kind === "folder") {
      const f = state.folders.find((x) => x.id === q.value);
      return f ? f.name : tr("folders");
    }
    if (q.kind === "feed") {
      const f = state.feeds.find((x) => x.id === q.value);
      return f ? f.title : tr("feeds");
    }
    if (q.kind === "savedView") {
      const sv = state.savedViews.find((x) => x.id === q.value);
      return sv ? sv.name : tr("savedViews");
    }
    if (q.kind === "topic") {
      const tp = state.topics.find((x) => x.id === q.value);
      return tp ? tp.name : tr("topics");
    }
    if (q.kind === "tag") {
      const tg = state.tags.find((x) => x.id === q.value);
      return tg ? `#${tg.name}` : tr("tags");
    }
    if (q.kind === "offlineCache") {
      return tr("offlineCachedView");
    }
    return "Papr";
  }

  function reconcileChildren(parent, desiredNodes) {
    const desiredSet = new Set(desiredNodes);
    for (let i = parent.children.length - 1; i >= 0; i -= 1) {
      const child = parent.children[i];
      if (!desiredSet.has(child)) {
        child.remove();
      }
    }
    for (let i = 0; i < desiredNodes.length; i += 1) {
      const node = desiredNodes[i];
      if (parent.children[i] !== node) {
        parent.insertBefore(node, parent.children[i] || null);
      }
    }
  }

  function setTextIfChanged(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }

  function createNavButton(kind, value, extraClass) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = extraClass ? `nav-item ${extraClass}` : "nav-item";
    if (kind) btn.setAttribute("data-kind", kind);
    if (value != null) btn.setAttribute("data-value", String(value));
    const labelEl = document.createElement("span");
    labelEl.className = "nav-item-label";
    const countEl = document.createElement("span");
    countEl.className = "nav-count";
    btn.appendChild(labelEl);
    btn.appendChild(countEl);
    return btn;
  }

  function patchNavButton(btn, label, count, isActive) {
    setToggleActiveState(btn, isActive, "aria-current");
    const labelEl = btn.querySelector(".nav-item-label");
    if (labelEl) setTextIfChanged(labelEl, label);
    const countEl = btn.querySelector(".nav-count");
    if (countEl) setTextIfChanged(countEl, count ? String(count) : "");
  }

  function createFolderToggleEl(folderId) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nav-folder-toggle";
    btn.setAttribute("data-folder-id", String(folderId));
    btn.innerHTML =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9" /></svg>';
    return btn;
  }

  function createFolderSpacerEl() {
    const span = document.createElement("span");
    span.className = "nav-folder-spacer";
    span.setAttribute("aria-hidden", "true");
    return span;
  }

  function patchFolderGroupEl(
    groupEl,
    folder,
    folderFeeds,
    isCollapsed,
    isActive,
  ) {
    const hasFeeds = folderFeeds.length > 0;
    const unread = folderFeeds.reduce(
      (sum, f) => sum + (f.unreadCount || 0),
      0,
    );

    let rowEl = groupEl.querySelector(":scope > .nav-folder-row");
    if (!rowEl) {
      rowEl = document.createElement("div");
      rowEl.className = "nav-folder-row";
      groupEl.appendChild(rowEl);
    }
    rowEl.classList.toggle("active", isActive);

    const firstEl = rowEl.firstElementChild;
    if (hasFeeds) {
      let toggleBtn =
        firstEl && firstEl.classList.contains("nav-folder-toggle")
          ? firstEl
          : null;
      if (!toggleBtn) {
        toggleBtn = createFolderToggleEl(folder.id);
        if (firstEl && firstEl.classList.contains("nav-folder-spacer")) {
          rowEl.replaceChild(toggleBtn, firstEl);
        } else {
          rowEl.insertBefore(toggleBtn, rowEl.firstChild);
        }
      }
      toggleBtn.classList.toggle("is-collapsed", isCollapsed);
      const expanded = String(!isCollapsed);
      if (toggleBtn.getAttribute("aria-expanded") !== expanded) {
        toggleBtn.setAttribute("aria-expanded", expanded);
      }
      const toggleLabel = isCollapsed
        ? tr("expandFolder")
        : tr("collapseFolder");
      if (toggleBtn.getAttribute("aria-label") !== toggleLabel) {
        toggleBtn.setAttribute("aria-label", toggleLabel);
      }
    } else if (!firstEl || !firstEl.classList.contains("nav-folder-spacer")) {
      const spacer = createFolderSpacerEl();
      if (firstEl && firstEl.classList.contains("nav-folder-toggle")) {
        rowEl.replaceChild(spacer, firstEl);
      } else {
        rowEl.insertBefore(spacer, rowEl.firstChild);
      }
    }

    let folderBtn = rowEl.querySelector(":scope > .nav-folder-btn");
    if (!folderBtn) {
      folderBtn = createNavButton("folder", folder.id, "nav-folder-btn");
      rowEl.appendChild(folderBtn);
    }
    patchNavButton(folderBtn, `📁 ${folder.name}`, unread, isActive);

    let childrenEl = groupEl.querySelector(":scope > .nav-folder-children");
    if (hasFeeds) {
      if (!childrenEl) {
        childrenEl = document.createElement("div");
        childrenEl.className = "nav-folder-children";
        groupEl.appendChild(childrenEl);
      }
      childrenEl.classList.toggle("hidden", isCollapsed);
      if (isCollapsed) {
        if (childrenEl.childElementCount > 0) childrenEl.textContent = "";
      } else {
        const existingFeeds = new Map();
        for (const child of childrenEl.children) {
          const val = child.getAttribute("data-value");
          if (val != null) existingFeeds.set(val, child);
        }
        const desiredFeeds = [];
        const q = state.query;
        for (const feed of folderFeeds) {
          const key = String(feed.id);
          let itemEl = existingFeeds.get(key);
          if (!itemEl) {
            itemEl = createNavButton("feed", feed.id, "is-child");
          }
          patchNavButton(
            itemEl,
            feed.title,
            feed.unreadCount,
            q.kind === "feed" && q.value === feed.id,
          );
          desiredFeeds.push(itemEl);
        }
        reconcileChildren(childrenEl, desiredFeeds);
      }
    } else if (childrenEl) {
      childrenEl.remove();
    }
  }

  function drawerChildKey(el) {
    const section = el.getAttribute("data-section");
    if (section) return `section:${section}`;
    const folderId = el.getAttribute("data-folder-id");
    if (folderId != null && el.classList.contains("nav-folder-group")) {
      return `folder:${folderId}`;
    }
    const nav = el.getAttribute("data-nav");
    if (nav) return `nav:${nav}`;
    const kind = el.getAttribute("data-kind");
    const val = el.getAttribute("data-value");
    if (
      (kind === "feed" ||
        kind === "savedView" ||
        kind === "topic" ||
        kind === "tag") &&
      val != null
    ) {
      return `${kind}:${val}`;
    }
    if (kind) return `smart:${kind}`;
    return null;
  }

  function createColoredNavButton(kind, value, color) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nav-item";
    btn.setAttribute("data-kind", kind);
    btn.setAttribute("data-value", String(value));
    const main = document.createElement("span");
    main.className = "nav-item-main";
    if (color) {
      const dot = document.createElement("span");
      dot.className = "nav-color-dot";
      dot.style.background = color;
      dot.setAttribute("aria-hidden", "true");
      main.appendChild(dot);
    }
    const labelEl = document.createElement("span");
    labelEl.className = "nav-item-label";
    main.appendChild(labelEl);
    const countEl = document.createElement("span");
    countEl.className = "nav-count";
    btn.appendChild(main);
    btn.appendChild(countEl);
    return btn;
  }

  function renderDrawer() {
    const box = $("drawer-content");
    const prevScrollTop = box.scrollTop;
    const q = state.query;
    const isAct = (kind, value = null) =>
      q.kind === kind && (value === null || q.value === value);

    const existing = new Map();
    for (const child of box.children) {
      const k = drawerChildKey(child);
      if (k) existing.set(k, child);
    }

    const desired = [];
    const smart = [
      { kind: "unread", label: tr("unread"), count: state.counts.unread },
      { kind: "all", label: tr("all"), count: "" },
      { kind: "starred", label: tr("starred"), count: state.counts.starred },
      {
        kind: "readLater",
        label: tr("readLater"),
        count: state.counts.readLater,
      },
      { kind: "aiDedup", label: tr("dedup"), count: state.counts.aiDedup },
    ];
    for (const s of smart) {
      const key = `smart:${s.kind}`;
      let btn = existing.get(key);
      if (!btn) btn = createNavButton(s.kind, null, "");
      patchNavButton(btn, s.label, s.count, isAct(s.kind));
      desired.push(btn);
    }

    let highlightsBtn = existing.get("nav:highlights");
    if (!highlightsBtn) {
      highlightsBtn = createNavButton(null, null, "");
      highlightsBtn.setAttribute("data-nav", "highlights");
    }
    patchNavButton(
      highlightsBtn,
      tr("highlights"),
      state.counts.highlights,
      state.highlightsOpen,
    );
    desired.push(highlightsBtn);

    let briefingBtn = existing.get("nav:briefing");
    if (!briefingBtn) {
      briefingBtn = createNavButton(null, null, "");
      briefingBtn.setAttribute("data-nav", "briefing");
    }
    patchNavButton(briefingBtn, tr("briefing"), "", state.briefingOpen);
    desired.push(briefingBtn);

    if (
      state.connection === "offline" ||
      state.offlineFallbackActive ||
      state.query.kind === "offlineCache"
    ) {
      const key = "smart:offlineCache";
      let offlineBtn = existing.get(key);
      if (!offlineBtn) offlineBtn = createNavButton("offlineCache", null, "");
      patchNavButton(
        offlineBtn,
        tr("offlineCachedView"),
        state.cachedArticleIds.size || "",
        isAct("offlineCache"),
      );
      desired.push(offlineBtn);
    }

    if (state.savedViews.length > 0) {
      let titleEl = existing.get("section:savedViews");
      if (!titleEl) {
        titleEl = document.createElement("div");
        titleEl.className = "nav-section-title";
        titleEl.setAttribute("data-section", "savedViews");
      }
      setTextIfChanged(titleEl, tr("savedViews"));
      desired.push(titleEl);

      for (const sv of state.savedViews) {
        const key = `savedView:${sv.id}`;
        let itemEl = existing.get(key);
        if (!itemEl) itemEl = createNavButton("savedView", sv.id, "");
        const count = sv.unreadCount || sv.totalCount || "";
        patchNavButton(itemEl, sv.name, count, isAct("savedView", sv.id));
        desired.push(itemEl);
      }
    }

    if (state.topics.length > 0) {
      let titleEl = existing.get("section:topics");
      if (!titleEl) {
        titleEl = document.createElement("div");
        titleEl.className = "nav-section-title";
        titleEl.setAttribute("data-section", "topics");
      }
      setTextIfChanged(titleEl, tr("topics"));
      desired.push(titleEl);

      for (const topic of state.topics) {
        const key = `topic:${topic.id}`;
        let itemEl = existing.get(key);
        if (!itemEl) {
          itemEl = createColoredNavButton("topic", topic.id, topic.color || "");
        }
        const dot = itemEl.querySelector(".nav-color-dot");
        if (dot && topic.color) dot.style.background = topic.color;
        patchNavButton(
          itemEl,
          topic.name,
          topic.articleCount || "",
          isAct("topic", topic.id),
        );
        desired.push(itemEl);
      }
    }

    if (state.tags.length > 0) {
      let titleEl = existing.get("section:tags");
      if (!titleEl) {
        titleEl = document.createElement("div");
        titleEl.className = "nav-section-title";
        titleEl.setAttribute("data-section", "tags");
      }
      setTextIfChanged(titleEl, tr("tags"));
      desired.push(titleEl);

      let pillsWrap = existing.get("section:tag-pills");
      if (!pillsWrap) {
        pillsWrap = document.createElement("div");
        pillsWrap.className = "nav-tag-pills";
        pillsWrap.setAttribute("data-section", "tag-pills");
      }
      const existingPills = new Map();
      for (const child of pillsWrap.children) {
        const val = child.getAttribute("data-value");
        if (val != null) existingPills.set(val, child);
      }
      const desiredPills = [];
      for (const tag of state.tags) {
        const pKey = String(tag.id);
        let pill = existingPills.get(pKey);
        if (!pill) {
          pill = document.createElement("button");
          pill.type = "button";
          pill.className = "nav-item nav-tag-pill";
          pill.setAttribute("data-kind", "tag");
          pill.setAttribute("data-value", pKey);
          if (tag.color) {
            const dot = document.createElement("span");
            dot.className = "nav-color-dot";
            dot.style.background = tag.color;
            dot.setAttribute("aria-hidden", "true");
            pill.appendChild(dot);
          }
          const nameSpan = document.createElement("span");
          nameSpan.className = "nav-tag-pill-label";
          pill.appendChild(nameSpan);
          const countSpan = document.createElement("span");
          countSpan.className = "nav-tag-pill-count";
          pill.appendChild(countSpan);
        }
        setToggleActiveState(pill, isAct("tag", tag.id), "aria-pressed");
        const nameSpan = pill.querySelector(".nav-tag-pill-label");
        if (nameSpan) setTextIfChanged(nameSpan, `#${tag.name}`);
        const countSpan = pill.querySelector(".nav-tag-pill-count");
        if (countSpan) {
          setTextIfChanged(
            countSpan,
            tag.articleCount ? String(tag.articleCount) : "",
          );
        }
        desiredPills.push(pill);
      }
      reconcileChildren(pillsWrap, desiredPills);
      desired.push(pillsWrap);
    }

    if (state.folders.length > 0) {
      let titleEl = existing.get("section:folders");
      if (!titleEl) {
        titleEl = document.createElement("div");
        titleEl.className = "nav-section-title";
        titleEl.setAttribute("data-section", "folders");
      }
      setTextIfChanged(titleEl, tr("folders"));
      desired.push(titleEl);

      for (const folder of state.folders) {
        const folderFeeds = state.feeds.filter((f) => f.folderId === folder.id);
        const hasFeeds = folderFeeds.length > 0;
        const isCollapsed =
          hasFeeds && Boolean(state.collapsedFolders[String(folder.id)]);
        const key = `folder:${folder.id}`;
        let groupEl = existing.get(key);
        if (!groupEl) {
          groupEl = document.createElement("div");
          groupEl.className = "nav-folder-group";
          groupEl.setAttribute("data-folder-id", String(folder.id));
        }
        patchFolderGroupEl(
          groupEl,
          folder,
          folderFeeds,
          isCollapsed,
          isAct("folder", folder.id),
        );
        desired.push(groupEl);
      }
    }

    const ungrouped = state.feeds.filter((f) => f.folderId == null);
    if (ungrouped.length > 0) {
      let titleEl = existing.get("section:feeds");
      if (!titleEl) {
        titleEl = document.createElement("div");
        titleEl.className = "nav-section-title";
        titleEl.setAttribute("data-section", "feeds");
      }
      setTextIfChanged(titleEl, tr("feeds"));
      desired.push(titleEl);

      for (const feed of ungrouped) {
        const key = `feed:${feed.id}`;
        let itemEl = existing.get(key);
        if (!itemEl) itemEl = createNavButton("feed", feed.id, "");
        patchNavButton(
          itemEl,
          feed.title,
          feed.unreadCount,
          isAct("feed", feed.id),
        );
        desired.push(itemEl);
      }
    }

    reconcileChildren(box, desired);
    box.scrollTop = prevScrollTop;
  }

  function createBookmarkBadgeEl() {
    const span = document.createElement("span");
    span.className = "article-bookmark-badge";
    const label = tr("readLater");
    span.title = label;
    span.setAttribute("aria-label", label);
    span.innerHTML =
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 3a2 2 0 0 0-2 2v16l8-4.5L20 21V5a2 2 0 0 0-2-2H6z" /></svg>';
    return span;
  }

  // ── Podcast helpers, shared <audio> controller, Media Session & sync ──
  const PODCAST_RATES = [0.75, 1, 1.25, 1.5, 2];
  const PODCAST_RATE_KEY = "papr_mobile_podcast_rate";
  const PODCAST_POS_KEY = "papr_mobile_podcast_positions";
  const PODCAST_SYNC_THROTTLE_MS = 10000;
  const PODCAST_NEAR_END_CLEAR_SECS = 15;
  const PODCAST_STALL_TIMEOUT_MS = 15000;

  function loadPodcastRate() {
    try {
      const raw = Number(localStorage.getItem(PODCAST_RATE_KEY));
      return PODCAST_RATES.includes(raw) ? raw : 1;
    } catch {
      return 1;
    }
  }

  function savePodcastRate(rate) {
    try {
      localStorage.setItem(PODCAST_RATE_KEY, String(rate));
    } catch {}
  }

  function loadLocalPodcastPositions() {
    try {
      const raw = localStorage.getItem(PODCAST_POS_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
      }
      const out = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (
          v &&
          typeof v === "object" &&
          typeof v.positionSecs === "number" &&
          Number.isFinite(v.positionSecs) &&
          v.positionSecs >= 0
        ) {
          out[k] = {
            positionSecs: v.positionSecs,
            updatedAt:
              typeof v.updatedAt === "number" && Number.isFinite(v.updatedAt)
                ? v.updatedAt
                : 0,
          };
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  function writeLocalPodcastPositions(map) {
    try {
      const keys = Object.keys(map);
      if (keys.length > 200) {
        const excess = keys.length - 200;
        for (let i = 0; i < excess; i += 1) {
          delete map[keys[i]];
        }
      }
      localStorage.setItem(PODCAST_POS_KEY, JSON.stringify(map));
    } catch {}
  }

  function getLocalPodcastPosition(articleId) {
    const entry = loadLocalPodcastPositions()[String(articleId)];
    return entry && entry.positionSecs > 0 ? entry : null;
  }

  function setLocalPodcastPosition(articleId, positionSecs, updatedAt) {
    const map = loadLocalPodcastPositions();
    const key = String(articleId);
    delete map[key];
    map[key] = {
      positionSecs: Math.floor(positionSecs),
      updatedAt: updatedAt || Date.now(),
    };
    writeLocalPodcastPositions(map);
  }

  function clearLocalPodcastPosition(articleId) {
    const map = loadLocalPodcastPositions();
    const key = String(articleId);
    if (key in map) {
      delete map[key];
      writeLocalPodcastPositions(map);
    }
  }

  function formatClock(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
    const total = Math.floor(seconds);
    const sec = String(total % 60).padStart(2, "0");
    const min = Math.floor(total / 60) % 60;
    const hr = Math.floor(total / 3600);
    return hr > 0
      ? `${hr}:${String(min).padStart(2, "0")}:${sec}`
      : `${min}:${sec}`;
  }

  function formatDurationBadge(seconds) {
    if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) {
      return null;
    }
    const total = Math.floor(seconds);
    const hr = Math.floor(total / 3600);
    const min = Math.floor((total % 3600) / 60);
    if (hr > 0) {
      return min > 0 ? `${hr}h ${min}m` : `${hr}h`;
    }
    if (min > 0) {
      return `${min}m`;
    }
    return formatClock(total);
  }

  function formatRateLabel(rate) {
    return `${rate}x`;
  }

  function parseTimestampSeconds(token) {
    const trimmed = String(token || "").trim();
    const m = trimmed.match(
      /^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?$/,
    );
    if (!m) return null;
    const hasHours = m[1] !== undefined;
    const hours = hasHours ? Number(m[1]) : 0;
    const minutes = Number(m[2]);
    const seconds = Number(m[3]);
    const millis = m[4] ? Number(m[4].padEnd(3, "0")) : 0;
    if (seconds >= 60) return null;
    if (hasHours && minutes >= 60) return null;
    if (!hasHours && minutes > 99) return null;
    return hours * 3600 + minutes * 60 + seconds + millis / 1000;
  }

  const SKIP_LINKIFY_TAGS = new Set([
    "A",
    "BUTTON",
    "CODE",
    "PRE",
    "SCRIPT",
    "STYLE",
    "TEXTAREA",
    "INPUT",
  ]);
  const INLINE_TS_RE =
    /(^|[^\d:/\w])(\[|\()?((?:\d{1,2}:)?\d{1,2}:\d{2})(\]|\))?(?=$|[^\d:/\w])/g;

  function linkifyTimestampsInHtml(html) {
    if (!html || !/\d:\d{2}/.test(html)) return html;
    try {
      const container = document.createElement("div");
      container.innerHTML = html;
      let changed = false;

      const walk = (node) => {
        if (node.nodeType === 1) {
          if (SKIP_LINKIFY_TAGS.has(node.tagName.toUpperCase())) return;
          for (const child of Array.from(node.childNodes)) {
            walk(child);
          }
          return;
        }
        if (node.nodeType !== 3) return;
        const text = node.textContent || "";
        if (!/\d:\d{2}/.test(text)) return;

        let lastIndex = 0;
        const frag = document.createDocumentFragment();
        let localChanged = false;
        INLINE_TS_RE.lastIndex = 0;

        for (const match of text.matchAll(INLINE_TS_RE)) {
          const full = match[0];
          const prefix = match[1];
          const openBracket = match[2] || "";
          const token = match[3];
          const closeBracket = match[4] || "";
          const secs = parseTimestampSeconds(token);
          if (secs === null) continue;
          const balanced =
            (!openBracket && !closeBracket) ||
            (openBracket === "[" && closeBracket === "]") ||
            (openBracket === "(" && closeBracket === ")");
          const matchStart = match.index || 0;
          const prefixEnd =
            matchStart + prefix.length + (balanced ? 0 : openBracket.length);

          if (prefixEnd > lastIndex) {
            frag.appendChild(
              document.createTextNode(text.slice(lastIndex, prefixEnd)),
            );
          }

          const btn = document.createElement("button");
          btn.setAttribute("type", "button");
          btn.setAttribute("class", "podcast-ts-pill");
          btn.setAttribute("data-podcast-start", String(Math.floor(secs)));
          btn.textContent = token;
          frag.appendChild(btn);

          lastIndex =
            matchStart + full.length - (balanced ? 0 : closeBracket.length);
          localChanged = true;
        }

        if (localChanged) {
          if (lastIndex < text.length) {
            frag.appendChild(document.createTextNode(text.slice(lastIndex)));
          }
          if (node.parentNode) {
            node.parentNode.replaceChild(frag, node);
            changed = true;
          }
        }
      };

      walk(container);
      return changed ? container.innerHTML : html;
    } catch {
      return html;
    }
  }

  function findAudioEnclosure(article) {
    if (!article || !Array.isArray(article.enclosures)) return null;
    return (
      article.enclosures.find(
        (enc) =>
          enc &&
          typeof enc.url === "string" &&
          enc.url.trim() &&
          ((typeof enc.mimeType === "string" &&
            enc.mimeType.toLowerCase().startsWith("audio")) ||
            /\.(mp3|m4a|ogg|opus|wav|aac)(\?|$)/i.test(enc.url)),
      ) || null
    );
  }

  function createPodcastBadgeEl(label) {
    const span = document.createElement("span");
    span.className = "article-podcast-badge";
    span.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 18v-6a9 9 0 0 1 18 0v6" /><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z" /></svg><span class="article-podcast-badge-text"></span>';
    const textEl = span.querySelector(".article-podcast-badge-text");
    if (textEl) textEl.textContent = label;
    return span;
  }

  const PLAY_SVG =
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4" /></svg>';
  const PAUSE_SVG =
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1" /><rect x="14" y="4" width="4" height="16" rx="1" /></svg>';
  const SYNC_CHECK_SVG =
    '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2zm-1.1 14.2-3.6-3.6 1.4-1.4 2.2 2.2 4.8-4.8 1.4 1.4z" /></svg>';

  const podcastState = {
    track: null,
    playing: false,
    currentTime: 0,
    duration: 0,
    rate: loadPodcastRate(),
    error: null,
    syncStatus: "idle",
    isScrubbing: false,
    pendingSeek: null,
    loading: false,
    lastServerSyncAt: 0,
    stallTimer: null,
    syncSeq: 0,
  };
  const pendingPodcastPositions = new Map();

  function getPodcastAudioEl() {
    return $("podcast-audio");
  }

  function clearStallTimer() {
    if (podcastState.stallTimer !== null) {
      clearTimeout(podcastState.stallTimer);
      podcastState.stallTimer = null;
    }
  }

  function pushPlaybackPosition(
    articleId,
    seconds,
    duration,
    updatedAt,
    immediate,
    useKeepalive,
  ) {
    if (!Number.isFinite(seconds) || seconds < 0) return;
    const cleanDur =
      typeof duration === "number" && Number.isFinite(duration) && duration > 0
        ? duration
        : null;
    const nearEnd =
      cleanDur !== null && seconds >= cleanDur - PODCAST_NEAR_END_CLEAR_SECS;
    const ts = updatedAt || Date.now();

    if (seconds < 1 || nearEnd) {
      clearLocalPodcastPosition(articleId);
    } else {
      setLocalPodcastPosition(articleId, seconds, ts);
    }

    const now = Date.now();
    if (
      !immediate &&
      !nearEnd &&
      seconds >= 1 &&
      now - podcastState.lastServerSyncAt < PODCAST_SYNC_THROTTLE_MS
    ) {
      return;
    }
    podcastState.lastServerSyncAt = now;
    if (podcastState.track && podcastState.track.articleId === articleId) {
      podcastState.syncStatus = "syncing";
      updateInlinePodcastPlayerUi();
    }

    const posSecs = seconds < 1 || nearEnd ? seconds : Math.floor(seconds);
    const payload = JSON.stringify({
      positionSecs: posSecs,
      durationSecs: cleanDur,
      updatedAt: ts,
    });
    const url = `/api/articles/${articleId}/playback-position`;

    if (useKeepalive) {
      try {
        const headers = { "Content-Type": "application/json" };
        const token = getToken();
        if (token) headers.Authorization = `Bearer ${token}`;
        fetch(url, {
          method: "PUT",
          headers,
          body: payload,
          keepalive: true,
        }).catch(() => {});
      } catch {}
      return;
    }

    apiFetch(url, {
      method: "PUT",
      body: payload,
    })
      .then((res) => {
        settlePlaybackPositionSync(articleId, ts, res);
      })
      .catch(() => {
        const existing = pendingPodcastPositions.get(articleId);
        if (!existing || existing.updatedAt <= ts) {
          pendingPodcastPositions.set(articleId, {
            articleId,
            positionSecs: posSecs,
            durationSecs: cleanDur,
            updatedAt: ts,
          });
        }
        markPodcastSyncOffline(articleId);
      });
  }

  function settlePlaybackPositionSync(articleId, ts, res) {
    const existing = pendingPodcastPositions.get(articleId);
    if (existing && existing.updatedAt <= ts) {
      pendingPodcastPositions.delete(articleId);
    }
    if (res && res.position && typeof res.position.positionSecs === "number") {
      setLocalPodcastPosition(
        articleId,
        res.position.positionSecs,
        res.position.updatedAt || ts,
      );
    }
    if (podcastState.track && podcastState.track.articleId === articleId) {
      podcastState.syncStatus = pendingPodcastPositions.has(articleId)
        ? "offline"
        : "synced";
      updateInlinePodcastPlayerUi();
    }
  }

  function markPodcastSyncOffline(articleId) {
    if (podcastState.track && podcastState.track.articleId === articleId) {
      podcastState.syncStatus = "offline";
      updateInlinePodcastPlayerUi();
    }
  }

  async function flushPendingPlaybackPositions() {
    if (pendingPodcastPositions.size === 0) return;
    const entries = Array.from(pendingPodcastPositions.values());
    for (const entry of entries) {
      const { articleId, positionSecs, durationSecs, updatedAt } = entry;
      if (podcastState.track && podcastState.track.articleId === articleId) {
        podcastState.syncStatus = "syncing";
        updateInlinePodcastPlayerUi();
      }
      try {
        const res = await apiFetch(
          `/api/articles/${articleId}/playback-position`,
          {
            method: "PUT",
            body: JSON.stringify({
              positionSecs,
              durationSecs,
              updatedAt,
            }),
          },
        );
        settlePlaybackPositionSync(articleId, updatedAt, res);
      } catch {
        markPodcastSyncOffline(articleId);
      }
    }
  }

  async function fetchAndReconcilePlaybackPosition(articleId, knownDuration) {
    const seq = ++podcastState.syncSeq;
    const local = getLocalPodcastPosition(articleId);
    try {
      const res = await apiFetch(
        `/api/articles/${articleId}/playback-position`,
      );
      if (seq !== podcastState.syncSeq) return null;
      const remote = res && res.position ? res.position : null;
      let resolved = local ? local.positionSecs : null;

      if (
        remote &&
        typeof remote.positionSecs === "number" &&
        Number.isFinite(remote.positionSecs) &&
        remote.positionSecs > 0
      ) {
        const remoteTs =
          typeof remote.updatedAt === "number" &&
          Number.isFinite(remote.updatedAt)
            ? remote.updatedAt
            : 0;
        if (!local || remoteTs >= local.updatedAt) {
          resolved = Math.floor(remote.positionSecs);
          setLocalPodcastPosition(articleId, resolved, remoteTs);
        } else {
          // Local is strictly newer — push up to server.
          pushPlaybackPosition(
            articleId,
            local.positionSecs,
            knownDuration,
            local.updatedAt,
            true,
            false,
          );
        }
      } else if (local && local.positionSecs > 0) {
        pushPlaybackPosition(
          articleId,
          local.positionSecs,
          knownDuration,
          local.updatedAt,
          true,
          false,
        );
      }

      if (podcastState.track && podcastState.track.articleId === articleId) {
        podcastState.syncStatus = "synced";
        const audio = getPodcastAudioEl();
        if (
          resolved !== null &&
          resolved > 0 &&
          podcastState.pendingSeek === null &&
          audio &&
          !podcastState.playing &&
          Math.abs((audio.currentTime || 0) - resolved) > 1.5
        ) {
          const dur =
            Number.isFinite(audio.duration) && audio.duration > 0
              ? audio.duration
              : podcastState.duration;
          if (!dur || resolved < dur - PODCAST_NEAR_END_CLEAR_SECS) {
            if (audio.readyState >= 1) {
              audio.currentTime = resolved;
              podcastState.currentTime = resolved;
            } else {
              podcastState.pendingSeek = resolved;
              podcastState.currentTime = resolved;
            }
          }
        }
      }
      updateInlinePodcastPlayerUi();
      updateMiniPlayerUi();
      return resolved;
    } catch {
      return local ? local.positionSecs : null;
    }
  }

  function updateMediaSession() {
    const ms =
      typeof navigator !== "undefined" ? navigator.mediaSession : undefined;
    const track = podcastState.track;
    if (!ms) return;
    if (!track) {
      try {
        ms.playbackState = "none";
      } catch {}
      return;
    }
    if (typeof MediaMetadata !== "undefined") {
      try {
        ms.metadata = new MediaMetadata({
          title: track.title,
          artist: track.feedTitle,
          artwork: track.artwork ? [{ src: track.artwork }] : [],
        });
      } catch {}
    }
    try {
      ms.playbackState = podcastState.playing ? "playing" : "paused";
    } catch {}
    const bind = (action, handler) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {}
    };
    bind("play", () => {
      if (podcastState.track) {
        const audio = getPodcastAudioEl();
        if (audio) audio.play().catch(() => {});
      }
    });
    bind("pause", () => {
      const audio = getPodcastAudioEl();
      if (audio) audio.pause();
    });
    bind("seekbackward", (details) => {
      const offset = (details && details.seekOffset) || 15;
      seekPodcastBy(-offset);
    });
    bind("seekforward", (details) => {
      const offset = (details && details.seekOffset) || 30;
      seekPodcastBy(offset);
    });
    bind("seekto", (details) => {
      if (
        details &&
        details.seekTime != null &&
        Number.isFinite(details.seekTime)
      ) {
        seekPodcastTo(details.seekTime);
      }
    });
    if (
      typeof ms.setPositionState === "function" &&
      podcastState.duration > 0 &&
      Number.isFinite(podcastState.duration)
    ) {
      try {
        ms.setPositionState({
          duration: podcastState.duration,
          playbackRate: podcastState.rate,
          position: Math.min(
            podcastState.duration,
            Math.max(0, podcastState.currentTime),
          ),
        });
      } catch {}
    }
  }

  function buildPodcastTrack(article) {
    const enc = findAudioEnclosure(article);
    if (!enc) return null;
    const artwork = article.imageUrl
      ? proxyImageUrl(article.imageUrl, article.url)
      : "";
    return {
      articleId: article.id,
      title: (article.title || "").trim() || tr("untitled"),
      feedTitle: article.feedTitle || "",
      src: enc.url,
      artwork,
      durationSecs:
        typeof article.durationSecs === "number" && article.durationSecs > 0
          ? article.durationSecs
          : null,
    };
  }

  function loadPodcastTrack(track, options) {
    const audio = getPodcastAudioEl();
    if (!audio || !track) return;
    const opts = options || {};

    // Flush outgoing track's position before switching.
    if (
      podcastState.track &&
      podcastState.track.articleId !== track.articleId &&
      podcastState.currentTime > 0
    ) {
      pushPlaybackPosition(
        podcastState.track.articleId,
        podcastState.currentTime,
        podcastState.duration,
        Date.now(),
        true,
        false,
      );
    }

    const isSameTrack =
      podcastState.track &&
      podcastState.track.articleId === track.articleId &&
      podcastState.track.src === track.src;

    if (!isSameTrack || opts.forceReload) {
      clearStallTimer();
      podcastState.track = track;
      podcastState.error = null;
      podcastState.loading = true;
      podcastState.lastServerSyncAt = 0;
      const local = getLocalPodcastPosition(track.articleId);
      const startPos =
        typeof opts.seekTo === "number" && Number.isFinite(opts.seekTo)
          ? Math.max(0, opts.seekTo)
          : local
            ? local.positionSecs
            : 0;
      podcastState.pendingSeek = startPos > 0 ? startPos : null;
      podcastState.currentTime = startPos;
      podcastState.duration = track.durationSecs || 0;
      podcastState.syncStatus = local ? "synced" : "idle";
      audio.src = track.src;
      audio.playbackRate = podcastState.rate;
      audio.defaultPlaybackRate = podcastState.rate;
      audio.load();
      if (startPos > 0 && audio.readyState >= 1) {
        try {
          audio.currentTime = startPos;
        } catch {}
      }
      if (opts.seekTo == null) {
        void fetchAndReconcilePlaybackPosition(
          track.articleId,
          track.durationSecs,
        );
      }
    } else if (
      typeof opts.seekTo === "number" &&
      Number.isFinite(opts.seekTo)
    ) {
      seekPodcastTo(opts.seekTo);
    }

    if (opts.autoplay) {
      podcastState.error = null;
      const p = audio.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          podcastState.playing = true;
          updateMediaSession();
          updateInlinePodcastPlayerUi();
          updateMiniPlayerUi();
        }).catch(() => {
          podcastState.playing = false;
          updateInlinePodcastPlayerUi();
          updateMiniPlayerUi();
        });
      } else {
        podcastState.playing = true;
      }
    }

    updateMediaSession();
    updateInlinePodcastPlayerUi();
    updateMiniPlayerUi();
  }

  function togglePodcastPlay(article) {
    const audio = getPodcastAudioEl();
    if (!audio) return;
    if (article) {
      const track = buildPodcastTrack(article);
      if (!track) return;
      if (
        !podcastState.track ||
        podcastState.track.articleId !== track.articleId ||
        podcastState.error
      ) {
        loadPodcastTrack(track, {
          autoplay: true,
          forceReload: Boolean(podcastState.error),
        });
        return;
      }
    }
    if (!podcastState.track) return;
    if (podcastState.playing) {
      audio.pause();
    } else {
      if (podcastState.error) {
        loadPodcastTrack(podcastState.track, {
          autoplay: true,
          forceReload: true,
        });
        return;
      }
      podcastState.error = null;
      const p = audio.play();
      if (p && typeof p.catch === "function") {
        p.catch(() => {
          podcastState.playing = false;
          updateInlinePodcastPlayerUi();
          updateMiniPlayerUi();
        });
      }
    }
  }

  function seekPodcastTo(seconds, article) {
    if (!Number.isFinite(seconds)) return;
    const clamped = Math.max(0, seconds);
    if (
      article &&
      (!podcastState.track || podcastState.track.articleId !== article.id)
    ) {
      const track = buildPodcastTrack(article);
      if (!track) return;
      loadPodcastTrack(track, { seekTo: clamped, autoplay: true });
      pushPlaybackPosition(
        track.articleId,
        clamped,
        track.durationSecs,
        Date.now(),
        true,
        false,
      );
      return;
    }
    const audio = getPodcastAudioEl();
    if (!audio || !podcastState.track) return;
    const dur =
      Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : podcastState.duration;
    const target = dur > 0 ? Math.min(dur, clamped) : clamped;
    if (audio.readyState >= 1) {
      audio.currentTime = target;
      podcastState.pendingSeek = null;
    } else {
      podcastState.pendingSeek = target;
    }
    podcastState.currentTime = target;
    pushPlaybackPosition(
      podcastState.track.articleId,
      target,
      dur,
      Date.now(),
      true,
      false,
    );
    updateMediaSession();
    updateInlinePodcastPlayerUi();
    updateMiniPlayerUi();
  }

  function seekPodcastBy(delta, article) {
    if (
      article &&
      (!podcastState.track || podcastState.track.articleId !== article.id)
    ) {
      const local = getLocalPodcastPosition(article.id);
      const base = local ? local.positionSecs : 0;
      seekPodcastTo(Math.max(0, base + delta), article);
      return;
    }
    seekPodcastTo(Math.max(0, podcastState.currentTime + delta));
  }

  function cyclePodcastRate() {
    const idx = PODCAST_RATES.indexOf(podcastState.rate);
    const next = PODCAST_RATES[(idx + 1) % PODCAST_RATES.length];
    podcastState.rate = next;
    savePodcastRate(next);
    const audio = getPodcastAudioEl();
    if (audio) {
      audio.defaultPlaybackRate = next;
      audio.playbackRate = next;
    }
    updateMediaSession();
    updateInlinePodcastPlayerUi();
  }

  function closePodcastPlayer() {
    const audio = getPodcastAudioEl();
    if (podcastState.track && podcastState.currentTime > 0) {
      pushPlaybackPosition(
        podcastState.track.articleId,
        podcastState.currentTime,
        podcastState.duration,
        Date.now(),
        true,
        false,
      );
    }
    clearStallTimer();
    podcastState.loading = true;
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
      try {
        audio.load();
      } catch {}
    }
    podcastState.track = null;
    podcastState.playing = false;
    podcastState.currentTime = 0;
    podcastState.duration = 0;
    podcastState.error = null;
    podcastState.isScrubbing = false;
    podcastState.pendingSeek = null;
    podcastState.loading = false;
    miniArtFailedUrl = null;
    updateMediaSession();
    updateInlinePodcastPlayerUi();
    updateMiniPlayerUi();
  }

  function highlightActiveTimestampPills(currentSecs) {
    const pills = document.querySelectorAll(
      "#reader-article .podcast-ts-pill[data-podcast-start]",
    );
    if (!pills.length) return;
    let bestPill = null;
    let bestStart = -1;
    for (const pill of pills) {
      const start = Number(pill.getAttribute("data-podcast-start"));
      if (
        Number.isFinite(start) &&
        start <= currentSecs &&
        start >= bestStart
      ) {
        bestStart = start;
        bestPill = pill;
      }
    }
    for (const pill of pills) {
      pill.classList.toggle("is-active", pill === bestPill);
    }
  }

  function updateInlinePodcastPlayerUi() {
    const card = $("podcast-inline-player");
    if (!card) return;
    const cardArticleId = Number(card.getAttribute("data-article-id"));
    const isLoaded =
      podcastState.track !== null &&
      podcastState.track.articleId === cardArticleId;

    let cur = 0;
    let dur = 0;
    let isPlaying = false;
    let err = null;
    let syncStatus = "idle";

    if (isLoaded) {
      cur = podcastState.currentTime;
      dur = podcastState.duration;
      isPlaying = podcastState.playing;
      err = podcastState.error;
      syncStatus = podcastState.syncStatus;
    } else {
      const local = getLocalPodcastPosition(cardArticleId);
      cur = local ? local.positionSecs : 0;
      const a = state.currentArticle;
      dur =
        a && a.id === cardArticleId && a.durationSecs > 0 ? a.durationSecs : 0;
      syncStatus = pendingPodcastPositions.has(cardArticleId)
        ? "offline"
        : local
          ? "synced"
          : "idle";
    }

    if (!podcastState.isScrubbing) {
      const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
      const scrubber = card.querySelector(".podcast-scrubber");
      if (scrubber) {
        scrubber.max = String(dur > 0 ? Math.floor(dur) : 100);
        scrubber.value = String(dur > 0 ? Math.floor(cur) : 0);
        scrubber.style.setProperty("--progress", `${pct.toFixed(1)}%`);
      }

      const elapsedEl = card.querySelector(".podcast-time-elapsed");
      if (elapsedEl) elapsedEl.textContent = formatClock(cur);

      const remEl = card.querySelector(".podcast-time-remaining");
      if (remEl) {
        remEl.textContent =
          dur > 0 ? `-${formatClock(Math.max(0, dur - cur))}` : "--:--";
      }
    }

    const syncEl = card.querySelector(".podcast-sync-status");
    if (syncEl) {
      if (syncStatus === "syncing") {
        syncEl.classList.remove("hidden");
        syncEl.innerHTML = `${SYNC_CHECK_SVG}<span>${escapeHtml(tr("podcastSyncing"))}</span>`;
      } else if (syncStatus === "synced") {
        syncEl.classList.remove("hidden");
        syncEl.innerHTML = `${SYNC_CHECK_SVG}<span>${escapeHtml(tr("podcastSynced"))}</span>`;
      } else if (syncStatus === "offline") {
        syncEl.classList.remove("hidden");
        syncEl.innerHTML = `<span>${escapeHtml(tr("podcastSyncOffline"))}</span>`;
      } else {
        syncEl.textContent = "";
        syncEl.classList.add("hidden");
      }
    }

    const playBtn = card.querySelector(".podcast-play-btn");
    if (playBtn) {
      playBtn.innerHTML = isPlaying ? PAUSE_SVG : PLAY_SVG;
      playBtn.setAttribute(
        "aria-label",
        isPlaying ? tr("podcastPause") : tr("podcastPlay"),
      );
      playBtn.setAttribute("aria-pressed", isPlaying ? "true" : "false");
    }

    syncPodcastButtonLabels(card, podcastState.rate);

    const errBar = card.querySelector(".podcast-error-bar");
    if (errBar) {
      errBar.classList.toggle("hidden", !err);
      const errText = errBar.querySelector(".podcast-error-text");
      if (errText && err) errText.textContent = err;
    }

    if (isLoaded && cur > 0) {
      highlightActiveTimestampPills(cur);
    }
  }

  let miniArtFailedUrl = null;

  function isViewingActivePodcastEpisode() {
    const readerEl = $("reader-view");
    const readerActive = Boolean(
      readerEl && readerEl.classList.contains("active"),
    );
    const overlayActive = Boolean(state.briefingOpen || state.highlightsOpen);
    const track = podcastState.track;
    return Boolean(
      readerActive &&
        !overlayActive &&
        state.currentArticle &&
        track &&
        state.currentArticle.id === track.articleId,
    );
  }

  function updateMiniPlayerUi() {
    const mini = $("podcast-mini-player");
    const appShell = $("app");
    if (!mini || !appShell) return;

    const readerActive = $("reader-view").classList.contains("active");
    const overlayActive = Boolean(state.briefingOpen || state.highlightsOpen);
    const track = podcastState.track;
    const viewingActiveEpisode = isViewingActivePodcastEpisode();
    const show = Boolean(track) && !viewingActiveEpisode;
    const hasError = Boolean(track && podcastState.error);

    mini.classList.toggle("hidden", !show);
    mini.classList.toggle("is-error", hasError);
    if (hasError) {
      mini.setAttribute("aria-live", "polite");
    } else {
      mini.removeAttribute("aria-live");
    }
    appShell.classList.toggle("has-mini-player", show);
    appShell.classList.toggle(
      "is-reader-active",
      readerActive && !overlayActive,
    );

    if (!track) return;

    const titleEl = $("podcast-mini-title");
    if (titleEl) {
      const displayTitle = hasError
        ? `${track.title} · ${podcastState.error}`
        : track.title;
      setTextIfChanged(titleEl, displayTitle);
    }

    const artEl = $("podcast-mini-art");
    const fallbackEl = $("podcast-mini-art-fallback");
    if (artEl && fallbackEl) {
      if (track.artwork && track.artwork !== miniArtFailedUrl) {
        if (artEl.getAttribute("src") !== track.artwork) {
          miniArtFailedUrl = null;
          artEl.setAttribute("src", track.artwork);
        }
        artEl.classList.remove("hidden");
        fallbackEl.classList.add("hidden");
      } else {
        artEl.classList.add("hidden");
        fallbackEl.classList.remove("hidden");
      }
    }

    const playBtn = $("podcast-mini-play");
    if (playBtn) {
      playBtn.innerHTML = podcastState.playing ? PAUSE_SVG : PLAY_SVG;
      playBtn.setAttribute(
        "aria-label",
        podcastState.playing ? tr("podcastPause") : tr("podcastPlay"),
      );
      playBtn.setAttribute(
        "aria-pressed",
        podcastState.playing ? "true" : "false",
      );
    }

    const fillEl = $("podcast-mini-progress-fill");
    if (fillEl) {
      if (hasError) {
        fillEl.style.width = "100%";
      } else {
        const pct =
          podcastState.duration > 0
            ? Math.min(
                100,
                Math.max(
                  0,
                  (podcastState.currentTime / podcastState.duration) * 100,
                ),
              )
            : 0;
        fillEl.style.width = `${pct.toFixed(1)}%`;
      }
    }
  }

  function initPodcastAudioController() {
    const audio = getPodcastAudioEl();
    if (!audio) return;

    audio.addEventListener("loadedmetadata", () => {
      podcastState.loading = false;
      clearStallTimer();
      const dur = audio.duration;
      if (Number.isFinite(dur) && dur > 0) {
        podcastState.duration = dur;
      }
      audio.playbackRate = podcastState.rate;
      if (podcastState.pendingSeek !== null) {
        const target =
          podcastState.duration > 0
            ? Math.min(podcastState.duration, podcastState.pendingSeek)
            : podcastState.pendingSeek;
        audio.currentTime = target;
        podcastState.currentTime = target;
        podcastState.pendingSeek = null;
      }
      updateMediaSession();
      updateInlinePodcastPlayerUi();
      updateMiniPlayerUi();
    });

    audio.addEventListener("timeupdate", () => {
      const cur = audio.currentTime;
      const dur =
        Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration
          : podcastState.duration;
      if (Number.isFinite(cur) && cur >= 0) {
        podcastState.currentTime = cur;
      }
      if (dur > 0) {
        podcastState.duration = dur;
      }
      if (podcastState.track && podcastState.playing && cur > 0) {
        pushPlaybackPosition(
          podcastState.track.articleId,
          cur,
          dur,
          Date.now(),
          false,
          false,
        );
      }
      updateInlinePodcastPlayerUi();
      updateMiniPlayerUi();
    });

    audio.addEventListener("play", () => {
      podcastState.loading = false;
      podcastState.playing = true;
      podcastState.error = null;
      clearStallTimer();
      updateMediaSession();
      updateInlinePodcastPlayerUi();
      updateMiniPlayerUi();
    });

    audio.addEventListener("playing", () => {
      podcastState.error = null;
      clearStallTimer();
      updateInlinePodcastPlayerUi();
      updateMiniPlayerUi();
    });

    audio.addEventListener("pause", () => {
      if (podcastState.loading) return;
      podcastState.playing = false;
      clearStallTimer();
      const pos =
        Number.isFinite(audio.currentTime) && audio.currentTime > 0
          ? audio.currentTime
          : podcastState.currentTime;
      podcastState.currentTime = pos;
      if (podcastState.track && pos > 0) {
        pushPlaybackPosition(
          podcastState.track.articleId,
          pos,
          podcastState.duration,
          Date.now(),
          true,
          false,
        );
      }
      updateMediaSession();
      updateInlinePodcastPlayerUi();
      updateMiniPlayerUi();
    });

    audio.addEventListener("ended", () => {
      podcastState.playing = false;
      clearStallTimer();
      if (podcastState.track) {
        const dur =
          podcastState.duration > 0
            ? podcastState.duration
            : podcastState.currentTime;
        pushPlaybackPosition(
          podcastState.track.articleId,
          dur,
          dur,
          Date.now(),
          true,
          false,
        );
      }
      updateMediaSession();
      updateInlinePodcastPlayerUi();
      updateMiniPlayerUi();
    });

    audio.addEventListener("error", () => {
      if (!podcastState.track) return;
      clearStallTimer();
      podcastState.loading = false;
      podcastState.playing = false;
      podcastState.error = tr("podcastLoadError");
      updateMediaSession();
      updateInlinePodcastPlayerUi();
      updateMiniPlayerUi();
      if (!isViewingActivePodcastEpisode()) {
        showToast(podcastState.error);
      }
    });

    audio.addEventListener("stalled", () => {
      if (!podcastState.track || !podcastState.playing) return;
      clearStallTimer();
      podcastState.stallTimer = setTimeout(() => {
        if (
          podcastState.track &&
          podcastState.playing &&
          audio.readyState < 3
        ) {
          podcastState.error = tr("podcastLoadError");
          updateInlinePodcastPlayerUi();
          updateMiniPlayerUi();
          if (!isViewingActivePodcastEpisode()) {
            showToast(podcastState.error);
          }
        }
      }, PODCAST_STALL_TIMEOUT_MS);
    });

    const miniArt = $("podcast-mini-art");
    if (miniArt) {
      miniArt.addEventListener("error", () => {
        const failedSrc = miniArt.getAttribute("src");
        if (failedSrc) miniArtFailedUrl = failedSrc;
        miniArt.classList.add("hidden");
        const fallbackEl = $("podcast-mini-art-fallback");
        if (fallbackEl) fallbackEl.classList.remove("hidden");
      });
    }

    const miniOpen = $("podcast-mini-open");
    if (miniOpen) {
      miniOpen.addEventListener("click", () => {
        if (!podcastState.track) return;
        const articleId = podcastState.track.articleId;
        if (state.briefingOpen) {
          jumpFromBriefingToArticle(articleId);
        } else if (state.highlightsOpen) {
          jumpFromHighlightsToArticle(articleId);
        } else {
          openArticle(articleId);
        }
      });
    }
    const miniPlay = $("podcast-mini-play");
    if (miniPlay) {
      miniPlay.addEventListener("click", () => togglePodcastPlay());
    }
    const miniClose = $("podcast-mini-close");
    if (miniClose) {
      miniClose.addEventListener("click", () => closePodcastPlayer());
    }

    window.addEventListener("pagehide", () => {
      const pos =
        Number.isFinite(audio.currentTime) && audio.currentTime > 0
          ? audio.currentTime
          : podcastState.currentTime;
      if (podcastState.track && pos > 0) {
        pushPlaybackPosition(
          podcastState.track.articleId,
          pos,
          podcastState.duration,
          Date.now(),
          true,
          true,
        );
      }
    });
  }

  const SWIPE_DEADZONE_PX = 10;
  const SWIPE_LOCK_RATIO = 1.5;
  const SWIPE_EDGE_GUARD_PX = 20;
  const SWIPE_READ_THRESHOLD_PX = 76;
  const SWIPE_READ_MAX_PX = 128;
  const SWIPE_LEFT_OPEN_WIDTH_PX = 160;
  const SWIPE_LEFT_SNAP_THRESHOLD_PX = 56;
  const SWIPE_LEFT_MAX_PX = 184;
  const PTR_THRESHOLD_PX = 64;
  const PTR_MAX_PULL_PX = 96;
  const PTR_REFRESHING_HEIGHT_PX = 44;

  let openSwipeArticleId = null;
  let suppressListClickUntil = 0;
  let ptrState = "idle";

  function createSwipeSvgIcon(kind, active) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("width", "18");
    svg.setAttribute("height", "18");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "2");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    svg.setAttribute("aria-hidden", "true");
    if (kind === "read") {
      if (active) {
        const circle = document.createElementNS(ns, "circle");
        circle.setAttribute("cx", "12");
        circle.setAttribute("cy", "12");
        circle.setAttribute("r", "8");
        svg.appendChild(circle);
      } else {
        const poly = document.createElementNS(ns, "polyline");
        poly.setAttribute("points", "20 6 9 17 4 12");
        svg.appendChild(poly);
      }
    } else if (kind === "star") {
      svg.setAttribute("fill", active ? "currentColor" : "none");
      const poly = document.createElementNS(ns, "polygon");
      poly.setAttribute(
        "points",
        "12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2",
      );
      svg.appendChild(poly);
    } else if (kind === "read-later") {
      svg.setAttribute("fill", active ? "currentColor" : "none");
      const path = document.createElementNS(ns, "path");
      path.setAttribute(
        "d",
        "M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z",
      );
      svg.appendChild(path);
    }
    return svg;
  }

  function setSwipeCardOffset(item, offsetX) {
    if (!item) return;
    const card = item.querySelector(":scope > .article-card");
    if (!card) return;
    card.style.transform =
      offsetX === 0 ? "" : `translate3d(${Math.round(offsetX)}px, 0, 0)`;
    item.classList.toggle("is-swipe-right", offsetX > 0);
    item.classList.toggle("is-swipe-left", offsetX < 0);
    item.classList.toggle(
      "is-threshold-met",
      offsetX >= SWIPE_READ_THRESHOLD_PX,
    );
  }

  function syncSwipeButtonsTabindex(item, expanded) {
    const rightActions = item.querySelector(
      ":scope > .article-swipe-actions.is-right",
    );
    if (!rightActions) return;
    rightActions.setAttribute("aria-hidden", expanded ? "false" : "true");
    rightActions.querySelectorAll(".article-swipe-btn").forEach((btn) => {
      btn.setAttribute("tabindex", expanded ? "0" : "-1");
    });
  }

  function closeSwipeCard(item) {
    if (!item) return;
    const id = Number(item.getAttribute("data-id"));
    item.classList.remove("is-swiping", "is-swiped-left");
    setSwipeCardOffset(item, 0);
    syncSwipeButtonsTabindex(item, false);
    if (openSwipeArticleId === id) {
      openSwipeArticleId = null;
    }
  }

  function closeAllSwipeCards(exceptItem = null) {
    const listEl = $("article-list");
    if (!listEl) {
      openSwipeArticleId = null;
      return;
    }
    listEl
      .querySelectorAll(
        ".article-swipe-item.is-swiped-left, .article-swipe-item.is-swipe-left, .article-swipe-item.is-swipe-right",
      )
      .forEach((el) => {
        if (el !== exceptItem) closeSwipeCard(el);
      });
    if (!exceptItem) {
      openSwipeArticleId = null;
    }
  }

  function openSwipeCard(item) {
    if (!item) return;
    closeAllSwipeCards(item);
    const id = Number(item.getAttribute("data-id"));
    item.classList.remove("is-swiping");
    item.classList.add("is-swiped-left");
    setSwipeCardOffset(item, -SWIPE_LEFT_OPEN_WIDTH_PX);
    syncSwipeButtonsTabindex(item, true);
    if (!Number.isNaN(id)) {
      openSwipeArticleId = id;
    }
  }

  function updatePullRefreshUi(nextState, pullPx = 0) {
    ptrState = nextState;
    const indicator = $("pull-refresh-indicator");
    const textEl = $("pull-refresh-text");
    if (!indicator || !textEl) return;
    indicator.dataset.state = nextState;
    const visible = nextState !== "idle";
    indicator.setAttribute("aria-hidden", visible ? "false" : "true");
    indicator.classList.toggle("is-visible", visible);
    indicator.classList.toggle(
      "is-pulling",
      nextState === "pulling" || nextState === "ready",
    );
    indicator.classList.toggle("is-ready", nextState === "ready");
    indicator.classList.toggle("is-refreshing", nextState === "refreshing");
    const height =
      nextState === "idle"
        ? 0
        : nextState === "refreshing"
          ? PTR_REFRESHING_HEIGHT_PX
          : Math.max(0, Math.round(pullPx));
    indicator.style.height = `${height}px`;
    const progress =
      nextState === "refreshing"
        ? 1
        : Math.min(1, Math.max(0, height / PTR_THRESHOLD_PX));
    indicator.style.setProperty("--ptr-progress", progress.toFixed(3));
    const label =
      nextState === "pulling"
        ? tr("pullToRefresh")
        : nextState === "ready"
          ? tr("releaseToRefresh")
          : nextState === "refreshing"
            ? tr("refreshing")
            : "";
    setTextIfChanged(textEl, label);
  }

  function createArticleCardEl(a) {
    const wrap = document.createElement("div");
    wrap.className = "article-swipe-item";
    wrap.setAttribute("data-id", String(a.id));

    const leftActions = document.createElement("div");
    leftActions.className = "article-swipe-actions is-left";
    leftActions.setAttribute("aria-hidden", "true");
    const readAction = document.createElement("div");
    readAction.className = "article-swipe-read-action";
    const readIconSlot = document.createElement("span");
    readIconSlot.className = "article-swipe-read-icon";
    const readLabel = document.createElement("span");
    readLabel.className = "article-swipe-read-label";
    readAction.appendChild(readIconSlot);
    readAction.appendChild(readLabel);
    leftActions.appendChild(readAction);
    wrap.appendChild(leftActions);

    const rightActions = document.createElement("div");
    rightActions.className = "article-swipe-actions is-right";
    rightActions.setAttribute("aria-hidden", "true");

    const starBtn = document.createElement("button");
    starBtn.type = "button";
    starBtn.className = "article-swipe-btn is-star";
    starBtn.setAttribute("data-swipe-action", "star");
    starBtn.setAttribute("tabindex", "-1");
    const starIconSlot = document.createElement("span");
    starIconSlot.className = "article-swipe-btn-icon";
    const starLabel = document.createElement("span");
    starLabel.className = "article-swipe-btn-label";
    starBtn.appendChild(starIconSlot);
    starBtn.appendChild(starLabel);
    rightActions.appendChild(starBtn);

    const rlBtn = document.createElement("button");
    rlBtn.type = "button";
    rlBtn.className = "article-swipe-btn is-read-later";
    rlBtn.setAttribute("data-swipe-action", "read-later");
    rlBtn.setAttribute("tabindex", "-1");
    const rlIconSlot = document.createElement("span");
    rlIconSlot.className = "article-swipe-btn-icon";
    const rlLabel = document.createElement("span");
    rlLabel.className = "article-swipe-btn-label";
    rlBtn.appendChild(rlIconSlot);
    rlBtn.appendChild(rlLabel);
    rightActions.appendChild(rlBtn);

    wrap.appendChild(rightActions);

    const card = document.createElement("div");
    card.className = "article-card";
    card.setAttribute("data-id", String(a.id));

    const body = document.createElement("div");
    body.className = "article-card-body";
    body.setAttribute("role", "button");
    body.setAttribute("tabindex", "0");

    const meta = document.createElement("div");
    meta.className = "article-meta-row";

    const dot = document.createElement("span");
    dot.className = "unread-dot";
    meta.appendChild(dot);

    const feedLabel = document.createElement("span");
    feedLabel.className = "article-feed-label";
    meta.appendChild(feedLabel);

    const timeEl = document.createElement("span");
    timeEl.className = "article-time";
    meta.appendChild(timeEl);

    body.appendChild(meta);

    const titleEl = document.createElement("h3");
    titleEl.className = "article-title";
    body.appendChild(titleEl);

    card.appendChild(body);

    const actionsBtn = document.createElement("button");
    actionsBtn.type = "button";
    actionsBtn.className = "article-card-actions-btn";
    actionsBtn.setAttribute("aria-haspopup", "dialog");
    actionsBtn.setAttribute("aria-expanded", "false");
    actionsBtn.setAttribute("aria-label", tr("articleActions"));
    actionsBtn.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="12" cy="19" r="1.8" /></svg>';
    card.appendChild(actionsBtn);

    wrap.appendChild(card);
    patchArticleCardEl(wrap, a);
    return wrap;
  }

  function patchArticleCardEl(itemOrCard, a) {
    const wrap = itemOrCard.classList.contains("article-swipe-item")
      ? itemOrCard
      : itemOrCard.closest(".article-swipe-item");
    const card = itemOrCard.classList.contains("article-card")
      ? itemOrCard
      : itemOrCard.querySelector(":scope > .article-card");
    if (!card) return;
    card.classList.toggle("is-read", Boolean(a.isRead));
    const actionsBtn = card.querySelector(":scope > .article-card-actions-btn");
    if (actionsBtn) {
      const actionLabel = a.title
        ? `${tr("articleActions")}: ${a.title}`
        : tr("articleActions");
      actionsBtn.setAttribute("aria-label", actionLabel);
    }

    if (wrap) {
      const isRead = Boolean(a.isRead);
      const isStarred = Boolean(a.isStarred);
      const isReadLater = Boolean(a.readLater);

      const readLabel = wrap.querySelector(".article-swipe-read-label");
      if (readLabel) {
        setTextIfChanged(
          readLabel,
          tr(isRead ? "swipeMarkUnread" : "swipeMarkRead"),
        );
      }
      const readIconSlot = wrap.querySelector(".article-swipe-read-icon");
      const readIconKey = isRead ? "unread" : "read";
      if (readIconSlot && readIconSlot.dataset.iconState !== readIconKey) {
        readIconSlot.dataset.iconState = readIconKey;
        readIconSlot.textContent = "";
        readIconSlot.appendChild(createSwipeSvgIcon("read", isRead));
      }

      const starBtn = wrap.querySelector('[data-swipe-action="star"]');
      if (starBtn) {
        const starText = tr(isStarred ? "starredBtn" : "star");
        starBtn.classList.toggle("is-active", isStarred);
        starBtn.setAttribute("aria-pressed", isStarred ? "true" : "false");
        starBtn.setAttribute("aria-label", starText);
        const labelEl = starBtn.querySelector(".article-swipe-btn-label");
        if (labelEl) setTextIfChanged(labelEl, starText);
        const iconSlot = starBtn.querySelector(".article-swipe-btn-icon");
        const starKey = isStarred ? "1" : "0";
        if (iconSlot && iconSlot.dataset.iconState !== starKey) {
          iconSlot.dataset.iconState = starKey;
          iconSlot.textContent = "";
          iconSlot.appendChild(createSwipeSvgIcon("star", isStarred));
        }
      }

      const rlBtn = wrap.querySelector('[data-swipe-action="read-later"]');
      if (rlBtn) {
        const rlText = tr(
          isReadLater ? "swipeSavedReadLater" : "swipeReadLater",
        );
        rlBtn.classList.toggle("is-active", isReadLater);
        rlBtn.setAttribute("aria-pressed", isReadLater ? "true" : "false");
        rlBtn.setAttribute("aria-label", rlText);
        const labelEl = rlBtn.querySelector(".article-swipe-btn-label");
        if (labelEl) setTextIfChanged(labelEl, rlText);
        const iconSlot = rlBtn.querySelector(".article-swipe-btn-icon");
        const rlKey = isReadLater ? "1" : "0";
        if (iconSlot && iconSlot.dataset.iconState !== rlKey) {
          iconSlot.dataset.iconState = rlKey;
          iconSlot.textContent = "";
          iconSlot.appendChild(createSwipeSvgIcon("read-later", isReadLater));
        }
      }
    }

    const body = card.querySelector(":scope > .article-card-body");
    const meta = body && body.querySelector(":scope > .article-meta-row");
    if (meta) {
      const feedEl = meta.querySelector(".article-feed-label");
      if (feedEl) setTextIfChanged(feedEl, a.feedTitle || "");

      const timeEl = meta.querySelector(".article-time");
      let podcastEl = meta.querySelector(".article-podcast-badge");
      let starEl = meta.querySelector(".article-star-badge");
      let bookmarkEl = meta.querySelector(".article-bookmark-badge");

      const isPodcast = a.sourceType === "podcast";
      const durBadge = formatDurationBadge(a.durationSecs);
      if (isPodcast || durBadge) {
        const badgeText = durBadge || tr("podcast");
        if (!podcastEl) {
          podcastEl = createPodcastBadgeEl(badgeText);
          meta.insertBefore(podcastEl, starEl || bookmarkEl || timeEl);
        } else {
          const textEl = podcastEl.querySelector(".article-podcast-badge-text");
          if (textEl) setTextIfChanged(textEl, badgeText);
        }
      } else if (podcastEl) {
        podcastEl.remove();
      }

      if (a.isStarred) {
        if (!starEl) {
          starEl = document.createElement("span");
          starEl.className = "article-star-badge";
          starEl.setAttribute("aria-hidden", "true");
          starEl.textContent = "★";
          meta.insertBefore(starEl, bookmarkEl || timeEl);
        }
      } else if (starEl) {
        starEl.remove();
      }

      if (a.readLater) {
        const label = tr("readLater");
        if (!bookmarkEl) {
          bookmarkEl = createBookmarkBadgeEl();
          meta.insertBefore(bookmarkEl, timeEl);
        } else {
          if (bookmarkEl.title !== label) bookmarkEl.title = label;
          if (bookmarkEl.getAttribute("aria-label") !== label) {
            bookmarkEl.setAttribute("aria-label", label);
          }
        }
      } else if (bookmarkEl) {
        bookmarkEl.remove();
      }

      let offlineEl = meta.querySelector(".article-offline-badge");
      const isCachedOffline = state.cachedArticleIds.has(Number(a.id));
      if (isCachedOffline) {
        const offlineLabel = tr("offlineCachedBadge");
        if (!offlineEl) {
          offlineEl = document.createElement("span");
          offlineEl.className = "article-offline-badge";
          meta.insertBefore(offlineEl, timeEl);
        }
        setTextIfChanged(offlineEl, offlineLabel);
      } else if (offlineEl) {
        offlineEl.remove();
      }

      if (timeEl)
        setTextIfChanged(timeEl, relTime(a.publishedAt || a.fetchedAt));
    }

    if (body) {
      const titleEl = body.querySelector(".article-title");
      if (titleEl) setTextIfChanged(titleEl, a.title || tr("untitled"));

      let excerptEl = body.querySelector(".article-excerpt");
      if (a.summary) {
        if (!excerptEl) {
          excerptEl = document.createElement("p");
          excerptEl.className = "article-excerpt";
          body.appendChild(excerptEl);
        }
        setTextIfChanged(excerptEl, a.summary);
      } else if (excerptEl) {
        excerptEl.remove();
      }
    }

    const nextSrc = a.imageUrl ? proxyImageUrl(a.imageUrl, a.url) : "";
    let thumbEl = card.querySelector(":scope > .article-thumb");
    if (nextSrc) {
      if (!thumbEl) {
        thumbEl = document.createElement("img");
        thumbEl.className = "article-thumb";
        thumbEl.alt = "";
        thumbEl.setAttribute("loading", "lazy");
        thumbEl.setAttribute("src", nextSrc);
        card.appendChild(thumbEl);
      } else if (thumbEl.getAttribute("src") !== nextSrc) {
        thumbEl.setAttribute("src", nextSrc);
      }
    } else if (thumbEl) {
      thumbEl.remove();
    }
  }

  function renderSkeletonCards({ count, variant = "default" }) {
    const isList = variant === "list";
    const lines = isList
      ? ["is-meta", "is-title", "is-excerpt"]
      : ["is-title", "is-excerpt", "is-meta"];
    const bodyLines = lines
      .map((cls) => `<div class="skeleton-line ${cls}"></div>`)
      .join("");
    let html = "";
    for (let i = 0; i < count; i += 1) {
      const thumb =
        isList && i % 2 === 0 ? '<div class="skeleton-thumb"></div>' : "";
      html += `<div class="skeleton-card" aria-hidden="true"><div class="skeleton-body">${bodyLines}</div>${thumb}</div>`;
    }
    return html;
  }

  function renderStateCard({
    title,
    description,
    buttonId,
    buttonLabel,
    titleTag = "h3",
  }) {
    const tag = titleTag === "p" ? "p" : "h3";
    return `<div class="state-card">
      <${tag} class="state-card-title">${escapeHtml(title)}</${tag}>
      <p class="state-card-desc">${escapeHtml(description)}</p>
      <div class="state-card-actions">
        <button type="button" id="${escapeHtml(buttonId)}" class="state-card-btn">${escapeHtml(buttonLabel)}</button>
      </div>
    </div>`;
  }

  function renderArticleList() {
    $("current-category-title").textContent = currentCategoryLabel();
    const unreadBtn = $("unread-filter-btn");
    unreadBtn.classList.toggle("is-active", state.unreadOnly);
    unreadBtn.setAttribute("aria-pressed", state.unreadOnly ? "true" : "false");
    $("mark-all-btn").disabled = Boolean(state.search.trim());
    $("mark-all-btn").style.opacity = state.search.trim() ? "0.35" : "";
    const dedupBtn = $("dedup-btn");
    // Hidden outright in Starred / Read Later (curation, not dedup fodder).
    const supported = dedupSupported();
    dedupBtn.classList.toggle("hidden", !supported);
    // A search filters the list, so a run would merge articles the user cannot
    // see — same rule the desktop list uses for "mark all read".
    const dedupOk = supported && !state.dedupRunId && !state.search.trim();
    dedupBtn.disabled = !dedupOk;
    dedupBtn.style.opacity = dedupOk ? "" : "0.35";

    const listEl = $("article-list");
    if (state.loadingList && state.articles.length === 0) {
      if (listEl.dataset.mode !== "skeleton") {
        listEl.dataset.mode = "skeleton";
        listEl.innerHTML = renderSkeletonCards({ count: 6, variant: "list" });
      }
      return;
    }
    if (state.authNeeded && state.articles.length === 0) {
      listEl.dataset.mode = "auth";
      listEl.innerHTML = renderStateCard({
        title: tr("pairNeededTitle"),
        description: tr("pairNeededDesc"),
        buttonId: "list-pair-btn",
        buttonLabel: tr("pairOpenBtn"),
        titleTag: "h3",
      });
      return;
    }
    if (state.listError && state.articles.length === 0) {
      listEl.dataset.mode = "error";
      listEl.innerHTML = renderStateCard({
        title: tr("listLoadErrorTitle"),
        description: state.listError,
        buttonId: "list-retry-btn",
        buttonLabel: tr("retry"),
        titleTag: "h3",
      });
      return;
    }
    if (state.articles.length === 0 && !state.loadingList) {
      listEl.dataset.mode = "empty";
      listEl.innerHTML = `<div class="empty-state">${escapeHtml(tr("empty"))}</div>`;
      return;
    }

    if (listEl.dataset.mode !== "list") {
      listEl.textContent = "";
      listEl.dataset.mode = "list";
    }

    const existingCards = new Map();
    let existingFooter = null;
    for (const child of listEl.children) {
      if (child.classList.contains("article-swipe-item")) {
        const id = child.getAttribute("data-id");
        if (id != null) existingCards.set(id, child);
      } else if (child.classList.contains("list-footer")) {
        existingFooter = child;
      }
    }

    const desired = [];
    for (const a of state.articles) {
      const key = String(a.id);
      let card = existingCards.get(key);
      if (card) {
        patchArticleCardEl(card, a);
      } else {
        card = createArticleCardEl(a);
      }
      desired.push(card);
    }

    if (
      openSwipeArticleId !== null &&
      !state.articles.some((a) => a.id === openSwipeArticleId)
    ) {
      openSwipeArticleId = null;
    }

    if (state.hasMore) {
      let footer = existingFooter;
      let moreBtn;
      if (!footer) {
        footer = document.createElement("div");
        footer.className = "list-footer";
        moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.id = "load-more-btn";
        moreBtn.className = "load-more-btn";
        moreBtn.textContent = tr("loadMore");
        footer.appendChild(moreBtn);
      } else {
        moreBtn = footer.querySelector("#load-more-btn");
        if (moreBtn) setTextIfChanged(moreBtn, tr("loadMore"));
      }
      if (moreBtn) {
        moreBtn.disabled = loadingMore;
        if (loadingMore) {
          moreBtn.setAttribute("aria-busy", "true");
        } else {
          moreBtn.removeAttribute("aria-busy");
        }
      }
      desired.push(footer);
    }

    reconcileChildren(listEl, desired);
  }

  function updateReaderScrollUi() {
    const scrollEl = $("reader-scroll");
    const fillEl = $("reader-progress-fill");
    const progressEl = $("reader-progress");
    const topBtn = $("reader-back-to-top");
    if (!scrollEl || !fillEl || !progressEl || !topBtn) return;
    const maxScroll = Math.max(
      0,
      scrollEl.scrollHeight - scrollEl.clientHeight,
    );
    const pct =
      maxScroll > 0
        ? Math.min(100, Math.max(0, (scrollEl.scrollTop / maxScroll) * 100))
        : 0;
    fillEl.style.width = `${pct.toFixed(1)}%`;
    progressEl.setAttribute("aria-valuenow", String(Math.round(pct)));
    const showTop =
      maxScroll > 0 && scrollEl.scrollTop >= scrollEl.clientHeight;
    topBtn.classList.toggle("hidden", !showTop);
  }

  const HIGHLIGHT_COLOR_KEYS = new Set([
    "yellow",
    "green",
    "blue",
    "pink",
    "purple",
  ]);

  const HIGHLIGHT_COLOR_LIST = ["yellow", "green", "blue", "pink", "purple"];

  function normalizeHighlightColor(color) {
    return HIGHLIGHT_COLOR_KEYS.has(color) ? color : "yellow";
  }

  function highlightColorLabel(color) {
    switch (color) {
      case "green":
        return tr("hlColorGreen");
      case "blue":
        return tr("hlColorBlue");
      case "pink":
        return tr("hlColorPink");
      case "purple":
        return tr("hlColorPurple");
      default:
        return tr("hlColorYellow");
    }
  }

  const HL_CONTEXT_LEN = 32;

  function collectOriginalTextSpans(root) {
    const spans = [];
    let text = "";
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (parent && parent.closest(".papr-bilingual-tr")) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let n = walker.nextNode();
    while (n) {
      const start = text.length;
      const len = n.data.length;
      spans.push({ node: n, start, end: start + len });
      text += n.data;
      n = walker.nextNode();
    }
    return { spans, text };
  }

  function resolveRangeEndpointOffset(root, spans, container, offset) {
    if (container.nodeType === Node.TEXT_NODE) {
      const span = spans.find((s) => s.node === container);
      if (!span) return null;
      return span.start + Math.max(0, Math.min(offset, container.data.length));
    }
    // Element container: find the text offset immediately before child[offset].
    const children = container.childNodes;
    const targetChild = offset < children.length ? children[offset] : null;
    for (const span of spans) {
      if (targetChild) {
        const pos = targetChild.compareDocumentPosition(span.node);
        if (
          span.node === targetChild ||
          (pos & Node.DOCUMENT_POSITION_CONTAINED_BY) !== 0 ||
          (pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
        ) {
          return span.start;
        }
      } else if (container === root) {
        return spans.length ? spans[spans.length - 1].end : 0;
      } else {
        const pos = container.compareDocumentPosition(span.node);
        if ((pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
          return span.start;
        }
      }
    }
    return spans.length ? spans[spans.length - 1].end : 0;
  }

  function extractSelectionAnchor(root, selection) {
    if (
      !root ||
      !selection ||
      selection.isCollapsed ||
      selection.rangeCount === 0
    ) {
      return null;
    }
    const range = selection.getRangeAt(0);
    if (!range || range.collapsed) return null;
    if (!root.contains(range.commonAncestorContainer)) return null;
    const startEl =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement;
    const endEl =
      range.endContainer.nodeType === Node.ELEMENT_NODE
        ? range.endContainer
        : range.endContainer.parentElement;
    if (
      (startEl && startEl.closest(".papr-bilingual-tr")) ||
      (endEl && endEl.closest(".papr-bilingual-tr"))
    ) {
      return null;
    }

    const { spans, text } = collectOriginalTextSpans(root);
    if (spans.length === 0 || !text) return null;

    const rawStart = resolveRangeEndpointOffset(
      root,
      spans,
      range.startContainer,
      range.startOffset,
    );
    const rawEnd = resolveRangeEndpointOffset(
      root,
      spans,
      range.endContainer,
      range.endOffset,
    );
    if (rawStart == null || rawEnd == null || rawEnd <= rawStart) return null;

    let start = rawStart;
    let end = rawEnd;
    while (start < end && /\s/.test(text[start])) start += 1;
    while (end > start && /\s/.test(text[end - 1])) end -= 1;
    if (end <= start) return null;

    const quote = text.slice(start, end);
    const prefix = text.slice(Math.max(0, start - HL_CONTEXT_LEN), start);
    const suffix = text.slice(end, Math.min(text.length, end + HL_CONTEXT_LEN));
    const rect =
      typeof range.getBoundingClientRect === "function"
        ? range.getBoundingClientRect()
        : { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };

    return {
      quote,
      prefix,
      suffix,
      textOffset: start,
      rect,
    };
  }

  function computeSelectionBarPosition(selRect, barSize, viewport) {
    const vpWidth = Math.max(240, viewport.width || 390);
    const vpHeight = Math.max(320, viewport.height || 844);
    const topBound = Math.max(8, (viewport.topBarHeight || 56) + 8);
    const bottomBound = Math.max(
      topBound + 48,
      vpHeight - (viewport.bottomBarHeight || 60) - 8,
    );
    const barWidth = Math.max(120, barSize.width || 300);
    const barHeight = Math.max(40, barSize.height || 48);
    const edgePad = 12;
    const verticalGap = 14;

    const centerX = (selRect.left || 0) + (selRect.width || 0) / 2;
    const maxLeft = Math.max(edgePad, vpWidth - barWidth - edgePad);
    const left = Math.round(
      Math.max(edgePad, Math.min(centerX - barWidth / 2, maxLeft)),
    );

    const aboveTop = (selRect.top || 0) - barHeight - verticalGap;
    const belowTop = (selRect.bottom || 0) + verticalGap;
    let placement = "above";
    let top = aboveTop;
    if (aboveTop < topBound) {
      placement = "below";
      top = belowTop;
    }
    const maxTop = Math.max(topBound, bottomBound - barHeight);
    top = Math.round(Math.max(topBound, Math.min(top, maxTop)));

    return { left, top, placement };
  }

  function allOccurrences(haystack, needle) {
    const hits = [];
    if (!needle) return hits;
    let from = 0;
    for (;;) {
      const i = haystack.indexOf(needle, from);
      if (i === -1) break;
      hits.push(i);
      from = i + 1;
    }
    return hits;
  }

  function commonSuffixLen(a, b) {
    let n = 0;
    while (
      n < a.length &&
      n < b.length &&
      a[a.length - 1 - n] === b[b.length - 1 - n]
    ) {
      n += 1;
    }
    return n;
  }

  function commonPrefixLen(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) {
      n += 1;
    }
    return n;
  }

  function highlightContextScore(text, pos, quoteLen, anchor) {
    const prefix = anchor.prefix || "";
    const suffix = anchor.suffix || "";
    const before = text.slice(Math.max(0, pos - prefix.length), pos);
    const after = text.slice(pos + quoteLen, pos + quoteLen + suffix.length);
    return commonSuffixLen(before, prefix) + commonPrefixLen(after, suffix);
  }

  // Mirror desktop `src/lib/anchor.ts`: exact textOffset first, then best
  // prefix/suffix context score (breaking ties by proximity to textOffset),
  // falling back to the first occurrence of the quote.
  function findHighlightAnchor(text, anchor) {
    const quote =
      anchor && typeof anchor.quote === "string" ? anchor.quote : "";
    if (quote.length === 0) return null;

    const off = typeof anchor.textOffset === "number" ? anchor.textOffset : -1;
    if (off >= 0 && off + quote.length <= text.length) {
      if (text.slice(off, off + quote.length) === quote) {
        return { start: off, end: off + quote.length };
      }
    }

    const hits = allOccurrences(text, quote);
    if (hits.length === 0) return null;
    if (hits.length === 1) {
      return { start: hits[0], end: hits[0] + quote.length };
    }

    let best = hits[0];
    let bestScore = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const pos of hits) {
      const score = highlightContextScore(text, pos, quote.length, anchor);
      const distance = off >= 0 ? Math.abs(pos - off) : pos;
      if (
        score > bestScore ||
        (score === bestScore && distance < bestDistance)
      ) {
        best = pos;
        bestScore = score;
        bestDistance = distance;
      }
    }
    return { start: best, end: best + quote.length };
  }

  function collectTextSpans(root) {
    const spans = [];
    let text = "";
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (parent && parent.closest("mark.papr-hl, .papr-bilingual-tr")) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let n = walker.nextNode();
    while (n) {
      const start = text.length;
      const len = n.data.length;
      spans.push({ node: n, start, end: start + len });
      text += n.data;
      n = walker.nextNode();
    }
    return { spans, text };
  }

  function clearInlineHighlights(root) {
    root.querySelectorAll("mark.papr-hl").forEach((mark) => {
      const parent = mark.parentNode;
      if (!parent) return;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
      parent.normalize();
    });
  }

  function findFirstCoveringSpan(spans, start) {
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (spans[mid].end <= start) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  function subtractOccupiedIntervals(start, end, occupied) {
    const result = [];
    let cursor = start;
    // Binary search for the first occupied interval with occ.end > start.
    let lo = 0;
    let hi = occupied.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (occupied[mid].end <= start) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    for (let i = lo; i < occupied.length; i += 1) {
      const occ = occupied[i];
      if (occ.start >= end) break;
      if (occ.start > cursor) {
        result.push({ start: cursor, end: Math.min(occ.start, end) });
      }
      if (occ.end > cursor) cursor = occ.end;
      if (cursor >= end) break;
    }
    if (cursor < end) {
      result.push({ start: cursor, end });
    }
    return result;
  }

  function insertOccupiedInterval(occupied, seg) {
    let lo = 0;
    let hi = occupied.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (occupied[mid].start < seg.start) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    occupied.splice(lo, 0, seg);
  }

  function wrapHighlightRange(spans, start, end, group) {
    const firstIdx = findFirstCoveringSpan(spans, start);
    if (firstIdx >= spans.length || spans[firstIdx].start >= end) {
      return [];
    }
    let lastIdx = firstIdx;
    while (lastIdx + 1 < spans.length && spans[lastIdx + 1].start < end) {
      lastIdx += 1;
    }

    const primary = group[0];
    const ids = group.map((h) => h.id);
    const color = normalizeHighlightColor(primary.color);
    const hasNote = group.some((h) => h.note && h.note.trim());
    const marks = [];

    // Iterate covered text nodes in reverse order so splitting a text node at
    // higher offsets never invalidates the prefix text node or lower offsets.
    for (let i = lastIdx; i >= firstIdx; i -= 1) {
      const span = spans[i];
      const nodeLen = span.node.data.length;
      const localStart = Math.max(0, start - span.start);
      const localEnd = Math.min(nodeLen, end - span.start);
      if (localEnd <= localStart) continue;

      const range = document.createRange();
      range.setStart(span.node, localStart);
      range.setEnd(span.node, localEnd);

      const mark = document.createElement("mark");
      mark.className = "papr-hl";
      mark.dataset.hlId = String(primary.id);
      if (ids.length > 1) mark.dataset.hlIds = ids.join(",");
      mark.dataset.hlColor = color;
      mark.setAttribute("role", "button");
      mark.setAttribute("tabindex", "0");
      if (hasNote) {
        mark.dataset.note = "1";
      }
      try {
        range.surroundContents(mark);
        mark.setAttribute(
          "aria-label",
          hasNote
            ? tr("highlightNoteOpen", { text: mark.textContent || "" })
            : tr("highlightEditOpen", { text: mark.textContent || "" }),
        );
        marks.push(mark);
      } catch {
        // Ignore partial non-text boundary errors rather than breaking rendering.
      }
    }
    marks.reverse();
    return marks;
  }

  function applyInlineHighlights(root, highlights) {
    if (!root) return;
    clearInlineHighlights(root);
    if (!Array.isArray(highlights) || highlights.length === 0) return;

    const { spans, text: initialText } = collectTextSpans(root);
    if (spans.length === 0 || !initialText) return;

    const groups = new Map();
    for (const hl of highlights) {
      const range = findHighlightAnchor(initialText, hl);
      if (!range || range.end <= range.start) continue;
      const key = `${range.start}:${range.end}`;
      const existing = groups.get(key);
      if (existing) {
        existing.members.push(hl);
        const off = hl.textOffset ?? 0;
        if (off < existing.minOffset) existing.minOffset = off;
      } else {
        groups.set(key, {
          start: range.start,
          end: range.end,
          minOffset: hl.textOffset ?? 0,
          members: [hl],
        });
      }
    }
    if (groups.size === 0) return;

    // Shorter highlights take priority on overlaps; ties break by textOffset then start.
    const orderedGroups = [...groups.values()].sort((a, b) => {
      const lenDiff = a.end - a.start - (b.end - b.start);
      if (lenDiff !== 0) return lenDiff;
      if (a.minOffset !== b.minOffset) return a.minOffset - b.minOffset;
      return a.start - b.start;
    });

    const occupied = [];
    const segments = [];
    for (const group of orderedGroups) {
      const uncovered = subtractOccupiedIntervals(
        group.start,
        group.end,
        occupied,
      );
      for (const seg of uncovered) {
        insertOccupiedInterval(occupied, seg);
        segments.push({
          start: seg.start,
          end: seg.end,
          members: group.members,
        });
      }
    }

    // Wrap disjoint segments from highest offset to lowest so earlier text node
    // references and starting offsets stay valid across DOM splits.
    segments.sort((a, b) => b.start - a.start);
    for (const seg of segments) {
      wrapHighlightRange(spans, seg.start, seg.end, seg.members);
    }
  }

  function findHighlightMark(root, highlightId) {
    if (!root || highlightId == null) return null;
    const targetId = String(highlightId);
    const marks = root.querySelectorAll("mark.papr-hl");
    for (const mark of marks) {
      if (mark.dataset.hlId === targetId) return mark;
      if (
        mark.dataset.hlIds &&
        mark.dataset.hlIds.split(",").includes(targetId)
      ) {
        return mark;
      }
    }
    return null;
  }

  let highlightPulseTimer = null;
  let highlightPulseEl = null;
  function clearHighlightPulse() {
    if (highlightPulseTimer) {
      clearTimeout(highlightPulseTimer);
      highlightPulseTimer = null;
    }
    if (highlightPulseEl) {
      highlightPulseEl.classList.remove("hl-mark-pulse");
      highlightPulseEl = null;
    }
  }

  function scrollAndPulseHighlightMark(mark) {
    if (!mark) return;
    clearHighlightPulse();
    if (typeof mark.scrollIntoView === "function") {
      mark.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    mark.classList.remove("hl-mark-pulse");
    // Force reflow so re-jumping to the same highlight restarts the pulse.
    void mark.offsetWidth;
    mark.classList.add("hl-mark-pulse");
    highlightPulseEl = mark;
    highlightPulseTimer = setTimeout(() => {
      mark.classList.remove("hl-mark-pulse");
      if (highlightPulseEl === mark) highlightPulseEl = null;
      highlightPulseTimer = null;
    }, 1400);
  }

  function updateHighlightFallbackAction() {
    const btn = $("reader-hl-fallback-original");
    if (!btn) return;
    btn.textContent = tr("highlightViewOriginal");
    const show =
      state.unmatchedHighlightId != null &&
      state.translationMode !== "original";
    btn.classList.toggle("hidden", !show);
  }

  function showHighlightFallback(highlight, highlightId) {
    const banner = $("reader-hl-fallback");
    if (!banner) return;
    state.unmatchedHighlightId = highlightId != null ? highlightId : null;
    const msgEl = $("reader-hl-fallback-msg");
    if (msgEl) msgEl.textContent = tr("highlightNotFound");
    const quoteEl = $("reader-hl-fallback-quote");
    if (quoteEl) {
      const quote =
        highlight && typeof highlight.quote === "string"
          ? highlight.quote.trim()
          : "";
      if (quote) {
        quoteEl.textContent = quote;
        quoteEl.setAttribute(
          "data-color",
          normalizeHighlightColor(highlight.color),
        );
        quoteEl.classList.remove("hidden");
      } else {
        quoteEl.textContent = "";
        quoteEl.classList.add("hidden");
      }
    }
    updateHighlightFallbackAction();
    banner.classList.remove("hidden");
  }

  function hideHighlightFallback() {
    state.unmatchedHighlightId = null;
    const banner = $("reader-hl-fallback");
    if (banner) banner.classList.add("hidden");
    updateHighlightFallbackAction();
  }

  let pendingSelectionAnchor = null;
  let selectionDebounceTimer = null;
  let hlCreateInFlight = false;
  let hlSheetState = {
    highlights: [],
    activeIndex: 0,
    draftColor: "yellow",
    draftNote: "",
    busy: false,
  };

  function hideSelectionBar() {
    if (selectionDebounceTimer) {
      clearTimeout(selectionDebounceTimer);
      selectionDebounceTimer = null;
    }
    pendingSelectionAnchor = null;
    const bar = $("hl-selection-bar");
    if (bar) {
      bar.classList.add("hidden");
      bar.removeAttribute("data-placement");
    }
  }

  function syncSelectionBarActiveColor() {
    const active = normalizeHighlightColor(state.lastHighlightColor);
    const bar = $("hl-selection-bar");
    if (!bar) return;
    const dots = Array.from(bar.querySelectorAll(".hl-color-dot"));
    let activeDot = null;
    dots.forEach((dot) => {
      const isMatch = dot.getAttribute("data-color") === active;
      dot.classList.toggle("active", isMatch);
      dot.setAttribute("aria-checked", isMatch ? "true" : "false");
      if (isMatch) activeDot = dot;
    });
    syncRovingTabindex(dots, activeDot);
  }

  function showSelectionBarForAnchor(anchor) {
    const bar = $("hl-selection-bar");
    if (!bar || !anchor) return;
    pendingSelectionAnchor = anchor;
    syncSelectionBarActiveColor();
    bar.classList.remove("hidden");

    const topBar = document.querySelector("#reader-view .reader-top-bar");
    const bottomBar = document.querySelector("#reader-view .reader-bottom-bar");
    const barRect = bar.getBoundingClientRect();
    const pos = computeSelectionBarPosition(
      anchor.rect,
      {
        width: barRect.width || 312,
        height: barRect.height || 48,
      },
      {
        width: window.innerWidth || document.documentElement.clientWidth || 390,
        height:
          window.innerHeight || document.documentElement.clientHeight || 844,
        topBarHeight: topBar ? topBar.getBoundingClientRect().bottom : 56,
        bottomBarHeight: bottomBar
          ? bottomBar.getBoundingClientRect().height
          : 60,
      },
    );
    bar.style.left = `${pos.left}px`;
    bar.style.top = `${pos.top}px`;
    bar.setAttribute("data-placement", pos.placement);
  }

  function checkReaderSelection() {
    selectionDebounceTimer = null;
    const readerView = $("reader-view");
    if (
      !readerView ||
      !readerView.classList.contains("active") ||
      !state.currentArticle ||
      state.translationMode === "translation"
    ) {
      hideSelectionBar();
      return;
    }
    const contentEl = $("reader-article").querySelector(".reader-content");
    if (!contentEl) {
      hideSelectionBar();
      return;
    }
    const sel =
      typeof window.getSelection === "function" ? window.getSelection() : null;
    const anchor = extractSelectionAnchor(contentEl, sel);
    if (!anchor) {
      hideSelectionBar();
      return;
    }
    showSelectionBarForAnchor(anchor);
  }

  function scheduleSelectionCheck(delayMs = 140) {
    if (selectionDebounceTimer) {
      clearTimeout(selectionDebounceTimer);
    }
    selectionDebounceTimer = setTimeout(checkReaderSelection, delayMs);
  }

  function reapplyActiveReaderHighlights() {
    const contentEl = $("reader-article").querySelector(".reader-content");
    if (contentEl && state.translationMode !== "translation") {
      applyInlineHighlights(contentEl, state.articleHighlights);
    }
  }

  function syncHighlightCreatedInState(created) {
    if (!created || created.id == null) return;
    if (state.currentArticle && created.articleId === state.currentArticle.id) {
      const next = state.articleHighlights.filter((h) => h.id !== created.id);
      next.push(created);
      next.sort(
        (a, b) =>
          (a.textOffset ?? 0) - (b.textOffset ?? 0) ||
          (a.id ?? 0) - (b.id ?? 0),
      );
      state.articleHighlights = next;
      reapplyActiveReaderHighlights();
    }
    const enriched = {
      ...created,
      articleTitle:
        created.articleTitle ||
        (state.currentArticle ? state.currentArticle.title : ""),
      feedTitle:
        created.feedTitle ||
        (state.currentArticle ? state.currentArticle.feedTitle : ""),
    };
    if (state.highlights.length > 0 || state.highlightsOpen) {
      state.highlights = [
        enriched,
        ...state.highlights.filter((h) => h.id !== created.id),
      ];
      renderHighlights();
    }
    if (typeof state.counts.highlights === "number") {
      state.counts.highlights += 1;
      renderDrawer();
    }
  }

  function syncHighlightUpdatedInState(updated) {
    if (!updated || updated.id == null) return;
    let changedArticle = false;
    state.articleHighlights = state.articleHighlights.map((h) => {
      if (h.id !== updated.id) return h;
      changedArticle = true;
      return { ...h, ...updated };
    });
    if (changedArticle) {
      reapplyActiveReaderHighlights();
    }
    let changedGlobal = false;
    state.highlights = state.highlights.map((h) => {
      if (h.id !== updated.id) return h;
      changedGlobal = true;
      return { ...h, ...updated };
    });
    if (changedGlobal) {
      renderHighlights();
    }
  }

  function syncHighlightDeletedInState(highlightId) {
    const prevArticleLen = state.articleHighlights.length;
    state.articleHighlights = state.articleHighlights.filter(
      (h) => h.id !== highlightId,
    );
    if (state.articleHighlights.length !== prevArticleLen) {
      reapplyActiveReaderHighlights();
    }
    const prevGlobalLen = state.highlights.length;
    state.highlights = state.highlights.filter((h) => h.id !== highlightId);
    if (state.highlights.length !== prevGlobalLen) {
      renderHighlights();
    }
    if (
      typeof state.counts.highlights === "number" &&
      state.counts.highlights > 0
    ) {
      state.counts.highlights -= 1;
      renderDrawer();
    }
  }

  async function createHighlightFromSelection(
    color,
    { openNote = false } = {},
  ) {
    if (hlCreateInFlight || !state.currentArticle) return;
    const contentEl = $("reader-article").querySelector(".reader-content");
    const liveSel =
      typeof window.getSelection === "function" ? window.getSelection() : null;
    const anchor =
      pendingSelectionAnchor ||
      (contentEl ? extractSelectionAnchor(contentEl, liveSel) : null);
    if (!anchor) {
      hideSelectionBar();
      return;
    }

    const pickedColor = normalizeHighlightColor(
      color || state.lastHighlightColor,
    );
    state.lastHighlightColor = pickedColor;
    hlCreateInFlight = true;
    const articleId = state.currentArticle.id;
    try {
      const created = await apiFetch(`/api/articles/${articleId}/highlights`, {
        method: "POST",
        body: JSON.stringify({
          quote: anchor.quote,
          prefix: anchor.prefix,
          suffix: anchor.suffix,
          textOffset: anchor.textOffset,
          color: pickedColor,
          note: "",
        }),
      });
      if (liveSel && typeof liveSel.removeAllRanges === "function") {
        liveSel.removeAllRanges();
      }
      hideSelectionBar();
      if (created && created.id != null) {
        syncHighlightCreatedInState(created);
        if (openNote) {
          openHighlightNoteSheet([created], { focusNote: true });
        } else {
          showToast(tr("highlightSaved"));
        }
      }
    } catch (err) {
      if (!err || !err.authCancelled) {
        showToast(formatApiError(err));
      }
    } finally {
      hlCreateInFlight = false;
    }
  }

  function renderHighlightNoteSheetBody() {
    const body = $("hl-note-sheet-body");
    if (!body || !hlSheetState.highlights.length) return;
    const current =
      hlSheetState.highlights[hlSheetState.activeIndex] ||
      hlSheetState.highlights[0];
    const color = normalizeHighlightColor(hlSheetState.draftColor);
    const quote = (current.quote || "").trim();
    const note = hlSheetState.draftNote || "";

    const hasMultiple = hlSheetState.highlights.length > 1;
    const tabsHtml = hasMultiple
      ? `<div class="hl-note-tabs" role="tablist" aria-label="${escapeHtml(tr("highlightSheetTitle"))}">${hlSheetState.highlights
          .map((hl, idx) => {
            const active = idx === hlSheetState.activeIndex;
            const label = (hl.quote || "").trim().slice(0, 14) || `#${idx + 1}`;
            return `<button type="button" id="hl-note-tab-${idx}" class="hl-note-tab${active ? " active" : ""}" role="tab" aria-selected="${active ? "true" : "false"}" aria-controls="hl-note-tabpanel" tabindex="${active ? "0" : "-1"}" data-hl-tab-index="${idx}">${escapeHtml(label)}</button>`;
          })
          .join("")}</div>`
      : "";

    const dotsHtml = HIGHLIGHT_COLOR_LIST.map((c) => {
      const checked = c === color;
      return `<button type="button" class="hl-color-dot${checked ? " active" : ""}" data-color="${c}" data-sheet-color="${c}" role="radio" aria-checked="${checked ? "true" : "false"}" tabindex="${checked ? "0" : "-1"}" aria-label="${escapeHtml(highlightColorLabel(c))}"></button>`;
    }).join("");

    const panelAttrs = hasMultiple
      ? ` id="hl-note-tabpanel" role="tabpanel" aria-labelledby="hl-note-tab-${hlSheetState.activeIndex}"`
      : "";

    body.innerHTML = `${tabsHtml}
      <div class="hl-note-item"${panelAttrs} data-hl-id="${escapeHtml(current.id)}">
        ${quote ? `<div class="hl-note-excerpt"><blockquote class="hl-note-quote" data-color="${escapeHtml(color)}">${escapeHtml(quote)}</blockquote></div>` : ""}
        <div class="hl-note-colors" role="radiogroup" aria-label="${escapeHtml(tr("highlightColorLabel"))}">${dotsHtml}</div>
        <textarea id="hl-note-textarea" class="hl-note-textarea" rows="3" aria-label="${escapeHtml(tr("highlightNoteInputLabel"))}" placeholder="${escapeHtml(tr("highlightNotePlaceholder"))}">${escapeHtml(note)}</textarea>
        <div class="hl-note-actions">
          <button type="button" id="hl-note-delete-btn" class="hl-note-delete-btn"${hlSheetState.busy ? " disabled" : ""}>${escapeHtml(tr("highlightDelete"))}</button>
          <button type="button" id="hl-note-save-btn" class="hl-note-save-btn"${hlSheetState.busy ? " disabled" : ""}>${escapeHtml(tr("highlightSave"))}</button>
        </div>
      </div>`;

    const tabsEl = body.querySelector(".hl-note-tabs");
    if (tabsEl) {
      bindRovingTablist(tabsEl, ".hl-note-tab", (nextTab) => {
        const idx = Number(nextTab.getAttribute("data-hl-tab-index"));
        if (
          !Number.isNaN(idx) &&
          idx >= 0 &&
          idx < hlSheetState.highlights.length &&
          idx !== hlSheetState.activeIndex
        ) {
          hlSheetState.activeIndex = idx;
          const nextHl = hlSheetState.highlights[idx];
          hlSheetState.draftColor = normalizeHighlightColor(nextHl.color);
          hlSheetState.draftNote =
            typeof nextHl.note === "string" ? nextHl.note : "";
          renderHighlightNoteSheetBody();
          const activeTab = body.querySelector(`[data-hl-tab-index="${idx}"]`);
          if (activeTab instanceof HTMLElement) activeTab.focus();
        }
      });
    }
    const colorsEl = body.querySelector(".hl-note-colors");
    if (colorsEl) {
      bindRovingRadioGroup(colorsEl, "[data-sheet-color]", (nextDot) => {
        const nextColor = normalizeHighlightColor(
          nextDot.getAttribute("data-sheet-color"),
        );
        hlSheetState.draftColor = nextColor;
        const dots = Array.from(
          colorsEl.querySelectorAll("[data-sheet-color]"),
        );
        dots.forEach((btn) => {
          const isMatch = btn.getAttribute("data-sheet-color") === nextColor;
          btn.classList.toggle("active", isMatch);
          btn.setAttribute("aria-checked", isMatch ? "true" : "false");
        });
        syncRovingTabindex(dots, nextDot);
        const quoteEl = body.querySelector(".hl-note-quote");
        if (quoteEl) quoteEl.setAttribute("data-color", nextColor);
      });
    }
  }

  async function saveActiveHighlightNote() {
    if (hlSheetState.busy || !hlSheetState.highlights.length) return;
    const current =
      hlSheetState.highlights[hlSheetState.activeIndex] ||
      hlSheetState.highlights[0];
    const textarea = $("hl-note-textarea");
    const nextNote = textarea ? textarea.value : hlSheetState.draftNote;
    const nextColor = normalizeHighlightColor(hlSheetState.draftColor);
    hlSheetState.draftNote = nextNote;
    hlSheetState.busy = true;
    const saveBtn = $("hl-note-save-btn");
    const delBtn = $("hl-note-delete-btn");
    if (saveBtn) saveBtn.disabled = true;
    if (delBtn) delBtn.disabled = true;

    try {
      const updated = await apiFetch(`/api/highlights/${current.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          color: nextColor,
          note: nextNote,
        }),
      });
      if (updated && updated.id != null) {
        syncHighlightUpdatedInState(updated);
      }
      state.lastHighlightColor = nextColor;
      closeAllSheets();
      showToast(tr("highlightUpdated"));
    } catch (err) {
      if (!err || !err.authCancelled) {
        showToast(formatApiError(err));
      }
    } finally {
      hlSheetState.busy = false;
      if (saveBtn) saveBtn.disabled = false;
      if (delBtn) delBtn.disabled = false;
    }
  }

  async function confirmAndDeleteHighlight(
    hl,
    { closeSheetOnSuccess = false } = {},
  ) {
    if (!hl || hl.id == null) return false;
    const ok = await openConfirmSheet({
      title: tr("highlightDeleteTitle"),
      message: tr("highlightDeleteConfirm"),
      confirmLabel: tr("highlightDelete"),
    });
    if (!ok) return false;

    try {
      await apiFetch(`/api/highlights/${hl.id}`, {
        method: "DELETE",
      });
      syncHighlightDeletedInState(hl.id);
      if (closeSheetOnSuccess) {
        closeAllSheets();
      }
      showToast(tr("highlightDeleted"));
      return true;
    } catch (err) {
      if (!err || !err.authCancelled) {
        showToast(formatApiError(err));
      }
      return false;
    }
  }

  function openHighlightNoteSheet(highlights, { focusNote = false } = {}) {
    const sheet = $("highlight-note-sheet");
    const body = $("hl-note-sheet-body");
    if (!sheet || !body || !Array.isArray(highlights) || !highlights.length) {
      return;
    }
    hideSelectionBar();
    hideSheetGroupOverlays(sheet);
    const moreBtn = $("btn-more");
    if (moreBtn) moreBtn.setAttribute("aria-expanded", "false");
    const typoBtn = $("reader-typo-btn");
    if (typoBtn) typoBtn.setAttribute("aria-expanded", "false");
    const titleEl = $("hl-note-sheet-title");
    if (titleEl) titleEl.textContent = tr("highlightEditTitle");

    const first = highlights[0];
    hlSheetState = {
      highlights: highlights.slice(),
      activeIndex: 0,
      draftColor: normalizeHighlightColor(first.color),
      draftNote: typeof first.note === "string" ? first.note : "",
      busy: false,
    };
    renderHighlightNoteSheetBody();

    $("sheet-backdrop").classList.remove("hidden");
    sheet.classList.remove("hidden");
    const textarea = $("hl-note-textarea");
    openOverlay(sheet, focusNote && textarea ? { initialFocus: textarea } : {});
  }

  let readerBodyCache = {
    articleId: null,
    bodyHtml: "",
    audioEnc: false,
    hasStudyTabs: false,
    translationLang: "",
    panels: Object.create(null),
  };

  function resetReaderBodyCache() {
    readerBodyCache = {
      articleId: null,
      bodyHtml: "",
      audioEnc: false,
      hasStudyTabs: false,
      translationLang: "",
      panels: Object.create(null),
    };
  }

  function getOrBuildReaderBodyPanel(a, tabKey) {
    if (readerBodyCache.panels[tabKey]) {
      return readerBodyCache.panels[tabKey];
    }
    const panel = document.createElement("div");
    const hasGuide = Boolean(a.podcastGuide && a.podcastGuide.trim());
    const hasDeepRead = Boolean(a.podcastDeepRead && a.podcastDeepRead.trim());
    const hasStudyTabs = Boolean(readerBodyCache.hasStudyTabs);
    if (tabKey === "episode-guide" && hasGuide) {
      panel.className = "podcast-study-body";
      panel.setAttribute("data-study-panel", "episode-guide");
      panel.innerHTML = linkifyTimestampsInHtml(renderMarkdown(a.podcastGuide));
    } else if (tabKey === "deep-read" && hasDeepRead) {
      panel.className = "podcast-study-body";
      panel.setAttribute("data-study-panel", "deep-read");
      panel.innerHTML = linkifyTimestampsInHtml(
        renderMarkdown(a.podcastDeepRead),
      );
    } else {
      panel.className = "reader-content";
      if (readerBodyCache.translationLang) {
        panel.setAttribute("lang", readerBodyCache.translationLang);
      }
      const finalBodyHtml = readerBodyCache.audioEnc
        ? linkifyTimestampsInHtml(readerBodyCache.bodyHtml)
        : readerBodyCache.bodyHtml;
      panel.innerHTML = finalBodyHtml;
      if (state.articleHighlights.length > 0) {
        applyInlineHighlights(panel, state.articleHighlights);
      }
    }
    if (hasStudyTabs) {
      panel.id = `podcast-study-panel-${tabKey}`;
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", `podcast-study-tab-${tabKey}`);
    }
    readerBodyCache.panels[tabKey] = panel;
    return panel;
  }

  function syncHighlightFallbackForPanel(panelEl) {
    const contentEl =
      panelEl &&
      panelEl.classList &&
      panelEl.classList.contains("reader-content")
        ? panelEl
        : null;
    if (
      state.unmatchedHighlightId != null &&
      contentEl &&
      findHighlightMark(contentEl, state.unmatchedHighlightId)
    ) {
      hideHighlightFallback();
    } else if (state.unmatchedHighlightId != null) {
      updateHighlightFallbackAction();
    }
  }

  function renderPodcastStudyPanel(nextTab) {
    const a = state.currentArticle;
    if (!a) return;
    const articleEl = $("reader-article");
    const slot = articleEl && articleEl.querySelector(".reader-body-slot");
    if (!slot || readerBodyCache.articleId !== a.id) {
      state.podcastTab = nextTab;
      renderReader();
      return;
    }
    const hasGuide = Boolean(a.podcastGuide && a.podcastGuide.trim());
    const hasDeepRead = Boolean(a.podcastDeepRead && a.podcastDeepRead.trim());
    let resolvedTab = nextTab || "show-notes";
    if (resolvedTab === "episode-guide" && !hasGuide)
      resolvedTab = "show-notes";
    if (resolvedTab === "deep-read" && !hasDeepRead) resolvedTab = "show-notes";
    state.podcastTab = resolvedTab;

    const tabButtons = Array.from(
      articleEl.querySelectorAll(".podcast-study-tab[data-podcast-tab]"),
    );
    let activeTabBtn = null;
    for (const btn of tabButtons) {
      const tabKey = btn.getAttribute("data-podcast-tab");
      const isActive = tabKey === resolvedTab;
      btn.classList.toggle("is-active", isActive);
      btn.setAttribute("aria-selected", isActive ? "true" : "false");
      if (isActive && tabKey) {
        btn.setAttribute("aria-controls", `podcast-study-panel-${tabKey}`);
      } else {
        btn.removeAttribute("aria-controls");
      }
      if (isActive) activeTabBtn = btn;
    }
    syncRovingTabindex(tabButtons, activeTabBtn);

    const panelEl = getOrBuildReaderBodyPanel(a, resolvedTab);
    slot.replaceChildren(panelEl);
    if (
      podcastState.track &&
      podcastState.track.articleId === a.id &&
      podcastState.currentTime > 0
    ) {
      highlightActiveTimestampPills(podcastState.currentTime);
    }
    syncHighlightFallbackForPanel(panelEl);
    updateReaderScrollUi();
  }

  function switchPodcastStudyTab(nextTab) {
    renderPodcastStudyPanel(nextTab);
  }

  function renderReader() {
    const a = state.currentArticle;
    if (!a) return;
    syncFulltextButtonState();

    $("reader-feed-name").textContent = a.feedTitle || "";

    const blocksMap = buildTranslatedBlocksMap(a.translatedBlocks);
    const hasBlocks = Object.keys(blocksMap).length > 0;
    const hasTranslation = Boolean(a.translatedHtml);
    let mode = state.translationMode;
    if (!hasTranslation) {
      mode = "original";
    } else if (mode === "bilingual" && !hasBlocks) {
      mode = "translation";
    }
    state.translationMode = mode;

    const translatedBcp47 = normalizeBcp47Lang(
      a.translatedLang || state.translateTargetLang,
    );
    const sourceHtml =
      a.extractedHtml ||
      a.contentHtml ||
      `<p>${escapeHtml(a.summary || "")}</p>`;
    let rawBody = sourceHtml;
    if (mode === "bilingual") {
      rawBody = interleaveBilingualHtml(sourceHtml, blocksMap, translatedBcp47);
    } else if (mode === "translation" && a.translatedHtml) {
      rawBody = a.translatedHtml;
    }
    const bodyHtml = rewriteHtmlImages(rawBody, a.url);

    const origTitle = (a.title || "").trim() || tr("untitled");
    const trTitle = (a.translatedTitle || "").trim();
    const showStackedTitle =
      mode === "bilingual" && Boolean(trTitle) && trTitle !== origTitle;
    const primaryTitle =
      mode === "translation" && trTitle ? trTitle : origTitle;
    const translatedLangAttr = translatedBcp47
      ? ` lang="${escapeHtml(translatedBcp47)}"`
      : "";
    const titleHtml = showStackedTitle
      ? `<h1 class="reader-title has-bilingual-sub">${escapeHtml(origTitle)}</h1>
         <p class="reader-title-tr"${translatedLangAttr}>${escapeHtml(trTitle)}</p>`
      : `<h1 class="reader-title"${mode === "translation" && trTitle ? translatedLangAttr : ""}>${escapeHtml(primaryTitle)}</h1>`;

    let mergedBannerHtml = "";
    if (
      a.articleKind === "ai_merged" &&
      Array.isArray(a.mergedSources) &&
      a.mergedSources.length > 0
    ) {
      const sourceItemsHtml = a.mergedSources
        .map((src, idx) => {
          const srcTitle = (src.title || "").trim() || tr("untitled");
          const srcFeed = (src.feedTitle || "").trim();
          const feedSpan = srcFeed
            ? `<span class="reader-merged-source-feed">${escapeHtml(srcFeed)}</span>`
            : "";
          const titleSpan = `<span class="reader-merged-source-title">${escapeHtml(srcTitle)}</span>`;
          const textWrap = `<span class="reader-merged-source-text">${feedSpan}${titleSpan}</span>`;
          if (src.articleId != null) {
            const pos = src.position != null ? src.position : idx + 1;
            return `<li><a class="reader-merged-source-link" href="papr://article/${escapeHtml(String(src.articleId))}" data-ai-position="${escapeHtml(String(pos))}">${textWrap}<svg class="reader-merged-source-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6" /></svg></a></li>`;
          }
          const extUrl = typeof src.url === "string" ? src.url.trim() : "";
          if (extUrl && /^https?:\/\//i.test(extUrl)) {
            return `<li><a class="reader-merged-source-link is-external" href="${escapeHtml(extUrl)}" target="_blank" rel="noopener noreferrer">${textWrap}<svg class="reader-merged-source-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /><polyline points="15 3 21 3 21 9" /><line x1="10" y1="14" x2="21" y2="3" /></svg></a></li>`;
          }
          return `<li><button type="button" class="reader-merged-source-link is-unavailable" data-unavailable-source="true">${textWrap}</button></li>`;
        })
        .join("");
      mergedBannerHtml = `<section class="reader-merged-banner">
        <div class="reader-merged-head">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polygon points="12 2 2 7 12 12 22 7 12 2" />
            <polyline points="2 17 12 22 22 17" />
            <polyline points="2 12 12 17 22 12" />
          </svg>
          <span>${escapeHtml(tr("mergedBanner", { count: a.mergedSources.length }))}</span>
        </div>
        <ul class="reader-merged-sources">${sourceItemsHtml}</ul>
      </section>`;
    }

    let summaryHtml = "";
    if (a.aiSummary && a.aiSummary.trim()) {
      summaryHtml = `<section class="ai-summary-card">
        <div class="ai-summary-head">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M12 2l1.8 5.4L19.2 9.2l-5.4 1.8L12 16.4l-1.8-5.4L4.8 9.2l5.4-1.8z" />
            <path d="M19 14l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9z" />
          </svg>
          <span>${escapeHtml(tr("aiSummary"))}</span>
        </div>
        <div class="ai-summary-body">${renderMarkdown(a.aiSummary)}</div>
      </section>`;
    }

    const bylineParts = [];
    if (a.author) bylineParts.push(escapeHtml(a.author));
    if (a.publishedAt) bylineParts.push(escapeHtml(relTime(a.publishedAt)));
    const bylineDur = formatDurationBadge(a.durationSecs);
    if (bylineDur) bylineParts.push(escapeHtml(bylineDur));
    if (mode === "bilingual") {
      bylineParts.push(
        `<span class="reader-badge">${escapeHtml(tr("bilingualBadge"))}</span>`,
      );
    } else if (mode === "translation" && hasTranslation) {
      bylineParts.push(
        `<span class="reader-badge">${escapeHtml(tr("translatedBadge"))}</span>`,
      );
    }

    const audioEnc = findAudioEnclosure(a);
    let podcastPlayerHtml = "";
    if (audioEnc) {
      podcastPlayerHtml = `<section id="podcast-inline-player" class="podcast-player-card" data-article-id="${a.id}" aria-label="${escapeHtml(tr("podcast"))}">
        <div class="podcast-scrubber-wrap">
          <input type="range" class="podcast-scrubber" min="0" max="100" value="0" step="1" aria-label="${escapeHtml(tr("podcastScrub"))}" />
          <div class="podcast-time-row">
            <span class="podcast-time-elapsed">0:00</span>
            <span class="podcast-sync-status hidden" role="status" aria-live="polite"></span>
            <span class="podcast-time-remaining">--:--</span>
          </div>
        </div>
        <div class="podcast-controls-row">
          <button type="button" class="podcast-speed-btn" aria-label="${escapeHtml(formatPodcastSpeedAriaLabel(podcastState.rate))}">${escapeHtml(formatRateLabel(podcastState.rate))}</button>
          <div class="podcast-transport">
            <button type="button" class="podcast-seek-btn" data-seek-delta="-15" aria-label="${escapeHtml(tr("podcastSeekBack"))}">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
                <path d="M3 3v5h5" />
              </svg>
              <span class="podcast-seek-label">-15s</span>
            </button>
            <button type="button" class="podcast-play-btn" aria-label="${escapeHtml(tr("podcastPlay"))}" aria-pressed="false">${PLAY_SVG}</button>
            <button type="button" class="podcast-seek-btn" data-seek-delta="30" aria-label="${escapeHtml(tr("podcastSeekForward"))}">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M21 12a9 9 0 1 1-3-6.7L21 8" />
                <path d="M21 3v5h-5" />
              </svg>
              <span class="podcast-seek-label">+30s</span>
            </button>
          </div>
          <span class="podcast-indicator-icon" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 18v-6a9 9 0 0 1 18 0v6" />
              <path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z" />
            </svg>
          </span>
        </div>
        <div class="podcast-error-bar hidden" role="alert">
          <span class="podcast-error-text"></span>
          <button type="button" class="podcast-retry-btn">${escapeHtml(tr("retry"))}</button>
        </div>
      </section>`;
    }

    const hasGuide = Boolean(a.podcastGuide && a.podcastGuide.trim());
    const hasDeepRead = Boolean(a.podcastDeepRead && a.podcastDeepRead.trim());
    const hasStudyTabs = hasGuide || hasDeepRead;
    let activeTab = state.podcastTab || "show-notes";
    if (activeTab === "episode-guide" && !hasGuide) activeTab = "show-notes";
    if (activeTab === "deep-read" && !hasDeepRead) activeTab = "show-notes";
    state.podcastTab = activeTab;

    let studyTabsHtml = "";
    if (hasStudyTabs) {
      const tabs = [{ key: "show-notes", label: tr("podcastShowNotes") }];
      if (hasGuide) {
        tabs.push({ key: "episode-guide", label: tr("podcastEpisodeGuide") });
      }
      if (hasDeepRead) {
        tabs.push({ key: "deep-read", label: tr("podcastDeepRead") });
      }
      studyTabsHtml = `<nav class="podcast-study-tabs" role="tablist" aria-label="${escapeHtml(tr("podcast"))}">${tabs
        .map((t) => {
          const isActive = t.key === activeTab;
          return `<button type="button" id="podcast-study-tab-${t.key}" role="tab" class="podcast-study-tab${isActive ? " is-active" : ""}" data-podcast-tab="${t.key}" aria-selected="${isActive ? "true" : "false"}"${isActive ? ` aria-controls="podcast-study-panel-${t.key}"` : ""} tabindex="${isActive ? "0" : "-1"}">${escapeHtml(t.label)}</button>`;
        })
        .join("")}</nav>`;
    }

    readerBodyCache = {
      articleId: a.id,
      bodyHtml,
      audioEnc: Boolean(audioEnc),
      hasStudyTabs,
      translationLang: mode === "translation" ? translatedBcp47 : "",
      panels: Object.create(null),
    };

    $("reader-article").innerHTML = `
      ${titleHtml}
      <div class="reader-byline">${bylineParts.join(" · ")}</div>
      ${podcastPlayerHtml}
      ${mergedBannerHtml}
      ${summaryHtml}
      ${studyTabsHtml}
      <div class="reader-body-slot"></div>
    `;

    const slot = $("reader-article").querySelector(".reader-body-slot");
    const activePanel = getOrBuildReaderBodyPanel(a, activeTab);
    if (slot) {
      slot.replaceChildren(activePanel);
    }

    updateInlinePodcastPlayerUi();
    updateMiniPlayerUi();
    syncHighlightFallbackForPanel(activePanel);

    updateReaderBarLabels();
    updateReaderNav();
    updateReaderReturnPill();
    updateReaderScrollUi();
  }

  function updateReaderBarLabels() {
    const a = state.currentArticle;
    if (!a) return;
    const readBtn = $("reader-read-btn");
    if (readBtn) {
      const isUnreadActive = !a.isRead;
      readBtn.classList.toggle("is-active", isUnreadActive);
      readBtn.setAttribute("aria-pressed", isUnreadActive ? "true" : "false");
      readBtn.innerHTML = a.isRead
        ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="8" /></svg>`
        : `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="12" r="6" /></svg>`;
    }
    const mode = state.translationMode;
    const trBtn = $("btn-translate");
    const trActive = mode !== "original";
    trBtn.classList.toggle("is-active", trActive);
    trBtn.setAttribute("aria-pressed", trActive ? "true" : "false");
    trBtn.querySelector("span").textContent = state.translating
      ? tr("translating")
      : mode === "bilingual"
        ? tr("bilingual")
        : mode === "translation"
          ? tr("translation")
          : tr("translate");
    trBtn.disabled = state.translating;

    const sumBtn = $("btn-summarize");
    const hasSummary = Boolean(a.aiSummary && a.aiSummary.trim());
    sumBtn.classList.toggle("is-active", hasSummary);
    sumBtn.setAttribute("aria-pressed", hasSummary ? "true" : "false");
    sumBtn.querySelector("span").textContent = state.summarizing
      ? tr("summarizing")
      : tr("summarize");
    sumBtn.disabled = state.summarizing;

    const starBtn = $("btn-star");
    starBtn.classList.toggle("is-starred", Boolean(a.isStarred));
    starBtn.setAttribute("aria-pressed", a.isStarred ? "true" : "false");
    starBtn.querySelector("span").textContent = a.isStarred
      ? tr("starredBtn")
      : tr("star");
  }

  function getOfflineCache() {
    return typeof window !== "undefined" && window.PaprOfflineCache
      ? window.PaprOfflineCache
      : null;
  }

  let readLaterPrefetchRunning = false;

  async function refreshCachedArticleIds() {
    const cache = getOfflineCache();
    if (!cache || typeof cache.listCachedArticleIds !== "function") return;
    try {
      const ids = await cache.listCachedArticleIds();
      state.cachedArticleIds = new Set(ids);
      renderConnectionBanners();
      if (state.articles.length > 0) {
        renderArticleList();
      }
    } catch {
      // Ignore IndexedDB read errors in restricted environments.
    }
  }

  function scheduleReadLaterPrefetch(rows) {
    const cache = getOfflineCache();
    if (!cache || !cache.isAvailable() || readLaterPrefetchRunning) return;
    if (state.connection === "offline" || navigator.onLine === false) return;
    const candidates = (rows || [])
      .slice(0, 10)
      .filter((a) => a && a.id != null && !state.cachedArticleIds.has(a.id));
    if (candidates.length === 0) return;

    const run = async () => {
      if (readLaterPrefetchRunning) return;
      readLaterPrefetchRunning = true;
      try {
        for (const item of candidates) {
          if (state.connection === "offline" || navigator.onLine === false) {
            break;
          }
          if (state.cachedArticleIds.has(item.id)) continue;
          try {
            const [detail, highlights] = await Promise.all([
              apiFetch(`/api/articles/${item.id}`, { silentAuth: true }),
              apiFetch(`/api/articles/${item.id}/highlights`, {
                silentAuth: true,
              }).catch(() => []),
            ]);
            if (detail && detail.id != null) {
              await cache.putArticle(
                detail.id,
                detail,
                Array.isArray(highlights) ? highlights : [],
              );
              state.cachedArticleIds.add(Number(detail.id));
            }
          } catch {
            // Stop prefetch loop on network errors to avoid hammering offline host.
            break;
          }
        }
        renderConnectionBanners();
        if (state.articles.length > 0) renderArticleList();
      } finally {
        readLaterPrefetchRunning = false;
      }
    };

    if (typeof window.requestIdleCallback === "function") {
      window.requestIdleCallback(() => void run(), { timeout: 2500 });
    } else {
      setTimeout(() => void run(), 600);
    }
  }

  async function loadBootstrap(silent = false) {
    try {
      const res = await apiFetch("/api/bootstrap", {
        silentAuth: silent,
        ifNoneMatch: bootstrapEtag,
        returnMeta: true,
      });
      if (res.notModified) {
        if (res.etag) bootstrapEtag = res.etag;
        return { ok: true, notModified: true };
      }
      bootstrapEtag = res.etag || null;
      // A fresh bootstrap response means the database changed since the list
      // was last loaded. A matching query key alone no longer proves the
      // loaded rows are current (e.g. a local read mutation refreshes
      // bootstrap directly, then the next poll is a 304): force a list reload.
      bootstrapInvalidated = true;
      const data = res.data || {};
      state.folders = data.folders || [];
      state.feeds = data.feeds || [];
      state.savedViews = data.savedViews || [];
      state.tags = data.tags || [];
      state.topics = data.topics || [];
      state.counts = {
        unread: 0,
        starred: 0,
        readLater: 0,
        aiDedup: 0,
        highlights: 0,
        ...(data.counts || {}),
      };
      state.integrations = data.integrations || null;
      state.dedupEnabled = Boolean(data.dedupEnabled);
      state.translateEngine = data.translateEngine || "llm";
      state.translateTargetLang = data.translateTargetLang || "zh";
      if (data.language && I18N[data.language]) {
        state.lang = data.language;
        saveLang(data.language);
      }
      if (data.readerTypography && typeof data.readerTypography === "object") {
        setBootstrapTypography(data.readerTypography);
      }
      const cache = getOfflineCache();
      if (cache) {
        void cache.putMeta("bootstrap", {
          folders: state.folders,
          feeds: state.feeds,
          savedViews: state.savedViews,
          tags: state.tags,
          topics: state.topics,
          counts: state.counts,
          language: state.lang,
        });
      }
      updateStaticLabels();
      renderDrawer();
      $("current-category-title").textContent = currentCategoryLabel();
      return { ok: true, notModified: false };
    } catch (e) {
      if (e.isNetwork || state.connection === "offline") {
        const cache = getOfflineCache();
        if (cache) {
          const cachedMeta = await cache.getMeta("bootstrap");
          if (cachedMeta && typeof cachedMeta === "object") {
            if (Array.isArray(cachedMeta.folders))
              state.folders = cachedMeta.folders;
            if (Array.isArray(cachedMeta.feeds)) state.feeds = cachedMeta.feeds;
            if (Array.isArray(cachedMeta.savedViews))
              state.savedViews = cachedMeta.savedViews;
            if (Array.isArray(cachedMeta.tags)) state.tags = cachedMeta.tags;
            if (Array.isArray(cachedMeta.topics))
              state.topics = cachedMeta.topics;
            if (cachedMeta.counts) {
              state.counts = { ...state.counts, ...cachedMeta.counts };
            }
            updateStaticLabels();
            renderDrawer();
            $("current-category-title").textContent = currentCategoryLabel();
          }
        }
      }
      if (!silent && !e.authCancelled && !e.isNetwork)
        showToast(formatApiError(e));
      return { ok: false, notModified: false };
    }
  }

  let listSeq = 0;
  let loadingMore = false;
  const PAGE_LIMIT = 100; // server-side cap for /api/articles

  // Rows the current filter still returns from the server. Opening an article
  // marks it read, which shrinks the server's unread set — so the offset for
  // "Load more" must count matching rows, not the raw loaded length, or the
  // next page skips unread articles.
  function matchesCurrentQuery(a) {
    return !((state.query.kind === "unread" || state.unreadOnly) && a.isRead);
  }

  function articleParams(limit, offset) {
    const params = new URLSearchParams({
      kind: state.query.kind,
      unreadOnly: String(state.unreadOnly),
      limit: String(limit),
      offset: String(offset),
    });
    if (state.query.value != null)
      params.set("value", String(state.query.value));
    if (state.search.trim()) params.set("search", state.search.trim());
    return params;
  }

  // Fetch `count` rows from `offset` in server-sized pages: one request is
  // clamped to 100, so refreshing a longer loaded list must be batched instead
  // of replacing it with a truncated first page.
  async function fetchArticles(count, offset, silentAuth = false) {
    const rows = [];
    while (rows.length < count) {
      const limit = Math.min(PAGE_LIMIT, count - rows.length);
      const page = await apiFetch(
        `/api/articles?${articleParams(limit, offset + rows.length)}`,
        { silentAuth },
      );
      rows.push(...page);
      if (page.length < limit) break;
    }
    return rows;
  }

  async function loadArticles(
    reset = true,
    preserveScroll = false,
    silent = false,
  ) {
    if (!reset && loadingMore) return false;
    const seq = reset ? ++listSeq : listSeq;
    const queryKey = currentQueryKey();
    const isQuerySwitch = reset && queryKey !== lastLoadedQueryKey;
    if (reset) {
      loadingMore = false;
      state.loadingList = true;
      state.listError = null;
      if (isQuerySwitch) {
        state.articles = [];
        state.hasMore = false;
        lastLoadedQueryKey = null;
      }
      if (state.articles.length === 0) {
        renderArticleList();
      }
    } else {
      loadingMore = true;
      renderArticleList();
    }
    const offset = reset
      ? 0
      : state.articles.filter(matchesCurrentQuery).length;
    const count =
      reset && preserveScroll ? Math.max(40, state.articles.length) : 40;

    if (state.query.kind === "offlineCache") {
      const cache = getOfflineCache();
      state.loadingList = true;
      state.listError = null;
      const cachedRows = cache ? await cache.listCachedArticles() : [];
      if (seq !== listSeq) return false;
      const needle = state.search.trim().toLowerCase();
      state.articles = needle
        ? cachedRows.filter(
            (a) =>
              (a.title || "").toLowerCase().includes(needle) ||
              (a.feedTitle || "").toLowerCase().includes(needle) ||
              (a.summary || "").toLowerCase().includes(needle),
          )
        : cachedRows;
      state.hasMore = false;
      state.loadingList = false;
      state.offlineFallbackActive = true;
      lastLoadedQueryKey = queryKey;
      renderConnectionBanners();
      renderArticleList();
      updateReaderNav();
      return true;
    }

    try {
      const rows = await fetchArticles(count, offset, silent);
      if (seq !== listSeq) return false;
      state.listError = null;
      state.offlineFallbackActive = false;
      if (reset) {
        const prevScroll = $("article-list").scrollTop;
        state.articles = rows;
        lastLoadedQueryKey = queryKey;
        bootstrapInvalidated = false;
        $("article-list").scrollTop = preserveScroll ? prevScroll : 0;
      } else {
        const seen = new Set(state.articles.map((a) => a.id));
        state.articles = state.articles.concat(
          rows.filter((a) => !seen.has(a.id)),
        );
      }
      state.hasMore = rows.length === count;
      state.loadingList = false;
      if (!reset) loadingMore = false;
      const cache = getOfflineCache();
      if (cache) {
        void cache.putList(queryKey, state.articles.slice(0, 100));
        if (state.query.kind === "readLater") {
          scheduleReadLaterPrefetch(state.articles);
        }
      }
      renderConnectionBanners();
      renderArticleList();
      // A reload can reshuffle (or filter out) the open article, which moves
      // the prev/next window — keep the floating shortcuts honest.
      updateReaderNav();
      return true;
    } catch (e) {
      if (seq === listSeq) {
        state.loadingList = false;
        if (!reset) loadingMore = false;
        if (
          !e.authCancelled &&
          (e.isNetwork || state.connection === "offline")
        ) {
          const cache = getOfflineCache();
          if (cache) {
            const cachedIds = new Set(await cache.listCachedArticleIds());
            state.cachedArticleIds = cachedIds;
            const cachedList = await cache.getList(queryKey);
            let fallbackRows =
              cachedList && Array.isArray(cachedList.items)
                ? cachedList.items
                : [];
            if (fallbackRows.length === 0) {
              fallbackRows = await cache.listCachedArticles();
            }
            if (fallbackRows.length > 0) {
              state.articles = fallbackRows;
              state.hasMore = false;
              state.listError = null;
              state.offlineFallbackActive = true;
              renderConnectionBanners();
              renderDrawer();
              renderArticleList();
              updateReaderNav();
              return true;
            }
          }
        }
        if (!e.authCancelled) {
          const msg = formatApiError(e);
          if (state.articles.length === 0) {
            state.listError = msg;
            lastLoadedQueryKey = null;
          } else if (!silent) {
            showToast(msg);
          }
        }
        renderArticleList();
      }
      return false;
    } finally {
      if (seq === listSeq) {
        state.loadingList = false;
      }
      if (seq === listSeq && !reset) {
        loadingMore = false;
        renderArticleList();
      }
    }
  }

  let openSeq = 0;
  const articleMutSeq = {
    read: new Map(),
    starred: new Map(),
    readLater: new Map(),
  };

  async function runOptimisticArticleMutation({
    articleId,
    seqKey,
    endpoint,
    body,
    onOptimistic,
    onRollback,
    toastOnlyWhenLatest = false,
  }) {
    const seqMap = articleMutSeq[seqKey];
    const mutSeq = (seqMap.get(articleId) || 0) + 1;
    seqMap.set(articleId, mutSeq);
    if (onOptimistic) onOptimistic();
    try {
      await apiFetch(endpoint, {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (seqMap.get(articleId) === mutSeq) {
        loadBootstrap(true);
      }
    } catch (e) {
      const isLatest = seqMap.get(articleId) === mutSeq;
      if (isLatest && onRollback) {
        onRollback();
      }
      if ((!toastOnlyWhenLatest || isLatest) && !e.authCancelled) {
        showToast(formatApiError(e));
      }
    }
  }

  let fulltextSeq = 0;
  let fulltextInFlightId = null;

  function syncFulltextButtonState() {
    const btn = $("reader-fulltext-btn");
    if (!btn) return;
    const active = Boolean(
      state.currentArticle && fulltextInFlightId === state.currentArticle.id,
    );
    btn.classList.toggle("spinning", active);
  }

  const READER_NAV_STACK_MAX = 10;

  // True while our own history entry (pushed when the reader opens) is on the
  // stack. Seeded from history.state so a reload with the reader open still
  // knows to pop it. `closeReader` and `popstate` both clear it exactly once,
  // so the stack never keeps a dangling entry.
  let readerHistoryEntry = Boolean(
    window.history.state && window.history.state.paprReader,
  );
  // Whether *this* page load pushed that entry. After a reload it did not, so
  // history.back() would leave the app instead of popping our own entry.
  let readerEntryPushed = false;
  // Number of reader history entries pushed in this session (1 for the root
  // reader open, +1 per citation hop).
  let readerHistoryDepth = readerHistoryEntry ? 1 : 0;
  // Count of programmatic history.back()/go() calls initiated by our UI buttons
  // so the matching async popstate events do not double-pop `readerNavStack`.
  let readerPendingBacks = 0;

  function updateReaderReturnPill() {
    const bar = $("reader-return-bar");
    const pill = $("reader-return-pill");
    const labelEl = $("reader-return-label");
    if (!bar || !pill || !labelEl) return;
    const top = state.readerNavStack[state.readerNavStack.length - 1] || null;
    if (!top) {
      bar.classList.add("hidden");
      labelEl.textContent = "";
      pill.removeAttribute("title");
      pill.removeAttribute("aria-label");
      return;
    }
    const sourceTitle =
      (top.title || "").trim() ||
      (top.type === "highlights"
        ? tr("highlights")
        : top.type === "briefing"
          ? tr("briefing")
          : tr("untitled"));
    const label = tr("backToSource", { title: sourceTitle });
    labelEl.textContent = label;
    pill.title = label;
    pill.setAttribute("aria-label", label);
    bar.classList.remove("hidden");
  }

  function pushReaderNavFrame(frame) {
    state.readerNavStack = [
      ...state.readerNavStack.slice(-(READER_NAV_STACK_MAX - 1)),
      frame,
    ];
    updateReaderReturnPill();
  }

  function clearReaderNavStack() {
    if (state.readerNavStack.length === 0) return;
    state.readerNavStack = [];
    updateReaderReturnPill();
  }

  function pushReaderHistoryEntry(targetId, nextDepth) {
    try {
      window.history.pushState(
        { paprReader: targetId, paprNavDepth: nextDepth },
        "",
      );
      readerHistoryEntry = true;
      readerEntryPushed = true;
      readerHistoryDepth = nextDepth;
    } catch {}
  }

  function deactivateReaderView() {
    openSeq += 1;
    closeAllSheets();
    $("reader-view").classList.remove("active");
    state.loadingReader = false;
    state.currentArticle = null;
    state.readingOfflineCopy = false;
    renderConnectionBanners();
    syncFulltextButtonState();
    updateReaderScrollUi();
    updateMiniPlayerUi();
    const prev = {
      hadEntry: readerHistoryEntry,
      pushed: readerEntryPushed,
      depth: readerHistoryDepth,
    };
    readerHistoryEntry = false;
    readerEntryPushed = false;
    readerHistoryDepth = 0;
    return prev;
  }

  function popReaderHistoryBack(steps = 1) {
    readerPendingBacks += 1;
    try {
      if (steps > 1) {
        window.history.go(-steps);
      } else {
        window.history.back();
      }
    } catch {
      readerPendingBacks = Math.max(0, readerPendingBacks - 1);
    }
  }

  function handleReaderCitationJump(targetId, linkEl) {
    const a = state.currentArticle;
    if (!a || targetId === a.id) return;
    if (a.articleKind === "ai_merged") {
      const sources = Array.isArray(a.mergedSources) ? a.mergedSources : [];
      if (!sources.some((s) => s.articleId === targetId)) {
        const position = Number(linkEl?.getAttribute("data-ai-position") ?? 0);
        const snapshot =
          sources.find((s) => s.position === position)?.url ?? null;
        if (snapshot && /^https?:\/\//i.test(snapshot.trim())) {
          window.open(snapshot.trim(), "_blank", "noopener,noreferrer");
        } else {
          showToast(tr("sourceUnavailable"));
        }
        return;
      }
    }
    pushReaderNavFrame({
      type: "article",
      articleId: a.id,
      title: (a.title || "").trim() || tr("untitled"),
      scrollTop: $("reader-scroll").scrollTop || 0,
      isMergedDigest: a.articleKind === "ai_merged",
    });
    pushReaderHistoryEntry(targetId, readerHistoryDepth + 1);
    openArticle(targetId, { preserveStack: true, historyMode: "pushed" });
  }

  function jumpFromOverlayToArticle({
    openKey,
    viewId,
    frame,
    articleId,
    targetHighlightId,
  }) {
    pushReaderNavFrame(frame);
    state[openKey] = false;
    $(viewId).classList.remove("active");
    renderDrawer();
    $("reader-view").classList.add("active");
    pushReaderHistoryEntry(articleId, 1);
    const openOpts = {
      preserveStack: true,
      historyMode: "pushed",
    };
    if (targetHighlightId != null) {
      openOpts.targetHighlightId = targetHighlightId;
    }
    openArticle(articleId, openOpts);
  }

  function jumpFromBriefingToArticle(targetId) {
    const activeBriefing =
      state.briefings.find((b) => b.id === state.briefingId) || null;
    const title =
      (activeBriefing && activeBriefing.title && activeBriefing.title.trim()) ||
      tr("briefing");
    const scrollTop = $("briefing-content").scrollTop || 0;
    jumpFromOverlayToArticle({
      openKey: "briefingOpen",
      viewId: "briefing-view",
      frame: {
        type: "briefing",
        title,
        scrollTop,
      },
      articleId: targetId,
    });
  }

  function jumpFromHighlightsToArticle(articleId, targetHighlightId) {
    const listEl = $("highlights-list");
    const scrollTop = listEl ? listEl.scrollTop || 0 : 0;
    jumpFromOverlayToArticle({
      openKey: "highlightsOpen",
      viewId: "highlights-view",
      frame: {
        type: "highlights",
        title: tr("highlights"),
        scrollTop,
      },
      articleId,
      targetHighlightId,
    });
  }

  function stepBackReader(fromHistory) {
    if (state.readerNavStack.length === 0) {
      closeReader(fromHistory);
      return;
    }
    const frame = state.readerNavStack[state.readerNavStack.length - 1];
    state.readerNavStack = state.readerNavStack.slice(0, -1);
    updateReaderReturnPill();

    if (frame.type === "briefing") {
      const { pushed, depth } = deactivateReaderView();
      state.briefingOpen = true;
      $("briefing-view").classList.add("active");
      renderDrawer();
      const content = $("briefing-content");
      if (!content.innerHTML) renderBriefing();
      content.scrollTop = frame.scrollTop || 0;
      updateMiniPlayerUi();

      if (pushed) {
        if (!fromHistory) {
          popReaderHistoryBack(Math.max(1, depth));
        } else if (depth > 1) {
          popReaderHistoryBack(depth - 1);
        }
      }
      return;
    }

    if (frame.type === "highlights") {
      const { pushed, depth } = deactivateReaderView();
      state.highlightsOpen = true;
      $("highlights-view").classList.add("active");
      renderDrawer();
      const list = $("highlights-list");
      if (list) {
        if (!list.innerHTML) renderHighlights();
        list.scrollTop = frame.scrollTop || 0;
      }
      updateMiniPlayerUi();

      if (pushed) {
        if (!fromHistory) {
          popReaderHistoryBack(Math.max(1, depth));
        } else if (depth > 1) {
          popReaderHistoryBack(depth - 1);
        }
      }
      return;
    }

    readerHistoryDepth = Math.max(1, readerHistoryDepth - 1);
    openArticle(frame.articleId, {
      preserveStack: true,
      historyMode: "none",
      restoreScrollTop: frame.scrollTop || 0,
    });
    if (!fromHistory && readerEntryPushed) {
      popReaderHistoryBack(1);
    }
  }

  function handleReaderBack() {
    if (state.readerNavStack.length > 0) {
      stepBackReader(false);
    } else {
      closeReader(false);
    }
  }

  function resetReaderActionButtons() {
    for (const [btnId, cls] of [
      ["btn-translate", "is-active"],
      ["btn-summarize", "is-active"],
      ["btn-star", "is-starred"],
    ]) {
      const actionBtn = $(btnId);
      if (!actionBtn) continue;
      actionBtn.classList.remove(cls);
      actionBtn.setAttribute("aria-pressed", "false");
    }
    syncFulltextButtonState();
  }

  function renderReaderLoading(id, preserveScroll = false) {
    resetReaderBodyCache();
    state.loadingReader = true;
    state.readerError = null;
    state.currentArticle = null;
    state.articleHighlights = [];
    state.translating = false;
    state.summarizing = false;
    hideHighlightFallback();
    hideSelectionBar();
    clearHighlightPulse();
    closeAllSheets();
    updateReaderNav();
    updateReaderReturnPill();
    resetReaderActionButtons();
    const cached = state.articles.find((x) => x.id === id);
    $("reader-feed-name").textContent =
      cached && cached.feedTitle ? cached.feedTitle : "";
    $("reader-article").innerHTML = renderSkeletonCards({ count: 3 });
    if (!preserveScroll) {
      $("reader-scroll").scrollTop = 0;
    }
    updateReaderScrollUi();
  }

  function renderReaderAuthNeeded(id, options) {
    resetReaderBodyCache();
    state.loadingReader = false;
    state.readerError = null;
    state.currentArticle = null;
    state.articleHighlights = [];
    state.translating = false;
    state.summarizing = false;
    hideHighlightFallback();
    closeAllSheets();
    updateReaderNav();
    updateReaderReturnPill();
    resetReaderActionButtons();
    const cached = state.articles.find((x) => x.id === id);
    if (cached && cached.feedTitle) {
      $("reader-feed-name").textContent = cached.feedTitle;
    }
    $("reader-article").innerHTML = renderStateCard({
      title: tr("pairNeededTitle"),
      description: tr("pairNeededDesc"),
      buttonId: "reader-pair-btn",
      buttonLabel: tr("pairOpenBtn"),
      titleTag: "h3",
    });
    const btn = $("reader-pair-btn");
    if (btn) {
      btn.addEventListener("click", async () => {
        const ok = await requestPairing("unauthorized");
        if (ok) {
          openArticle(id, {
            ...options,
            preserveStack: true,
            historyMode: "none",
          });
        }
      });
    }
  }

  function renderReaderError(id, msg, options) {
    resetReaderBodyCache();
    state.loadingReader = false;
    state.readerError = msg;
    state.currentArticle = null;
    state.articleHighlights = [];
    state.translating = false;
    state.summarizing = false;
    hideHighlightFallback();
    closeAllSheets();
    updateReaderNav();
    updateReaderReturnPill();
    resetReaderActionButtons();
    const cached = state.articles.find((x) => x.id === id);
    if (cached && cached.feedTitle) {
      $("reader-feed-name").textContent = cached.feedTitle;
    }
    $("reader-article").innerHTML = renderStateCard({
      title: tr("readerLoadErrorTitle"),
      description: msg,
      buttonId: "reader-retry-btn",
      buttonLabel: tr("retry"),
      titleTag: "h3",
    });
    const btn = $("reader-retry-btn");
    if (btn) {
      btn.addEventListener("click", () =>
        openArticle(id, {
          ...options,
          preserveStack: true,
          historyMode: "none",
        }),
      );
    }
  }

  async function openArticle(id, options = {}) {
    const {
      preserveStack = false,
      historyMode = "auto",
      restoreScrollTop = 0,
    } = options;
    const seq = ++openSeq;
    const rawTargetId =
      options && options.targetHighlightId != null
        ? Number(options.targetHighlightId)
        : null;
    const targetHighlightId =
      rawTargetId != null && !Number.isNaN(rawTargetId) ? rawTargetId : null;
    const prevId = state.currentArticle ? state.currentArticle.id : null;
    const wasOpen = $("reader-view").classList.contains("active");
    state.lastArticleId = id;
    state.readerError = null;
    if (!preserveStack) {
      clearReaderNavStack();
    }
    $("reader-view").classList.add("active");
    // One history entry per plain reader *session*: the first open pushes,
    // then prev/next navigate inside the same entry so system back closes
    // the reader instead of leaving the app. Citation hops push their own
    // entries before calling openArticle with historyMode: "pushed".
    if (historyMode === "auto") {
      if (!wasOpen && !readerHistoryEntry) {
        try {
          window.history.pushState({ paprReader: id, paprNavDepth: 0 }, "");
          readerHistoryEntry = true;
          readerEntryPushed = true;
          readerHistoryDepth = 1;
        } catch {}
      } else if (readerHistoryEntry) {
        // Prev/next reuses the session's entry — point it at the article now
        // on screen, preserving the current nav depth so back/forward stays
        // aligned with any overlay root frame on the history stack.
        try {
          window.history.replaceState(
            { paprReader: id, paprNavDepth: readerHistoryDepth },
            "",
          );
        } catch {}
      }
    }
    renderReaderLoading(id, targetHighlightId != null);
    updateMiniPlayerUi();
    try {
      const [detail, highlights] = await Promise.all([
        apiFetch(`/api/articles/${id}`),
        apiFetch(`/api/articles/${id}/highlights`).catch(() => []),
      ]);
      if (seq !== openSeq) return;
      state.loadingReader = false;
      state.readingOfflineCopy = false;
      const shouldMarkRead = !detail.isRead;
      state.currentArticle = detail;
      if (prevId !== detail.id) {
        state.podcastTab = "show-notes";
      }
      state.articleHighlights = Array.isArray(highlights) ? highlights : [];
      const cache = getOfflineCache();
      if (cache && detail && detail.id != null) {
        void cache.putArticle(detail.id, detail, state.articleHighlights);
        state.cachedArticleIds.add(Number(detail.id));
      }
      renderConnectionBanners();
      state.translationMode = detail.translatedHtml
        ? hasTranslatedBlocks(detail)
          ? "bilingual"
          : targetHighlightId != null
            ? "original"
            : "translation"
        : "original";
      state.translating = false;
      state.summarizing = false;
      if (shouldMarkRead) {
        patchLocalArticle(id, { isRead: true });
      }
      $("reader-view").classList.add("active");
      if (findAudioEnclosure(detail)) {
        void fetchAndReconcilePlaybackPosition(detail.id, detail.durationSecs);
      }
      if (historyMode === "auto" && readerHistoryEntry) {
        try {
          window.history.replaceState(
            { paprReader: detail.id, paprNavDepth: readerHistoryDepth },
            "",
          );
        } catch {}
      }
      renderReader();

      if (targetHighlightId != null) {
        const contentEl = $("reader-article").querySelector(".reader-content");
        const match = contentEl
          ? findHighlightMark(contentEl, targetHighlightId)
          : null;
        if (match) {
          scrollAndPulseHighlightMark(match);
          updateReaderScrollUi();
        } else {
          $("reader-scroll").scrollTop = 0;
          updateReaderScrollUi();
          const fallbackHl =
            state.articleHighlights.find((h) => h.id === targetHighlightId) ||
            state.highlights.find((h) => h.id === targetHighlightId) ||
            null;
          showHighlightFallback(fallbackHl, targetHighlightId);
        }
      } else {
        $("reader-scroll").scrollTop = restoreScrollTop || 0;
        updateReaderScrollUi();
      }

      if (shouldMarkRead) {
        void runOptimisticArticleMutation({
          articleId: id,
          seqKey: "read",
          endpoint: `/api/articles/${id}/read`,
          body: { read: true },
          toastOnlyWhenLatest: true,
          onRollback: () => {
            patchLocalArticle(id, { isRead: false });
            if (state.currentArticle && state.currentArticle.id === id)
              updateReaderBarLabels();
          },
        });
      }
    } catch (e) {
      if (seq === openSeq) {
        state.loadingReader = false;
        if (e.authCancelled) {
          $("reader-view").classList.add("active");
          renderReaderAuthNeeded(id, options);
          updateMiniPlayerUi();
        } else if (e.isNetwork || state.connection === "offline") {
          const cache = getOfflineCache();
          const cachedRec = cache ? await cache.getArticle(id) : null;
          if (seq !== openSeq) return;
          if (cachedRec && cachedRec.detail) {
            state.currentArticle = cachedRec.detail;
            state.articleHighlights = Array.isArray(cachedRec.highlights)
              ? cachedRec.highlights
              : [];
            state.readingOfflineCopy = true;
            state.translationMode = cachedRec.detail.translatedHtml
              ? hasTranslatedBlocks(cachedRec.detail)
                ? "bilingual"
                : targetHighlightId != null
                  ? "original"
                  : "translation"
              : "original";
            state.translating = false;
            state.summarizing = false;
            $("reader-view").classList.add("active");
            renderConnectionBanners();
            renderReader();
            $("reader-scroll").scrollTop = restoreScrollTop || 0;
            updateReaderScrollUi();
            updateMiniPlayerUi();
            return;
          }
          state.readingOfflineCopy = false;
          $("reader-view").classList.add("active");
          renderReaderOfflineUncached(id, options);
          updateMiniPlayerUi();
        } else {
          const msg = formatApiError(e);
          $("reader-view").classList.add("active");
          renderReaderError(id, msg, options);
          updateMiniPlayerUi();
        }
      }
    }
  }

  function renderReaderOfflineUncached(id, options) {
    resetReaderBodyCache();
    state.loadingReader = false;
    state.readerError = tr("offlineUncachedDesc");
    state.currentArticle = null;
    state.articleHighlights = [];
    state.translating = false;
    state.summarizing = false;
    hideHighlightFallback();
    closeAllSheets();
    updateReaderNav();
    updateReaderReturnPill();
    resetReaderActionButtons();
    $("reader-article").innerHTML = `<div class="state-card">
      <h3 class="state-card-title">${escapeHtml(tr("offlineUncachedTitle"))}</h3>
      <p class="state-card-desc">${escapeHtml(tr("offlineUncachedDesc"))}</p>
      <div class="state-card-actions">
        <button id="reader-back-cached-btn" type="button" class="state-card-secondary-btn">${escapeHtml(tr("offlineBackToCached"))}</button>
        <button id="reader-retry-btn" type="button" class="state-card-btn">${escapeHtml(tr("retry"))}</button>
      </div>
    </div>`;
    const backBtn = $("reader-back-cached-btn");
    if (backBtn) {
      backBtn.addEventListener("click", () => {
        closeReader();
        state.query = { kind: "offlineCache", value: null };
        renderDrawer();
        loadArticles(true);
      });
    }
    const retryBtn = $("reader-retry-btn");
    if (retryBtn) {
      retryBtn.addEventListener("click", () =>
        openArticle(id, {
          ...options,
          preserveStack: true,
          historyMode: "none",
        }),
      );
    }
  }

  function patchLocalArticle(id, patch) {
    state.articles = state.articles.map((x) =>
      x.id === id ? { ...x, ...patch } : x,
    );
    if (state.currentArticle && state.currentArticle.id === id) {
      state.currentArticle = { ...state.currentArticle, ...patch };
    }
    renderArticleList();
  }

  // ── Reader prev / next shortcuts ──
  // Adjacency walks the *filtered* list the user is reading
  // (state.articles), so "next" honours the current category / unread filter.
  // The open article is marked read exactly like a tap on a card (openArticle
  // handles that), and the buttons disable at the loaded list's edges.
  function hasHorizontalOverflow(el) {
    const scroll = $("reader-scroll");
    while (el && el !== scroll) {
      if (el.scrollWidth > el.clientWidth + 1) return true;
      el = el.parentElement;
    }
    return false;
  }

  function adjacentArticleId(delta) {
    const a = state.currentArticle;
    if (!a) return null;
    const idx = state.articles.findIndex((x) => x.id === a.id);
    if (idx < 0) return null;
    const target = state.articles[idx + delta];
    return target ? target.id : null;
  }

  function updateReaderNav() {
    $("reader-prev-btn").disabled = adjacentArticleId(-1) == null;
    $("reader-next-btn").disabled = adjacentArticleId(1) == null;
  }

  function goAdjacentArticle(delta) {
    const id = adjacentArticleId(delta);
    if (id == null) return;
    const overlayRoot = state.readerNavStack.find(
      (f) => f.type === "briefing" || f.type === "highlights",
    );
    if (overlayRoot) {
      state.readerNavStack = [overlayRoot];
      updateReaderReturnPill();
      openArticle(id, { preserveStack: true, historyMode: "auto" });
      return;
    }
    openArticle(id);
  }

  // `fromHistory` is set by the popstate handler: the browser already moved
  // off our entry, so popping again would skip the user back past the list.
  function closeReader(fromHistory) {
    // Invalidate any article request still in flight: it was fired before the
    // close (e.g. "next" then immediately back), and letting it pass the seq
    // check in openArticle would yank the user from the list back into the
    // reader. Navigation inside an open reader is unaffected — every
    // openArticle call bumps openSeq itself.
    clearHighlightPulse();
    hideHighlightFallback();
    hideSelectionBar();
    clearReaderNavStack();
    state.articleHighlights = [];
    const { hadEntry, pushed, depth } = deactivateReaderView();
    // Pop our own entry so the stack never keeps a dangling one. Skipped when
    // the browser already popped it (system back), otherwise back would leave
    // the app. After a reload the entry came from the previous page load, so
    // there is nothing of ours to pop: clear its marker instead.
    if (hadEntry && !fromHistory) {
      if (pushed) {
        popReaderHistoryBack(depth);
      } else {
        try {
          window.history.replaceState(null, "", window.location.pathname);
        } catch {}
      }
    }
  }

  // Bring the reader back after a bfcache restore, a reload, or a tab switch:
  // re-render, then refresh prev/next. A reload drops `state.currentArticle`
  // (and the markup starts with the reader off-screen), so `history.state`
  // names the article to reopen.
  function restoreReader() {
    const entryId = window.history.state && window.history.state.paprReader;
    if (!state.currentArticle) {
      if (entryId != null) {
        openArticle(entryId, { preserveStack: true, historyMode: "none" });
      }
      return;
    }
    $("reader-view").classList.add("active");
    // Only after a real reload is the article markup missing. A tab switch or
    // bfcache restore keeps the DOM, and re-rendering would drop the scroll
    // position the user was reading at.
    if (!$("reader-article").innerHTML) renderReader();
    updateReaderNav();
    if (!state.articles.length) loadArticles(true, true).then(updateReaderNav);
  }

  function openDrawer() {
    // Re-sync the active rows: the briefing view toggles outside the drawer,
    // so a cached render could still highlight the wrong entry.
    renderDrawer();
    const drawer = $("drawer");
    $("drawer-backdrop").classList.remove("hidden");
    drawer.classList.add("open");
    drawer.setAttribute("aria-hidden", "false");
    const menuBtn = $("menu-btn");
    if (menuBtn) menuBtn.setAttribute("aria-expanded", "true");
    const titleCatBtn = $("title-cat-btn");
    if (titleCatBtn) titleCatBtn.setAttribute("aria-expanded", "true");
    setElementInert(drawer, false);
    openOverlay(drawer);
  }

  function closeDrawer() {
    const drawer = $("drawer");
    $("drawer-backdrop").classList.add("hidden");
    drawer.classList.remove("open");
    drawer.setAttribute("aria-hidden", "true");
    const menuBtn = $("menu-btn");
    if (menuBtn) menuBtn.setAttribute("aria-expanded", "false");
    const titleCatBtn = $("title-cat-btn");
    if (titleCatBtn) titleCatBtn.setAttribute("aria-expanded", "false");
    setElementInert(drawer, true);
    closeOverlay(drawer);
  }

  async function copyArticleLink() {
    const url = state.currentArticle && state.currentArticle.url;
    if (!url) {
      showToast(tr("noUrl"));
      return;
    }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        const ta = document.createElement("textarea");
        ta.value = url;
        ta.style.position = "fixed";
        ta.style.top = "0";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        ta.setSelectionRange(0, url.length);
        const ok = document.execCommand("copy");
        document.body.removeChild(ta);
        if (!ok) throw new Error("execCommand failed");
      }
      showToast(tr("copied"));
    } catch {
      showToast(tr("copyFail"));
    }
  }

  const MOBILE_TYPO_KEY = "papr_mobile_typography";
  const DEFAULT_TYPO = {
    readerFont: "serif",
    readerCustomFont: "",
    readerSize: 17,
    readerLeading: 165,
    readerParagraphGap: 105,
    readerAlign: "left",
  };
  let bootstrapTypo = { ...DEFAULT_TYPO };
  let mobileTypoOverrides = loadMobileTypoOverrides();

  function clampNum(n, min, max, fallback) {
    const v = Number(n);
    if (!Number.isFinite(v)) return fallback;
    return Math.min(max, Math.max(min, v));
  }

  const MOBILE_GENERIC_FONT_FAMILIES = new Set([
    "serif",
    "sans-serif",
    "monospace",
    "cursive",
    "fantasy",
    "system-ui",
    "ui-serif",
    "ui-sans-serif",
    "ui-monospace",
    "ui-rounded",
    "emoji",
    "math",
    "fangsong",
    "-apple-system",
    "blinkmacsystemfont",
  ]);
  const MOBILE_SANS_GENERICS = new Set([
    "sans-serif",
    "system-ui",
    "ui-sans-serif",
    "ui-rounded",
    "-apple-system",
    "blinkmacsystemfont",
  ]);
  const MOBILE_MONO_GENERICS = new Set(["monospace", "ui-monospace"]);
  const MOBILE_FONT_PROBE_BASES = ["monospace", "serif", "sans-serif"];
  const MOBILE_FONT_PROBE_TEXT = "mmmmmmmmmmlli10测试漢字";
  const mobileFontAvailabilityCache = new Map();
  let mobileFontProbeCtx;
  let mobileFontProbeBaseWidths = null;

  function sanitizeCustomFont(raw) {
    if (typeof raw !== "string") return "";
    return (
      raw
        // biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally strip ASCII control characters from custom font names
        .replace(/[\x00-\x1f\x7f;{}\\"'`()<>]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80)
    );
  }

  function parseCustomFontFamilies(raw) {
    const seen = new Set();
    const out = [];
    for (const part of String(raw || "").split(",")) {
      const cleaned = sanitizeCustomFont(part);
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
    }
    return out;
  }

  function getMobileFontProbeContext() {
    if (mobileFontProbeCtx !== undefined) return mobileFontProbeCtx;
    try {
      const canvas = document.createElement("canvas");
      mobileFontProbeCtx =
        canvas && typeof canvas.getContext === "function"
          ? canvas.getContext("2d")
          : null;
    } catch {
      mobileFontProbeCtx = null;
    }
    return mobileFontProbeCtx;
  }

  function isMobileFontAvailable(family) {
    const key = family.toLowerCase();
    if (MOBILE_GENERIC_FONT_FAMILIES.has(key)) return false;
    if (mobileFontAvailabilityCache.has(key)) {
      return mobileFontAvailabilityCache.get(key);
    }
    const ctx = getMobileFontProbeContext();
    if (!ctx || typeof ctx.measureText !== "function") {
      // Without a reliable metric probe, conservatively fall back to the mobile
      // system stack rather than injecting an unverified PC font name.
      mobileFontAvailabilityCache.set(key, false);
      return false;
    }
    if (!mobileFontProbeBaseWidths) {
      mobileFontProbeBaseWidths = {};
      for (const base of MOBILE_FONT_PROBE_BASES) {
        ctx.font = `72px ${base}`;
        mobileFontProbeBaseWidths[base] = ctx.measureText(
          MOBILE_FONT_PROBE_TEXT,
        ).width;
      }
    }
    let available = false;
    for (const base of MOBILE_FONT_PROBE_BASES) {
      ctx.font = `72px "${family}", ${base}`;
      const width = ctx.measureText(MOBILE_FONT_PROBE_TEXT).width;
      if (Math.abs(width - mobileFontProbeBaseWidths[base]) > 0.05) {
        available = true;
        break;
      }
    }
    mobileFontAvailabilityCache.set(key, available);
    return available;
  }

  function normalizeMobileFont(f) {
    if (f === "sans" || f === "hyperlegible" || f === "system-sans")
      return "sans";
    if (f === "mono") return "mono";
    if (f === "custom") return "custom";
    return "serif";
  }

  function resolveMobileReaderFont(t) {
    if (t.readerFont === "sans") {
      return { stack: "var(--ui)", activePill: "sans" };
    }
    if (t.readerFont === "mono") {
      return { stack: "var(--mono)", activePill: "mono" };
    }
    if (t.readerFont === "custom") {
      const families = parseCustomFontFamilies(t.readerCustomFont);
      const parts = [];
      let activePill = "serif";
      let hitGeneric = false;

      for (const family of families) {
        const lower = family.toLowerCase();
        if (MOBILE_GENERIC_FONT_FAMILIES.has(lower)) {
          // Emit the mapped variable at the first generic, in its original
          // position, and stop — the desktop chain also stops at the generic.
          if (MOBILE_SANS_GENERICS.has(lower)) {
            activePill = "sans";
            parts.push("var(--ui)");
          } else if (MOBILE_MONO_GENERICS.has(lower)) {
            activePill = "mono";
            parts.push("var(--mono)");
          } else {
            parts.push("var(--serif)");
          }
          hitGeneric = true;
          break;
        }
        if (isMobileFontAvailable(family)) {
          parts.push(`"${family}"`);
        }
      }

      if (!hitGeneric) parts.push("var(--serif)");
      return { stack: parts.join(", "), activePill };
    }
    return { stack: "var(--serif)", activePill: "serif" };
  }

  function sanitizeTypoObject(raw, base) {
    const src = raw && typeof raw === "object" ? raw : {};
    const b = base || DEFAULT_TYPO;
    return {
      readerFont:
        typeof src.readerFont === "string"
          ? normalizeMobileFont(src.readerFont)
          : b.readerFont,
      readerCustomFont:
        typeof src.readerCustomFont === "string"
          ? sanitizeCustomFont(src.readerCustomFont)
          : b.readerCustomFont,
      readerSize: clampNum(src.readerSize, 14, 24, b.readerSize),
      readerLeading: clampNum(src.readerLeading, 130, 200, b.readerLeading),
      readerParagraphGap: clampNum(
        src.readerParagraphGap,
        60,
        200,
        b.readerParagraphGap,
      ),
      readerAlign:
        src.readerAlign === "justify"
          ? "justify"
          : src.readerAlign === "left"
            ? "left"
            : b.readerAlign,
    };
  }

  function loadMobileTypoOverrides() {
    try {
      const raw = localStorage.getItem(MOBILE_TYPO_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveMobileTypoOverrides(overrides) {
    mobileTypoOverrides = overrides;
    try {
      if (Object.keys(overrides).length === 0) {
        localStorage.removeItem(MOBILE_TYPO_KEY);
      } else {
        localStorage.setItem(MOBILE_TYPO_KEY, JSON.stringify(overrides));
      }
    } catch {}
  }

  function effectiveTypography() {
    return sanitizeTypoObject(mobileTypoOverrides, bootstrapTypo);
  }

  function applyTypography() {
    const t = effectiveTypography();
    const root = document.documentElement.style;
    const resolved = resolveMobileReaderFont(t);
    root.setProperty("--reader-font", resolved.stack);
    root.setProperty("--reader-size", `${t.readerSize}px`);
    root.setProperty("--reader-leading", String(t.readerLeading / 100));
    root.setProperty(
      "--reader-paragraph-gap",
      `${(t.readerParagraphGap / 100).toFixed(2)}em`,
    );
    root.setProperty("--reader-align", t.readerAlign);
    root.setProperty(
      "--reader-hyphens",
      t.readerAlign === "justify" ? "auto" : "manual",
    );
    syncTypographySheetControls({ ...t, activeFontPill: resolved.activePill });
  }

  function syncTypographySheetControls(t) {
    const sizeRange = $("typo-size-range");
    if (!sizeRange) return;
    sizeRange.value = String(t.readerSize);
    $("typo-size-val").textContent = `${t.readerSize}px`;
    $("typo-leading-range").value = String(t.readerLeading);
    $("typo-leading-val").textContent = `${t.readerLeading}%`;
    $("typo-gap-range").value = String(t.readerParagraphGap);
    $("typo-gap-val").textContent =
      `${(t.readerParagraphGap / 100).toFixed(2)}em`;
    const activeFont = t.activeFontPill || t.readerFont;
    const fontPills = Array.from(
      document.querySelectorAll("#typo-font-pills .typo-pill"),
    );
    let activeFontEl = null;
    fontPills.forEach((btn) => {
      const active = btn.dataset.font === activeFont;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", active ? "true" : "false");
      if (active) activeFontEl = btn;
    });
    syncRovingTabindex(fontPills, activeFontEl);

    const alignPills = Array.from(
      document.querySelectorAll("#typo-align-pills .typo-pill"),
    );
    let activeAlignEl = null;
    alignPills.forEach((btn) => {
      const active = btn.dataset.align === t.readerAlign;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-checked", active ? "true" : "false");
      if (active) activeAlignEl = btn;
    });
    syncRovingTabindex(alignPills, activeAlignEl);
  }

  function setBootstrapTypography(raw) {
    bootstrapTypo = sanitizeTypoObject(raw, DEFAULT_TYPO);
    applyTypography();
  }

  function updateMobileTypography(patch) {
    saveMobileTypoOverrides({ ...mobileTypoOverrides, ...patch });
    applyTypography();
  }

  function resetMobileTypography() {
    saveMobileTypoOverrides({});
    applyTypography();
  }

  const SHEET_GROUP_IDS = [
    "more-sheet",
    "integration-sheet",
    "typography-sheet",
    "highlight-note-sheet",
    "triage-sheet",
  ];

  function hideSheetGroupOverlays(exceptEl = null) {
    for (const id of SHEET_GROUP_IDS) {
      const sheet = $(id);
      if (!sheet || sheet === exceptEl) continue;
      if (!sheet.classList.contains("hidden")) {
        sheet.classList.add("hidden");
        closeOverlay(sheet, { restoreFocus: false });
      }
    }
  }

  function openTypographySheet() {
    const sheet = $("typography-sheet");
    hideSheetGroupOverlays(sheet);
    $("sheet-backdrop").classList.remove("hidden");
    sheet.classList.remove("hidden");
    const btn = $("reader-typo-btn");
    if (btn) btn.setAttribute("aria-expanded", "true");
    syncTypographySheetControls(effectiveTypography());
    openOverlay(sheet);
  }

  function closeAllSheets() {
    $("sheet-backdrop").classList.add("hidden");
    const openSheets = SHEET_GROUP_IDS.map((id) => $(id)).filter(
      (sheet) => sheet && !sheet.classList.contains("hidden"),
    );
    for (const sheet of SHEET_GROUP_IDS.map((id) => $(id))) {
      if (sheet) sheet.classList.add("hidden");
    }
    const moreBtn = $("btn-more");
    if (moreBtn) moreBtn.setAttribute("aria-expanded", "false");
    const typoBtn = $("reader-typo-btn");
    if (typoBtn) typoBtn.setAttribute("aria-expanded", "false");
    document
      .querySelectorAll('.article-card-actions-btn[aria-expanded="true"]')
      .forEach((btn) => {
        btn.setAttribute("aria-expanded", "false");
      });
    for (let i = openSheets.length - 1; i >= 0; i -= 1) {
      closeOverlay(openSheets[i], { restoreFocus: i === 0 });
    }
  }

  function openArticleTriageSheet(articleId, triggerBtn = null) {
    const a = state.articles.find((item) => item.id === articleId);
    const sheet = $("triage-sheet");
    const list = $("triage-sheet-list");
    if (!a || !sheet || !list) return;
    hideSheetGroupOverlays(sheet);
    const titleEl = $("triage-sheet-title");
    if (titleEl) {
      titleEl.textContent = a.title || tr("articleActions");
    }
    const cancelBtn = $("triage-sheet-cancel");
    if (cancelBtn) cancelBtn.textContent = tr("cancel");

    const isRead = Boolean(a.isRead);
    const isStarred = Boolean(a.isStarred);
    const isReadLater = Boolean(a.readLater);
    list.innerHTML = `
      <button type="button" class="sheet-item" data-triage-action="read">
        <span class="sheet-item-main">
          <span>${escapeHtml(tr(isRead ? "swipeMarkUnread" : "swipeMarkRead"))}</span>
        </span>
      </button>
      <button type="button" class="sheet-item${isStarred ? " is-active" : ""}" data-triage-action="star" aria-pressed="${isStarred ? "true" : "false"}">
        <span class="sheet-item-main">
          <span>${escapeHtml(tr(isStarred ? "unstarAction" : "starAction"))}</span>
        </span>
        <span class="sheet-item-trailing">${isStarred ? "★" : ""}</span>
      </button>
      <button type="button" class="sheet-item${isReadLater ? " is-active" : ""}" data-triage-action="read-later" aria-pressed="${isReadLater ? "true" : "false"}">
        <span class="sheet-item-main">
          <span>${escapeHtml(tr(isReadLater ? "removeReadLater" : "readLater"))}</span>
        </span>
        <span class="sheet-item-trailing">${isReadLater ? "✓" : ""}</span>
      </button>
    `;
    list.querySelectorAll("[data-triage-action]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const action = btn.getAttribute("data-triage-action");
        closeAllSheets();
        if (action === "read") {
          toggleListArticleRead(articleId);
        } else if (action === "star") {
          toggleListArticleStar(articleId);
        } else if (action === "read-later") {
          toggleListArticleReadLater(articleId);
        }
      });
    });
    if (triggerBtn) triggerBtn.setAttribute("aria-expanded", "true");
    $("sheet-backdrop").classList.remove("hidden");
    sheet.classList.remove("hidden");
    openOverlay(sheet, { triggerEl: triggerBtn || undefined });
  }

  async function toggleReadLater() {
    const a = state.currentArticle;
    if (!a) return;
    await toggleListArticleReadLater(a.id);
  }

  async function toggleListArticleRead(
    articleId,
    {
      showUndo = true,
      explicitNext = null,
      snapshot = null,
      snapshotIndex = -1,
      snapshotQueryKey = null,
    } = {},
  ) {
    const existingIndex = state.articles.findIndex((x) => x.id === articleId);
    const existing = existingIndex >= 0 ? state.articles[existingIndex] : null;
    const a = existing || (explicitNext !== null ? snapshot : null);
    if (!a) return;
    const articleSnapshot = { ...a };
    const prev = Boolean(a.isRead);
    const next = explicitNext !== null ? Boolean(explicitNext) : !prev;
    if (existing && prev === next) return;
    const prevUnread = state.counts.unread || 0;
    const wasInList = Boolean(existing);
    const queryKeyAtStart = currentQueryKey();
    let insertedOptimistically = false;
    await runOptimisticArticleMutation({
      articleId,
      seqKey: "read",
      endpoint: `/api/articles/${articleId}/read`,
      body: { read: next },
      onOptimistic: () => {
        if (wasInList) {
          patchLocalArticle(articleId, { isRead: next });
        } else {
          const restored = { ...articleSnapshot, isRead: next };
          if (
            matchesCurrentQuery(restored) &&
            (!snapshotQueryKey || snapshotQueryKey === queryKeyAtStart) &&
            !state.articles.some((x) => x.id === articleId)
          ) {
            const nextArticles = state.articles.slice();
            const insertAt =
              snapshotIndex >= 0
                ? Math.min(snapshotIndex, nextArticles.length)
                : 0;
            nextArticles.splice(insertAt, 0, restored);
            state.articles = nextArticles;
            insertedOptimistically = true;
            renderArticleList();
          }
          if (state.currentArticle && state.currentArticle.id === articleId) {
            state.currentArticle = { ...state.currentArticle, isRead: next };
          }
        }
        state.counts.unread = Math.max(0, prevUnread + (next ? -1 : 1));
        renderDrawer();
        if (state.currentArticle && state.currentArticle.id === articleId) {
          updateReaderBarLabels();
        }
        if (showUndo) {
          showToast(tr(next ? "swipeMarkedRead" : "swipeMarkedUnread"), {
            actionLabel: tr("undo"),
            onAction: () => {
              toggleListArticleRead(articleId, {
                showUndo: false,
                explicitNext: prev,
                snapshot: { ...articleSnapshot, isRead: next },
                snapshotIndex: existingIndex,
                snapshotQueryKey: queryKeyAtStart,
              });
            },
          });
        }
      },
      onRollback: () => {
        if (wasInList) {
          patchLocalArticle(articleId, { isRead: prev });
        } else {
          if (insertedOptimistically) {
            state.articles = state.articles.filter((x) => x.id !== articleId);
            renderArticleList();
          }
          if (state.currentArticle && state.currentArticle.id === articleId) {
            state.currentArticle = { ...state.currentArticle, isRead: prev };
          }
        }
        state.counts.unread = prevUnread;
        renderDrawer();
        if (state.currentArticle && state.currentArticle.id === articleId) {
          updateReaderBarLabels();
        }
      },
    });
  }

  async function toggleListArticleStar(articleId) {
    const a = state.articles.find((x) => x.id === articleId);
    if (!a) return;
    const prev = Boolean(a.isStarred);
    const next = !prev;
    const prevCount = state.counts.starred || 0;
    await runOptimisticArticleMutation({
      articleId,
      seqKey: "starred",
      endpoint: `/api/articles/${articleId}/starred`,
      body: { starred: next },
      onOptimistic: () => {
        patchLocalArticle(articleId, { isStarred: next });
        state.counts.starred = Math.max(0, prevCount + (next ? 1 : -1));
        renderDrawer();
        if (state.currentArticle && state.currentArticle.id === articleId) {
          updateReaderBarLabels();
        }
        showToast(tr(next ? "swipeStarred" : "swipeUnstarred"));
      },
      onRollback: () => {
        patchLocalArticle(articleId, { isStarred: prev });
        state.counts.starred = prevCount;
        renderDrawer();
        if (state.currentArticle && state.currentArticle.id === articleId) {
          updateReaderBarLabels();
        }
      },
    });
  }

  async function toggleListArticleReadLater(articleId) {
    const a =
      state.articles.find((x) => x.id === articleId) ||
      (state.currentArticle && state.currentArticle.id === articleId
        ? state.currentArticle
        : null);
    if (!a) return;
    const prev = Boolean(a.readLater);
    const next = !prev;
    const prevCount = state.counts.readLater || 0;
    await runOptimisticArticleMutation({
      articleId,
      seqKey: "readLater",
      endpoint: `/api/articles/${articleId}/read-later`,
      body: { value: next },
      onOptimistic: () => {
        patchLocalArticle(articleId, { readLater: next });
        state.counts.readLater = Math.max(0, prevCount + (next ? 1 : -1));
        renderDrawer();
        showToast(tr(next ? "addedReadLater" : "removedReadLater"));
      },
      onRollback: () => {
        patchLocalArticle(articleId, { readLater: prev });
        state.counts.readLater = prevCount;
        renderDrawer();
      },
    });
  }

  function openInBrowser() {
    const url = state.currentArticle && state.currentArticle.url;
    if (!url || !/^https?:\/\//i.test(url)) {
      showToast(tr("noUrl"));
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  }

  function openMoreSheet() {
    const a = state.currentArticle;
    if (!a) return;
    const isSaved = Boolean(a.readLater);
    const list = $("more-sheet-list");
    list.innerHTML = `
      <button type="button" class="sheet-item${isSaved ? " is-active" : ""}" data-action="read-later" aria-pressed="${isSaved ? "true" : "false"}">
        <span class="sheet-item-main">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="${isSaved ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
          </svg>
          <span>${escapeHtml(isSaved ? tr("removeReadLater") : tr("readLater"))}</span>
        </span>
        <span class="sheet-item-trailing">${isSaved ? "✓" : ""}</span>
      </button>
      <button type="button" class="sheet-item" data-action="copy">
        <span class="sheet-item-main">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
          <span>${escapeHtml(tr("copy"))}</span>
        </span>
      </button>
      <button type="button" class="sheet-item" data-action="browser">
        <span class="sheet-item-main">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
            <polyline points="15 3 21 3 21 9" />
            <line x1="10" y1="14" x2="21" y2="3" />
          </svg>
          <span>${escapeHtml(tr("openInBrowser"))}</span>
        </span>
      </button>
      <button type="button" class="sheet-item" data-action="share">
        <span class="sheet-item-main">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
            <polyline points="16 6 12 2 8 6" />
            <line x1="12" y1="2" x2="12" y2="15" />
          </svg>
          <span>${escapeHtml(tr("shareTitle"))}</span>
        </span>
        <span class="sheet-item-trailing">→</span>
      </button>
    `;
    list.querySelectorAll(".sheet-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const action = btn.getAttribute("data-action");
        closeAllSheets();
        if (action === "read-later") {
          toggleReadLater();
        } else if (action === "copy") {
          copyArticleLink();
        } else if (action === "browser") {
          openInBrowser();
        } else if (action === "share") {
          openShareSheet();
        }
      });
    });
    const sheet = $("more-sheet");
    hideSheetGroupOverlays(sheet);
    $("sheet-backdrop").classList.remove("hidden");
    sheet.classList.remove("hidden");
    $("btn-more").setAttribute("aria-expanded", "true");
    openOverlay(sheet);
  }

  function openShareSheet() {
    const a = state.currentArticle;
    if (!a) return;
    const { items } = getActiveIntegrations();
    const list = $("sheet-list");
    if (items.length === 0) {
      list.innerHTML = `<div class="empty-state" style="padding:20px 10px">${escapeHtml(tr("noIntegrations"))}</div>`;
    } else {
      list.innerHTML = items
        .map(
          (
            item,
          ) => `<button type="button" class="sheet-item" data-id="${escapeHtml(item.id)}">
            <span>${escapeHtml(item.name)}</span>
            <span class="sheet-item-trailing">→</span>
          </button>`,
        )
        .join("");
      list.querySelectorAll(".sheet-item").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const item = items.find((x) => x.id === btn.getAttribute("data-id"));
          if (!item) return;
          closeAllSheets();
          try {
            showToast(`${item.name}…`);
            const res = await apiFetch(`/api/articles/${a.id}/integration`, {
              method: "POST",
              body: JSON.stringify({ id: item.id }),
              timeoutMs: LONG_TIMEOUT_MS,
            });
            if (res && res.clientOpen && res.url) {
              showToast(
                tr("sentTo", { name: item.name }),
                res.url,
                tr("openApp"),
              );
              window.location.href = res.url;
            } else {
              showToast(tr("sentTo", { name: item.name }));
            }
          } catch (e) {
            if (!e.authCancelled) showToast(formatApiError(e));
          }
        });
      });
    }
    const sheet = $("integration-sheet");
    hideSheetGroupOverlays(sheet);
    $("sheet-backdrop").classList.remove("hidden");
    sheet.classList.remove("hidden");
    openOverlay(sheet);
  }

  async function syncNow(silent = false, preserveScroll = false) {
    if (syncInFlight) {
      const ok = await syncInFlight;
      if (!silent && ok) showToast(tr("synced"));
      return ok;
    }
    const btn = $("sync-btn");
    btn.classList.add("spinning");
    const task = (async () => {
      try {
        const boot = await loadBootstrap(silent);
        if (state.authNeeded) return false;
        const queryUnchanged =
          lastLoadedQueryKey !== null &&
          lastLoadedQueryKey === currentQueryKey() &&
          !state.listError &&
          !bootstrapInvalidated;
        if (boot.ok && boot.notModified && queryUnchanged) {
          lastSyncAt = Date.now();
          if (!silent) showToast(tr("synced"));
          return true;
        }
        const listOk = await loadArticles(true, preserveScroll, silent);
        lastSyncAt = Date.now();
        if (!silent && boot.ok && listOk) showToast(tr("synced"));
        return boot.ok && listOk;
      } finally {
        syncInFlight = null;
        btn.classList.remove("spinning");
      }
    })();
    syncInFlight = task;
    return task;
  }

  let reconnectingInFlight = false;
  async function reconnectNow() {
    if (reconnectingInFlight) return;
    reconnectingInFlight = true;
    setConnectionState("reconnecting");
    try {
      const boot = await loadBootstrap(true);
      if (state.authNeeded) return;
      if (!boot.ok) {
        if (state.connection !== "offline") setConnectionState("offline");
        return;
      }
      await flushPendingPlaybackPositions();
      const queryUnchanged =
        lastLoadedQueryKey !== null &&
        lastLoadedQueryKey === currentQueryKey() &&
        !state.listError &&
        !bootstrapInvalidated;
      if (!boot.notModified || !queryUnchanged) {
        await loadArticles(true, state.articles.length > 0, true);
      }
      lastSyncAt = Date.now();
      if (state.briefingOpen) {
        await loadBriefings();
      }
      if (state.highlightsOpen) {
        await loadHighlights(true);
      }
      if (
        $("reader-view").classList.contains("active") &&
        state.readerError &&
        state.lastArticleId != null
      ) {
        await openArticle(state.lastArticleId, {
          preserveStack: true,
          historyMode: "none",
        });
      }
    } finally {
      reconnectingInFlight = false;
    }
  }

  // ── AI dedup ──────────────────────────────────────────────────────────
  // Same rule as desktop: Starred / Read Later are curation, not dedup fodder.
  function dedupSupported() {
    // Off unless the desktop owner enabled LAN dedup — the token alone must
    // not authorise exporting article text to an AI provider.
    return (
      state.dedupEnabled &&
      state.query.kind !== "starred" &&
      state.query.kind !== "readLater" &&
      state.query.kind !== "aiDedup"
    );
  }

  let dedupPollTimer = null;
  // Survives a reload: the server keeps the single-flight lock across one, so
  // without this the bar would vanish and the button look idle while the run
  // is still going.
  const DEDUP_RUN_KEY = "paprDedupRunId";

  // Server error codes are stable ids; translate the known ones and fall back
  // to a generic line, so a zh/ja user never sees raw internal prose.
  function dedupErrorText(code) {
    if (code === "dedupUnsupportedScope") return tr("dedupUnsupported");
    if (code === "dedupAlreadyRunning") return tr("dedupRunning");
    if (code === "dedupDisabledOnLan") return tr("dedupDisabled");
    return tr("dedupFailed");
  }

  function dedupClusterErrorText(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return "";
    if (/\bnoAiKey\b/.test(trimmed)) return tr("errNoAiKey");
    if (/\baiBudgetExceeded\b/.test(trimmed)) return tr("errAiBudget");
    return trimmed;
  }

  function setDedupBar(text) {
    const bar = $("dedup-bar");
    if (!text) {
      bar.classList.add("hidden");
    } else {
      $("dedup-status").textContent = text;
      bar.classList.remove("hidden");
    }
    const supported = dedupSupported();
    $("dedup-btn").classList.toggle("hidden", !supported);
    const ok = supported && !state.dedupRunId && !state.search.trim();
    $("dedup-btn").disabled = !ok;
    $("dedup-btn").style.opacity = ok ? "" : "0.35";
  }

  // Drop the run *without* forgetting it. Used when the reader/list is closed
  // but the server may still be working: the poll timer stops, yet the run id
  // survives so reopening the app can resume the progress bar.
  function pauseDedupPolling() {
    if (dedupPollTimer) {
      clearTimeout(dedupPollTimer);
      dedupPollTimer = null;
    }
  }

  function stopDedupPolling() {
    pauseDedupPolling();
    state.dedupRunId = null;
    try {
      sessionStorage.removeItem(DEDUP_RUN_KEY);
    } catch {}
  }

  function renderDedupStatus(s) {
    if (s.phase === "scanning") {
      setDedupBar(tr("dedupScanning", { count: s.candidateCount || 0 }));
    } else if (s.phase === "merging") {
      setDedupBar(
        tr("dedupMerging", {
          done: s.doneClusters || 0,
          total: s.clusterCount || 0,
        }),
      );
    }
  }

  async function pollDedup(runId) {
    if (state.dedupRunId !== runId) return;
    let s;
    try {
      s = await apiFetch(
        `/api/dedup/status?runId=${encodeURIComponent(runId)}`,
        {
          silentAuth: true,
        },
      );
    } catch (e) {
      // A 404 "unknown runId" is terminal: the job is gone (app restarted, or a
      // newer run replaced it). Any other failure is transient — the server
      // keeps running and holds the single-flight lock, so keep the id and
      // retry instead of stranding the user with a re-enabled button that only
      // answers 409.
      if (/unknown runId/i.test(e.message)) {
        stopDedupPolling();
        setDedupBar(null);
      } else if (e.authCancelled || state.authNeeded || e.status === 401) {
        return;
      } else {
        dedupPollTimer = setTimeout(() => pollDedup(runId), 2000);
      }
      return;
    }
    if (state.dedupRunId !== runId) return;
    renderDedupStatus(s);
    if (s.phase === "scanning" || s.phase === "merging") {
      dedupPollTimer = setTimeout(() => pollDedup(runId), 1200);
      return;
    }
    stopDedupPolling();
    setDedupBar(null);
    if (s.phase === "done") {
      const merged = s.mergedClusters || 0;
      // Clusters found but every merge failed: reporting "no similar articles"
      // would hide a synthesis failure.
      const failed = s.failedCount || 0;
      if (failed > 0) {
        // Surface partial failures too: a silent "Merged 2 digests" would hide
        // that other clusters never landed.
        const reason = dedupClusterErrorText(s.lastError);
        const base =
          merged > 0
            ? tr("dedupMergedFailed", { merged, failed })
            : tr("dedupFailed");
        showToast(reason ? `${base}: ${reason}` : base);
      } else {
        showToast(
          merged > 0
            ? tr("dedupMerged", { count: merged })
            : tr("dedupNoSimilar"),
        );
      }
      await loadBootstrap(true);
      await loadArticles(true, true);
    } else if (s.phase === "error") {
      showToast(dedupErrorText(s.errorCode));
    } else if (s.phase === "cancelled") {
      showToast(tr("dedupCancelled"));
      // Clusters committed before the cancel are already in the database.
      if ((s.mergedClusters || 0) > 0) {
        await loadBootstrap(true);
        await loadArticles(true, true);
      }
    }
  }

  async function startDedup() {
    if (!dedupSupported()) {
      showToast(tr("dedupUnsupported"));
      return;
    }
    if (state.search.trim()) {
      // A run ignores the search filter and would merge articles not on screen.
      showToast(tr("dedupSearchBlocked"));
      return;
    }
    if (state.dedupRunId) return;
    const btn = $("dedup-btn");
    btn.classList.add("spinning");
    try {
      const res = await apiFetch("/api/dedup/start", {
        method: "POST",
        timeoutMs: LONG_TIMEOUT_MS,
        body: JSON.stringify({
          kind: state.query.kind,
          value: state.query.value,
          // Tapping the dedup button is the user's consent to send article
          // text to the configured AI provider for this run.
          consent: true,
        }),
      });
      if (!res || !res.runId) throw new Error(tr("dedupFailed"));
      state.dedupRunId = res.runId;
      try {
        sessionStorage.setItem(DEDUP_RUN_KEY, res.runId);
      } catch {}
      setDedupBar(tr("dedupScanning", { count: 0 }));
      pollDedup(res.runId);
    } catch (e) {
      if (!e.authCancelled) showToast(formatApiError(e));
    } finally {
      btn.classList.remove("spinning");
    }
  }

  async function cancelDedup() {
    const runId = state.dedupRunId;
    if (!runId) return;
    try {
      await apiFetch("/api/dedup/cancel", {
        method: "POST",
        body: JSON.stringify({ runId }),
      });
    } catch (e) {
      if (!e.authCancelled) showToast(formatApiError(e));
    }
  }

  // ── AI briefing ───────────────────────────────────────────────────────
  // The LAN server persists briefings next to the desktop's own history, so
  // both clients read and write the same rows.
  // One history entry per briefing opening, the same way the reader keeps one
  // per article: system/Android back closes the briefing instead of leaving the
  // app. `fromHistory` means the browser already popped our entry.
  // Seeded from history.state so a reload while the briefing is open still
  // knows its entry is on the stack (and does not push a second one).
  let briefingHistoryEntry = Boolean(
    window.history.state && window.history.state.paprBriefing,
  );
  // Whether *this* page load created that entry. After a reload it did not, so
  // history.back() below would leave the app instead of popping our entry.
  let briefingEntryPushed = false;
  // Sequence for the history GET: an older reply must not replace a newer list.
  let briefingListSeq = 0;
  // Set while a button close asks history.back() to drop our entry. `pendingNav`
  // holds an openArticle() that must wait for that pop instead of racing it.
  let briefingBackPending = false;
  let briefingPendingNav = null;

  function hideOverlayView(config, fromHistory) {
    state[config.openKey] = false;
    $(config.viewId).classList.remove("active");
    renderDrawer();
    updateMiniPlayerUi();
    if (!config.getHistoryEntry()) return;
    config.setHistoryEntry(false);
    if (fromHistory) return;
    // Pop our own entry. replaceState would leave a dead entry on the stack, so
    // the next system back would look like it did nothing. An entry inherited
    // from a previous page load is not ours to pop: clear its marker instead.
    if (config.getEntryPushed()) {
      config.setBackPending(true);
      try {
        window.history.back();
      } catch {
        config.setBackPending(false);
      }
    } else {
      try {
        window.history.replaceState(null, "", window.location.pathname);
      } catch {}
    }
  }

  function openOverlayView(config, fromHistory) {
    // Any article request still in flight must not open behind the overlay.
    // A reader or sibling overlay entry pushed by this page load becomes this
    // overlay's entry, so it is replaced instead of racing an async history.back().
    const reuseReaderEntry = readerHistoryEntry && readerEntryPushed;
    const reuseSiblingEntry = config.canReuseSibling();
    closeReader(reuseReaderEntry);
    if (state[config.siblingOpenKey] || reuseSiblingEntry) {
      config.hideSibling(true);
    }
    state[config.openKey] = true;
    if (!fromHistory && !config.getHistoryEntry()) {
      try {
        const nextState = { [config.historyKey]: true };
        if (reuseReaderEntry || reuseSiblingEntry) {
          window.history.replaceState(nextState, "");
        } else {
          window.history.pushState(nextState, "");
        }
        config.setHistoryEntry(true);
        config.setEntryPushed(true);
      } catch {}
    }
    closeDrawer();
    $(config.viewId).classList.add("active");
    renderDrawer();
    updateMiniPlayerUi();
    config.onOpen();
  }

  const briefingOverlayConfig = {
    openKey: "briefingOpen",
    viewId: "briefing-view",
    historyKey: "paprBriefing",
    siblingOpenKey: "highlightsOpen",
    getHistoryEntry: () => briefingHistoryEntry,
    setHistoryEntry: (v) => {
      briefingHistoryEntry = v;
    },
    getEntryPushed: () => briefingEntryPushed,
    setEntryPushed: (v) => {
      briefingEntryPushed = v;
    },
    setBackPending: (v) => {
      briefingBackPending = v;
    },
    canReuseSibling: () => highlightsHistoryEntry && highlightsEntryPushed,
    hideSibling: (fromHistory) => hideHighlights(fromHistory),
    onOpen: () => {
      renderBriefingControls();
      loadBriefings();
    },
  };

  function hideBriefing(fromHistory) {
    hideOverlayView(briefingOverlayConfig, fromHistory);
  }

  function openBriefing(fromHistory) {
    openOverlayView(briefingOverlayConfig, fromHistory);
  }

  async function loadBriefings() {
    const seq = ++briefingListSeq;
    state.loadingBriefings = true;
    state.briefingError = null;
    renderBriefing();
    try {
      const list = await apiFetch("/api/briefings");
      if (seq !== briefingListSeq) return;
      state.briefings = Array.isArray(list) ? list : [];
      state.briefingError = null;
      if (!state.briefings.some((b) => b.id === state.briefingId)) {
        state.briefingId = state.briefings.length
          ? state.briefings[0].id
          : null;
      }
    } catch (e) {
      // Keep the list already on screen (for example the briefing the POST
      // just returned); only the newest request records/shows the error.
      if (seq === briefingListSeq && !e.authCancelled) {
        const msg = formatApiError(e);
        state.briefingError = msg;
        if (state.briefings.length > 0) {
          showToast(msg);
        }
      }
    } finally {
      if (seq === briefingListSeq) {
        state.loadingBriefings = false;
        renderBriefing();
      }
    }
  }

  // The select can hold a folder/feed the desktop deleted before the next
  // sync; fall back to All so the request and the label always agree.
  function currentBriefingScope() {
    const value = state.briefingScope;
    if (value === "unread" || value === "starred") return value;
    if (
      value.startsWith("folder:") &&
      state.folders.some((f) => `folder:${f.id}` === value)
    ) {
      return value;
    }
    if (
      value.startsWith("feed:") &&
      state.feeds.some((f) => `feed:${f.id}` === value)
    ) {
      return value;
    }
    return "all";
  }

  function briefingScopeLabel(value) {
    if (value === "unread") return tr("briefingScopeUnread");
    if (value === "starred") return tr("briefingScopeStarred");
    if (value.startsWith("folder:")) {
      const f = state.folders.find((x) => `folder:${x.id}` === value);
      return f ? f.name : tr("briefingScopeAll");
    }
    if (value.startsWith("feed:")) {
      const f = state.feeds.find((x) => `feed:${x.id}` === value);
      return f ? f.title : tr("briefingScopeAll");
    }
    return tr("briefingScopeAll");
  }

  function renderBriefingControls() {
    const select = $("briefing-scope");
    const options = [
      { value: "all", label: tr("briefingScopeAll") },
      { value: "unread", label: tr("briefingScopeUnread") },
      { value: "starred", label: tr("briefingScopeStarred") },
      ...state.folders.map((f) => ({ value: `folder:${f.id}`, label: f.name })),
      ...state.feeds.map((f) => ({ value: `feed:${f.id}`, label: f.title })),
    ];
    if (!options.some((o) => o.value === state.briefingScope)) {
      state.briefingScope = "all";
    }
    select.innerHTML = options
      .map(
        (o) =>
          `<option value="${escapeHtml(o.value)}"${o.value === state.briefingScope ? " selected" : ""}>${escapeHtml(o.label)}</option>`,
      )
      .join("");
    select.setAttribute("aria-label", tr("briefingScopeLabel"));

    const gen = $("briefing-generate");
    gen.textContent = state.briefingBusy
      ? tr("briefingGenerating")
      : tr("briefingGenerate");
    gen.disabled = state.briefingBusy;
    $("briefing-days")
      .querySelectorAll("button")
      .forEach((btn) => {
        const days = Number(btn.getAttribute("data-days"));
        const active = days === state.briefingDays;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
        btn.textContent =
          days === 1 ? tr("briefingDayOne") : tr("briefingDays", { n: days });
      });
  }

  function renderBriefing() {
    renderBriefingControls();
    const history = $("briefing-history");
    history.innerHTML = state.briefings
      .map((b) => {
        const isActive = b.id === state.briefingId;
        const active = isActive ? "active" : "";
        return `<button type="button" class="briefing-chip ${active}" data-id="${b.id}" aria-pressed="${isActive ? "true" : "false"}" title="${escapeHtml(b.title)}">
          <span class="briefing-chip-title">${escapeHtml(b.title)}</span>
          <span class="briefing-chip-meta">${escapeHtml(relTime(b.createdAt))}</span>
        </button>`;
      })
      .join("");
    history.classList.toggle("hidden", state.briefings.length === 0);
    history.querySelectorAll(".briefing-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.briefingId = Number(btn.getAttribute("data-id"));
        renderBriefing();
      });
    });

    const active =
      state.briefings.find((b) => b.id === state.briefingId) || null;
    const content = $("briefing-content");
    if (!active) {
      if (state.loadingBriefings && state.briefings.length === 0) {
        content.innerHTML = renderSkeletonCards({ count: 3 });
        return;
      }
      if (state.authNeeded && state.briefings.length === 0) {
        content.innerHTML = renderStateCard({
          title: tr("pairNeededTitle"),
          description: tr("pairNeededDesc"),
          buttonId: "briefing-pair-btn",
          buttonLabel: tr("pairOpenBtn"),
          titleTag: "p",
        });
        return;
      }
      if (state.briefingError && state.briefings.length === 0) {
        content.innerHTML = renderStateCard({
          title: tr("briefingLoadError"),
          description: state.briefingError,
          buttonId: "briefing-retry-btn",
          buttonLabel: tr("retry"),
          titleTag: "p",
        });
        return;
      }
      content.innerHTML = `<div class="empty-state">${escapeHtml(tr("briefingEmpty"))}</div>`;
      return;
    }
    content.innerHTML = `
      <h2 class="briefing-title">${escapeHtml(active.title)}</h2>
      <div class="briefing-meta">${escapeHtml(
        `${active.scopeLabel} · ${active.articleCount}`,
      )}</div>
      <div class="briefing-prose">${renderMarkdown(active.content || "")}</div>`;
    content.scrollTop = 0;
  }

  async function generateBriefing() {
    if (state.briefingBusy) return;
    // Validate once, then build every request field from that same snapshot.
    state.briefingScope = currentBriefingScope();
    const scope = state.briefingScope;
    let kind = "all";
    let value = null;
    if (scope === "unread" || scope === "starred") {
      kind = scope;
    } else if (scope.startsWith("folder:")) {
      kind = "folder";
      value = Number(scope.slice(7));
    } else if (scope.startsWith("feed:")) {
      kind = "feed";
      value = Number(scope.slice(5));
    }
    state.briefingBusy = true;
    renderBriefingControls();
    try {
      const res = await apiFetch("/api/briefings/generate", {
        method: "POST",
        timeoutMs: LONG_TIMEOUT_MS,
        body: JSON.stringify({
          days: state.briefingDays,
          kind,
          value,
          scopeLabel: briefingScopeLabel(scope),
        }),
      });
      if (res && res.briefing) {
        // Show the saved row before refreshing: a failed history GET must not
        // hide a briefing the server already generated.
        state.briefingId = res.briefing.id;
        state.briefings = [
          res.briefing,
          ...state.briefings.filter((b) => b.id !== res.briefing.id),
        ];
        renderBriefing();
      }
      await loadBriefings();
    } catch (e) {
      if (!e.authCancelled) showToast(formatApiError(e));
    } finally {
      state.briefingBusy = false;
      renderBriefingControls();
    }
  }

  // ── Highlights (read-only) ─────────────────────────────────────────────
  let highlightsHistoryEntry = Boolean(
    window.history.state && window.history.state.paprHighlights,
  );
  let highlightsEntryPushed = false;
  let highlightsListSeq = 0;
  const HIGHLIGHTS_PAGE_SIZE = 50;
  let highlightsBackPending = false;
  let highlightsPendingNav = null;

  const highlightsOverlayConfig = {
    openKey: "highlightsOpen",
    viewId: "highlights-view",
    historyKey: "paprHighlights",
    siblingOpenKey: "briefingOpen",
    getHistoryEntry: () => highlightsHistoryEntry,
    setHistoryEntry: (v) => {
      highlightsHistoryEntry = v;
    },
    getEntryPushed: () => highlightsEntryPushed,
    setEntryPushed: (v) => {
      highlightsEntryPushed = v;
    },
    setBackPending: (v) => {
      highlightsBackPending = v;
    },
    canReuseSibling: () => briefingHistoryEntry && briefingEntryPushed,
    hideSibling: (fromHistory) => hideBriefing(fromHistory),
    onOpen: () => {
      renderHighlights();
      loadHighlights();
    },
  };

  function hideHighlights(fromHistory) {
    hideOverlayView(highlightsOverlayConfig, fromHistory);
  }

  function openHighlights(fromHistory) {
    openOverlayView(highlightsOverlayConfig, fromHistory);
  }

  async function loadHighlights(reset = true) {
    const seq = ++highlightsListSeq;
    if (reset) {
      state.loadingHighlights = true;
      state.highlightsError = null;
      renderHighlights();
    } else {
      state.highlightsLoadingMore = true;
      renderHighlights();
    }
    try {
      const cursor = reset ? null : state.highlightsCursor;
      const raw = await apiFetch(
        `/api/highlights?limit=${HIGHLIGHTS_PAGE_SIZE + 1}${
          cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""
        }`,
      );
      if (seq !== highlightsListSeq) return;
      const rows = Array.isArray(raw) ? raw : [];
      // The extra row tells us whether another page exists without an empty
      // trailing "Load more" click. Cursor paging also survives rows being
      // deleted between requests (an OFFSET would shift and skip items).
      const hasMore = rows.length > HIGHLIGHTS_PAGE_SIZE;
      const items = hasMore ? rows.slice(0, HIGHLIGHTS_PAGE_SIZE) : rows;
      const last = items[items.length - 1];
      state.highlightsCursor = last ? `${last.createdAt}|${last.id}` : null;
      state.highlightsHasMore = hasMore;
      state.highlightsError = null;
      if (reset) {
        state.highlights = items;
      } else {
        const seen = new Set(state.highlights.map((h) => h.id));
        state.highlights = state.highlights.concat(
          items.filter((h) => !seen.has(h.id)),
        );
      }
      renderDrawer();
    } catch (e) {
      if (seq === highlightsListSeq && !e.authCancelled) {
        state.highlightsError = formatApiError(e);
        if (!reset && state.highlights.length > 0) {
          showToast(state.highlightsError);
        }
      }
    } finally {
      if (seq === highlightsListSeq) {
        state.loadingHighlights = false;
        state.highlightsLoadingMore = false;
        renderHighlights();
      }
    }
  }

  function renderHighlights() {
    const box = $("highlights-list");
    if (!box) return;
    if (state.loadingHighlights && state.highlights.length === 0) {
      box.innerHTML = renderSkeletonCards({ count: 4 });
      return;
    }
    if (state.authNeeded && state.highlights.length === 0) {
      box.innerHTML = renderStateCard({
        title: tr("pairNeededTitle"),
        description: tr("pairNeededDesc"),
        buttonId: "highlights-pair-btn",
        buttonLabel: tr("pairOpenBtn"),
        titleTag: "p",
      });
      return;
    }
    if (state.highlightsError && state.highlights.length === 0) {
      box.innerHTML = renderStateCard({
        title: tr("highlightsLoadError"),
        description: state.highlightsError,
        buttonId: "highlights-retry-btn",
        buttonLabel: tr("retry"),
        titleTag: "p",
      });
      return;
    }
    if (!state.highlights.length) {
      box.innerHTML = `<div class="empty-state">${escapeHtml(tr("highlightsEmpty"))}</div>`;
      return;
    }
    box.innerHTML = state.highlights
      .map((h) => {
        const color = escapeHtml(h.color || "yellow");
        const noteHtml =
          h.note && h.note.trim()
            ? `<p class="highlight-note">${escapeHtml(h.note.trim())}</p>`
            : "";
        const sourceParts = [];
        if (h.feedTitle) sourceParts.push(h.feedTitle);
        sourceParts.push(h.articleTitle || tr("untitled"));
        const sourceLabel = sourceParts.join(" · ");
        const timeStr = relTime(h.createdAt);
        return `<div class="highlight-card" data-article-id="${escapeHtml(h.articleId)}" data-highlight-id="${escapeHtml(h.id)}">
          <button type="button" class="highlight-card-main">
            <blockquote class="highlight-quote" data-color="${color}">${escapeHtml(h.quote || "")}</blockquote>
            ${noteHtml}
            <div class="highlight-meta">
              <span class="highlight-source">${escapeHtml(sourceLabel)}</span>
              ${timeStr ? `<span class="highlight-time">${escapeHtml(timeStr)}</span>` : ""}
            </div>
          </button>
          <div class="highlight-card-actions">
            <button type="button" class="highlight-card-btn" data-hl-action="edit" data-highlight-id="${escapeHtml(h.id)}">${escapeHtml(tr("highlightEdit"))}</button>
            <button type="button" class="highlight-card-btn is-danger" data-hl-action="delete" data-highlight-id="${escapeHtml(h.id)}">${escapeHtml(tr("highlightDelete"))}</button>
          </div>
        </div>`;
      })
      .join("");
    if (state.highlightsHasMore) {
      box.innerHTML += `<button type="button" id="highlights-load-more-btn" class="load-more-btn"${
        state.highlightsLoadingMore || state.loadingHighlights
          ? ' disabled aria-busy="true"'
          : ""
      }>${escapeHtml(tr("loadMore"))}</button>`;
    }
  }

  function bindEvents() {
    $("menu-btn").addEventListener("click", openDrawer);
    $("title-cat-btn").addEventListener("click", openDrawer);
    $("drawer-close").addEventListener("click", closeDrawer);
    $("drawer-backdrop").addEventListener("click", closeDrawer);

    // Delegated navigation and folder-collapse clicks on the drawer container.
    $("drawer-content").addEventListener("click", (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      const toggleBtn = target.closest(".nav-folder-toggle");
      if (toggleBtn) {
        e.stopPropagation();
        const fid = toggleBtn.getAttribute("data-folder-id");
        const nextCollapsed = !state.collapsedFolders[fid];
        if (nextCollapsed) {
          state.collapsedFolders[fid] = true;
        } else {
          delete state.collapsedFolders[fid];
        }
        saveCollapsedFolders();
        renderDrawer();
        return;
      }
      const highlightsBtn = target.closest('[data-nav="highlights"]');
      if (highlightsBtn) {
        openHighlights();
        return;
      }
      const briefingBtn = target.closest('[data-nav="briefing"]');
      if (briefingBtn) {
        // Wrap: the click event must not land in openBriefing's `fromHistory`
        // slot, or the history entry (and system back) is skipped.
        openBriefing();
        return;
      }
      const navBtn = target.closest(".nav-item");
      if (navBtn) {
        const kind = navBtn.getAttribute("data-kind");
        if (!kind) return;
        const rawVal = navBtn.getAttribute("data-value");
        state.query = { kind, value: rawVal ? Number(rawVal) : null };
        hideBriefing();
        hideHighlights();
        closeDrawer();
        loadArticles(true);
      }
    });

    // Delegated clicks on the article list container (cards, swipe actions, load-more, state cards).
    const articleListEl = $("article-list");
    articleListEl.addEventListener("click", async (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      // Swipe action buttons are deliberate taps, never the synthetic click
      // that follows a swipe gesture, so handle them before the guard.
      const swipeBtn = target.closest(".article-swipe-btn");
      if (swipeBtn) {
        const item = swipeBtn.closest(".article-swipe-item");
        const id = item ? Number(item.getAttribute("data-id")) : Number.NaN;
        const action = swipeBtn.getAttribute("data-swipe-action");
        if (item) closeSwipeCard(item);
        if (!Number.isNaN(id)) {
          if (action === "star") {
            toggleListArticleStar(id);
          } else if (action === "read-later") {
            toggleListArticleReadLater(id);
          }
        }
        return;
      }
      if (Date.now() < suppressListClickUntil) {
        suppressListClickUntil = 0;
        e.preventDefault();
        return;
      }
      const pairBtn = target.closest("#list-pair-btn");
      if (pairBtn) {
        const ok = await requestPairing("unauthorized");
        if (ok) {
          await loadBootstrap(false);
          await loadArticles(true);
        }
        return;
      }
      const retryBtn = target.closest("#list-retry-btn");
      if (retryBtn) {
        reconnectNow();
        return;
      }
      const moreBtn = target.closest("#load-more-btn");
      if (moreBtn) {
        loadArticles(false);
        return;
      }
      const cardActionBtn = target.closest(".article-card-actions-btn");
      if (cardActionBtn) {
        e.stopPropagation();
        const cardEl = cardActionBtn.closest(".article-card");
        const id = cardEl ? Number(cardEl.getAttribute("data-id")) : Number.NaN;
        if (!Number.isNaN(id)) {
          openArticleTriageSheet(id, cardActionBtn);
        }
        return;
      }
      const card = target.closest(".article-card");
      if (card) {
        if (openSwipeArticleId !== null) {
          closeAllSwipeCards();
          return;
        }
        const id = Number(card.getAttribute("data-id"));
        if (!Number.isNaN(id)) openArticle(id);
        return;
      }
      if (openSwipeArticleId !== null) {
        closeAllSwipeCards();
      }
    });

    // Touch gestures on the article list: horizontal card swipe triage & top pull-to-refresh.
    let listTouch = null;
    articleListEl.addEventListener(
      "touchstart",
      (e) => {
        if (e.touches.length !== 1) {
          listTouch = null;
          return;
        }
        // A new touch is user input, not a synthetic click from the last swipe.
        suppressListClickUntil = 0;
        const target = e.target;
        if (target instanceof Element && target.closest(".article-swipe-btn")) {
          listTouch = null;
          return;
        }
        const touch = e.touches[0];
        const item =
          target instanceof Element
            ? target.closest(".article-swipe-item")
            : null;
        const itemId = item ? Number(item.getAttribute("data-id")) : null;
        if (openSwipeArticleId !== null && itemId !== openSwipeArticleId) {
          closeAllSwipeCards();
          suppressListClickUntil = Date.now() + 400;
        }
        const viewportWidth = window.innerWidth || 0;
        const edgeBlocked =
          touch.clientX < SWIPE_EDGE_GUARD_PX ||
          (viewportWidth > 0 &&
            touch.clientX > viewportWidth - SWIPE_EDGE_GUARD_PX);
        listTouch = {
          startX: touch.clientX,
          startY: touch.clientY,
          item,
          startOffset:
            item && item.classList.contains("is-swiped-left")
              ? -SWIPE_LEFT_OPEN_WIDTH_PX
              : 0,
          offset:
            item && item.classList.contains("is-swiped-left")
              ? -SWIPE_LEFT_OPEN_WIDTH_PX
              : 0,
          mode: null,
          edgeBlocked,
          canPull:
            articleListEl.scrollTop <= 0 &&
            !syncInFlight &&
            ptrState === "idle" &&
            !state.authNeeded,
        };
      },
      { passive: true },
    );

    articleListEl.addEventListener(
      "touchmove",
      (e) => {
        if (!listTouch || e.touches.length !== 1) return;
        const touch = e.touches[0];
        const dx = touch.clientX - listTouch.startX;
        const dy = touch.clientY - listTouch.startY;
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);

        if (listTouch.mode === null) {
          if (absDx < SWIPE_DEADZONE_PX && absDy < SWIPE_DEADZONE_PX) {
            return;
          }
          if (
            listTouch.item &&
            !listTouch.edgeBlocked &&
            absDx >= SWIPE_DEADZONE_PX &&
            absDx > absDy * SWIPE_LOCK_RATIO
          ) {
            listTouch.mode = "swipe";
            closeAllSwipeCards(listTouch.item);
            listTouch.item.classList.add("is-swiping");
          } else if (
            listTouch.canPull &&
            articleListEl.scrollTop <= 0 &&
            dy >= SWIPE_DEADZONE_PX &&
            dy > absDx * SWIPE_LOCK_RATIO &&
            !syncInFlight
          ) {
            listTouch.mode = "pull";
            closeAllSwipeCards();
          } else {
            listTouch.mode = "scroll";
            return;
          }
        }

        if (listTouch.mode === "swipe" && listTouch.item) {
          if (e.cancelable) e.preventDefault();
          let nextOffset = listTouch.startOffset + dx;
          if (nextOffset > SWIPE_READ_THRESHOLD_PX) {
            const extra = nextOffset - SWIPE_READ_THRESHOLD_PX;
            nextOffset = Math.min(
              SWIPE_READ_MAX_PX,
              SWIPE_READ_THRESHOLD_PX + extra * 0.45,
            );
          } else if (nextOffset < -SWIPE_LEFT_OPEN_WIDTH_PX) {
            const extra = -SWIPE_LEFT_OPEN_WIDTH_PX - nextOffset;
            nextOffset = Math.max(
              -SWIPE_LEFT_MAX_PX,
              -SWIPE_LEFT_OPEN_WIDTH_PX - extra * 0.35,
            );
          }
          listTouch.offset = nextOffset;
          setSwipeCardOffset(listTouch.item, nextOffset);
        } else if (listTouch.mode === "pull") {
          if (dy <= 0 || articleListEl.scrollTop > 0) {
            updatePullRefreshUi("idle", 0);
            listTouch.mode = "scroll";
            return;
          }
          if (e.cancelable) e.preventDefault();
          const damped = Math.min(PTR_MAX_PULL_PX, Math.round(dy * 0.5));
          updatePullRefreshUi(
            damped >= PTR_THRESHOLD_PX ? "ready" : "pulling",
            damped,
          );
        }
      },
      { passive: false },
    );

    const finishListTouch = (cancelled) => {
      if (!listTouch) return;
      const gesture = listTouch;
      listTouch = null;

      if (gesture.mode === "swipe" && gesture.item) {
        gesture.item.classList.remove("is-swiping");
        suppressListClickUntil = Date.now() + 400;
        if (!cancelled && gesture.offset >= SWIPE_READ_THRESHOLD_PX) {
          const id = Number(gesture.item.getAttribute("data-id"));
          closeSwipeCard(gesture.item);
          if (!Number.isNaN(id)) {
            toggleListArticleRead(id);
          }
        } else if (
          !cancelled &&
          gesture.offset <= -SWIPE_LEFT_SNAP_THRESHOLD_PX
        ) {
          openSwipeCard(gesture.item);
        } else {
          closeSwipeCard(gesture.item);
        }
      } else if (gesture.mode === "pull") {
        suppressListClickUntil = Date.now() + 400;
        if (!cancelled && ptrState === "ready" && !syncInFlight) {
          updatePullRefreshUi("refreshing", PTR_REFRESHING_HEIGHT_PX);
          Promise.resolve(syncNow(false))
            .catch(() => {})
            .finally(() => {
              updatePullRefreshUi("idle", 0);
            });
        } else {
          updatePullRefreshUi("idle", 0);
        }
      }
    };

    articleListEl.addEventListener("touchend", () => finishListTouch(false), {
      passive: true,
    });
    articleListEl.addEventListener("touchcancel", () => finishListTouch(true), {
      passive: true,
    });
    articleListEl.addEventListener(
      "scroll",
      () => {
        if (openSwipeArticleId !== null) {
          closeAllSwipeCards();
        }
      },
      { passive: true },
    );

    $("article-list").addEventListener("keydown", (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (e.key === "Escape") {
        const openItem = articleListEl.querySelector(
          ".article-swipe-item.is-swiped-left",
        );
        if (!openItem) return;
        e.preventDefault();
        closeSwipeCard(openItem);
        const cardBody = openItem.querySelector(
          ":scope > .article-card > .article-card-body",
        );
        if (cardBody instanceof HTMLElement) cardBody.focus();
        return;
      }
      if (target.closest(".article-card-actions-btn")) return;
      if (e.key === "ArrowLeft") {
        const cardBody = target.closest(".article-card-body");
        const card = cardBody ? cardBody.closest(".article-card") : null;
        const item = card ? card.closest(".article-swipe-item") : null;
        if (!item) return;
        e.preventDefault();
        openSwipeCard(item);
        const starBtn = item.querySelector('[data-swipe-action="star"]');
        if (starBtn instanceof HTMLElement) starBtn.focus();
        return;
      }
      if (e.key === "ArrowRight") {
        const cardBody = target.closest(".article-card-body");
        const card = cardBody ? cardBody.closest(".article-card") : null;
        if (!card) return;
        e.preventDefault();
        const id = Number(card.getAttribute("data-id"));
        if (!Number.isNaN(id)) {
          toggleListArticleRead(id);
          if (cardBody instanceof HTMLElement) cardBody.focus();
        }
        return;
      }
      if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return;
      const cardBody = target.closest(".article-card-body");
      const card = cardBody ? cardBody.closest(".article-card") : null;
      if (!card) return;
      e.preventDefault();
      const id = Number(card.getAttribute("data-id"));
      if (!Number.isNaN(id)) openArticle(id);
    });

    $("unread-filter-btn").addEventListener("click", () => {
      state.unreadOnly = !state.unreadOnly;
      loadArticles(true);
    });

    $("mark-all-btn").addEventListener("click", async () => {
      if (state.search.trim()) return;
      const confirmed = await openConfirmSheet({
        title: tr("markAllTitle"),
        message: tr("markAllConfirm"),
        confirmLabel: tr("markAllConfirmBtn"),
      });
      if (!confirmed) return;
      try {
        await apiFetch("/api/articles/mark-all-read", {
          method: "POST",
          body: JSON.stringify({
            kind: state.query.kind,
            value: state.query.value,
          }),
        });
        showToast(tr("markedAllRead"));
        await syncNow(true);
      } catch (e) {
        if (!e.authCancelled) showToast(formatApiError(e));
      }
    });

    $("sync-btn").addEventListener("click", () => syncNow(false));
    $("dedup-btn").addEventListener("click", startDedup);

    $("briefing-back-btn").addEventListener("click", () => hideBriefing());
    $("highlights-back-btn").addEventListener("click", () => hideHighlights());
    $("highlights-list").addEventListener("click", async (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (target.closest("#highlights-pair-btn")) {
        const ok = await requestPairing("unauthorized");
        if (ok) {
          await loadHighlights();
        }
        return;
      }
      if (target.closest("#highlights-retry-btn")) {
        loadHighlights();
        return;
      }
      if (target.closest("#highlights-load-more-btn")) {
        loadHighlights(false);
        return;
      }
      const actionBtn = target.closest("[data-hl-action]");
      if (actionBtn) {
        e.stopPropagation();
        const action = actionBtn.getAttribute("data-hl-action");
        const hlId = Number(actionBtn.getAttribute("data-highlight-id"));
        const hl = state.highlights.find((item) => item.id === hlId);
        if (!hl) return;
        if (action === "edit") {
          openHighlightNoteSheet([hl]);
        } else if (action === "delete") {
          await confirmAndDeleteHighlight(hl);
        }
        return;
      }
      const card = target.closest(".highlight-card");
      if (!card) return;
      const articleId = Number(card.getAttribute("data-article-id"));
      if (Number.isNaN(articleId)) return;
      const rawHlId = card.getAttribute("data-highlight-id");
      const targetHighlightId =
        rawHlId !== null && rawHlId !== "" && !Number.isNaN(Number(rawHlId))
          ? Number(rawHlId)
          : null;
      jumpFromHighlightsToArticle(articleId, targetHighlightId);
    });
    $("briefing-generate").addEventListener("click", generateBriefing);
    $("briefing-scope").addEventListener("change", (e) => {
      state.briefingScope = e.target.value;
    });
    $("briefing-days")
      .querySelectorAll("button")
      .forEach((btn) => {
        btn.addEventListener("click", () => {
          state.briefingDays = Number(btn.getAttribute("data-days")) || 1;
          renderBriefingControls();
        });
      });
    // `papr://article/<id>` citations jump to the article in the mobile reader
    // while keeping the briefing on `readerNavStack` so Back returns to it.
    $("briefing-content").addEventListener("click", async (e) => {
      if (
        e.target instanceof Element &&
        e.target.closest("#briefing-pair-btn")
      ) {
        const ok = await requestPairing("unauthorized");
        if (ok) {
          await loadBriefings();
        }
        return;
      }
      if (
        e.target instanceof Element &&
        e.target.closest("#briefing-retry-btn")
      ) {
        loadBriefings();
        return;
      }
      const a = e.target.closest && e.target.closest("a[href]");
      if (!a) return;
      const href = a.getAttribute("href") || "";
      const m = /^papr:\/\/article\/(\d+)$/i.exec(href);
      if (!m) return;
      e.preventDefault();
      jumpFromBriefingToArticle(Number(m[1]));
    });
    $("dedup-cancel-btn").addEventListener("click", cancelDedup);

    let searchTimer = null;
    $("search-input").addEventListener("input", (e) => {
      state.search = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => loadArticles(true), 250);
    });

    $("back-btn").addEventListener("click", handleReaderBack);
    $("reader-return-pill").addEventListener("click", handleReaderBack);

    $("reader-prev-btn").addEventListener("click", () => goAdjacentArticle(-1));
    $("reader-next-btn").addEventListener("click", () => goAdjacentArticle(1));

    // ── Reader survives leaving the PWA ──
    // Article links open in a new tab (see the delegated click handler below),
    // so the reader normally stays mounted. When the page *does* come back
    // (bfcache restore, reload, or a tab switch), restore the reader and
    // refresh the prev/next enabled state instead of leaving the bar dead.
    window.addEventListener("pageshow", (e) => {
      if (e.persisted) restoreReader();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") restoreReader();
    });

    // System/Android back: step through `readerNavStack` or close the reader
    // rather than leaving the app. The entry is ours only when state.paprReader
    // is set; anything else is the user navigating back out of the app.
    window.addEventListener("popstate", (e) => {
      const inEntry = Boolean(e.state && e.state.paprReader);
      const inBriefing = Boolean(e.state && e.state.paprBriefing);
      const inHighlights = Boolean(e.state && e.state.paprHighlights);

      if (readerPendingBacks > 0) {
        readerPendingBacks -= 1;
        readerHistoryEntry = inEntry;
        briefingHistoryEntry = inBriefing;
        highlightsHistoryEntry = inHighlights;
        return;
      }

      const steppedForwardInReader =
        inEntry &&
        typeof e.state.paprNavDepth === "number" &&
        e.state.paprNavDepth > readerHistoryDepth;
      if (
        state.readerNavStack.length > 0 &&
        $("reader-view").classList.contains("active") &&
        !steppedForwardInReader
      ) {
        stepBackReader(true);
        readerHistoryEntry = inEntry;
        briefingHistoryEntry = inBriefing;
        highlightsHistoryEntry = inHighlights;
        return;
      }

      const forwardId = inEntry ? Number(e.state.paprReader) : null;
      const showingId = state.currentArticle ? state.currentArticle.id : null;
      if (
        steppedForwardInReader &&
        forwardId != null &&
        forwardId !== showingId
      ) {
        // Browser forward onto a later reader entry: keep what is on screen as
        // the next back frame, then show the forward target.
        if (state.currentArticle) {
          const cur = state.currentArticle;
          pushReaderNavFrame({
            type: "article",
            articleId: cur.id,
            title: (cur.title || "").trim() || tr("untitled"),
            scrollTop: $("reader-scroll").scrollTop || 0,
            isMergedDigest: cur.articleKind === "ai_merged",
          });
        } else if (state.briefingOpen) {
          const activeBriefing =
            state.briefings.find((b) => b.id === state.briefingId) || null;
          pushReaderNavFrame({
            type: "briefing",
            title:
              (activeBriefing &&
                activeBriefing.title &&
                activeBriefing.title.trim()) ||
              tr("briefing"),
            scrollTop: $("briefing-content").scrollTop || 0,
          });
        } else if (state.highlightsOpen) {
          const listEl = $("highlights-list");
          pushReaderNavFrame({
            type: "highlights",
            title: tr("highlights"),
            scrollTop: listEl ? listEl.scrollTop || 0 : 0,
          });
        }
        if (state.briefingOpen) hideBriefing(true);
        if (state.highlightsOpen) hideHighlights(true);
        readerHistoryEntry = true;
        readerEntryPushed = true;
        readerHistoryDepth = Math.max(
          readerHistoryDepth + 1,
          typeof e.state.paprNavDepth === "number" ? e.state.paprNavDepth : 1,
        );
        briefingHistoryEntry = inBriefing;
        highlightsHistoryEntry = inHighlights;
        openArticle(forwardId, { preserveStack: true, historyMode: "none" });
        return;
      }

      const droppedBriefingEntry = briefingBackPending;
      briefingBackPending = false;
      const pendingNav = briefingPendingNav;
      briefingPendingNav = null;
      const droppedHighlightsEntry = highlightsBackPending;
      highlightsBackPending = false;
      const pendingHlNav = highlightsPendingNav;
      highlightsPendingNav = null;
      const wasOurs = readerHistoryEntry;
      readerHistoryEntry = inEntry;
      // Same pattern for the briefing view.
      const wasBriefing = briefingHistoryEntry;
      briefingHistoryEntry = inBriefing;
      if (inBriefing) {
        openBriefing(true);
      } else if (wasBriefing) {
        hideBriefing(true);
      }
      // Same pattern for the highlights view.
      const wasHighlights = highlightsHistoryEntry;
      highlightsHistoryEntry = inHighlights;
      if (inHighlights) {
        openHighlights(true);
      } else if (wasHighlights) {
        hideHighlights(true);
      }
      // Back/forward onto our entry (e.g. forward after closing) reopens the
      // reader; leaving it closes the reader instead of the app.
      if (inEntry) {
        const entryId = Number(e.state.paprReader);
        const currentId = state.currentArticle ? state.currentArticle.id : null;
        if (entryId !== currentId) {
          openArticle(entryId, { preserveStack: true, historyMode: "none" });
        } else {
          restoreReader();
        }
      }
      // Close whenever our entry was left, not only when the view is already
      // showing: a restore fired above is still awaiting its article fetch, and
      // that fetch would otherwise pass the openSeq check and reopen the
      // reader after the user backed out of it.
      else if (wasOurs) closeReader(true);
      if (droppedBriefingEntry && pendingNav) pendingNav();
      if (droppedHighlightsEntry && pendingHlNav) pendingHlNav();
    });

    // Never navigate the PWA away on an article link: in-app `papr://article/<id>`
    // citations (in article bodies, merged digests, and AI summaries) push onto
    // `readerNavStack` and open directly in the reader, while http(s) links open
    // in a new tab.
    $("reader-article").addEventListener("click", (e) => {
      const target = e.target;
      if (target && target.closest) {
        const playBtn = target.closest(".podcast-play-btn");
        if (playBtn) {
          togglePodcastPlay(state.currentArticle);
          return;
        }
        const seekBtn = target.closest(".podcast-seek-btn[data-seek-delta]");
        if (seekBtn) {
          const delta = Number(seekBtn.getAttribute("data-seek-delta"));
          if (Number.isFinite(delta)) {
            seekPodcastBy(delta, state.currentArticle);
          }
          return;
        }
        const speedBtn = target.closest(".podcast-speed-btn");
        if (speedBtn) {
          cyclePodcastRate();
          return;
        }
        const retryBtn = target.closest(".podcast-retry-btn");
        if (retryBtn && state.currentArticle) {
          const track = buildPodcastTrack(state.currentArticle);
          if (track) {
            loadPodcastTrack(track, { autoplay: true, forceReload: true });
          }
          return;
        }
        const tabBtn = target.closest(".podcast-study-tab[data-podcast-tab]");
        if (tabBtn) {
          const nextTab = tabBtn.getAttribute("data-podcast-tab");
          if (nextTab && nextTab !== state.podcastTab) {
            switchPodcastStudyTab(nextTab);
          }
          return;
        }
        const tsPill = target.closest(".podcast-ts-pill[data-podcast-start]");
        if (tsPill) {
          const secs = Number(tsPill.getAttribute("data-podcast-start"));
          if (Number.isFinite(secs)) {
            seekPodcastTo(secs, state.currentArticle);
          }
          return;
        }
      }

      if (target instanceof Element) {
        const hlMark = target.closest("mark.papr-hl");
        if (hlMark) {
          const activeSel =
            typeof window.getSelection === "function"
              ? window.getSelection()
              : null;
          const hasTextSelection = Boolean(
            activeSel &&
              !activeSel.isCollapsed &&
              String(activeSel).trim().length > 0,
          );
          if (!hasTextSelection && openHighlightNoteForMark(hlMark, e)) {
            return;
          }
        }
        const unavailableBtn = target.closest("[data-unavailable-source]");
        if (unavailableBtn) {
          e.preventDefault();
          showToast(tr("sourceUnavailable"));
          return;
        }
      }
      const a = e.target.closest && e.target.closest("a[href]");
      if (!a) return;
      const href = (a.getAttribute("href") || "").trim();
      const paprMatch = /^papr:\/\/article\/(\d+)$/i.exec(href);
      if (paprMatch) {
        e.preventDefault();
        handleReaderCitationJump(Number(paprMatch[1]), a);
        return;
      }
      if (!/^https?:\/\//i.test(href)) return;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    });

    function openHighlightNoteForMark(hlMark, e) {
      const ids = hlMark.dataset.hlIds
        ? hlMark.dataset.hlIds
            .split(",")
            .map((s) => Number(s))
            .filter((n) => !Number.isNaN(n))
        : [Number(hlMark.dataset.hlId)].filter((n) => !Number.isNaN(n));
      const matched = state.articleHighlights.filter((h) => ids.includes(h.id));
      if (matched.length > 0) {
        if (e) {
          e.preventDefault();
          e.stopPropagation();
        }
        openHighlightNoteSheet(matched);
        return true;
      }
      return false;
    }

    $("reader-article").addEventListener("keydown", (e) => {
      const target = e.target;
      if (!(target instanceof Element)) return;

      const tabBtn = target.closest(".podcast-study-tab[data-podcast-tab]");
      if (tabBtn) {
        const tabList = tabBtn.closest(".podcast-study-tabs");
        if (tabList) {
          const tabs = Array.from(
            tabList.querySelectorAll(".podcast-study-tab[data-podcast-tab]"),
          );
          if (
            handleRovingKeydown(
              e,
              tabs,
              (nextBtn) => {
                const nextTab = nextBtn.getAttribute("data-podcast-tab");
                if (nextTab && nextTab !== state.podcastTab) {
                  switchPodcastStudyTab(nextTab);
                }
              },
              { vertical: false, homeEnd: true },
            )
          ) {
            return;
          }
        }
      }

      if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
        const hlMark = target.closest("mark.papr-hl");
        if (hlMark) {
          openHighlightNoteForMark(hlMark, e);
        }
      }
    });

    function isPodcastScrubberTarget(target) {
      return Boolean(
        target &&
          target.classList &&
          target.classList.contains("podcast-scrubber"),
      );
    }

    function endPodcastScrub() {
      if (!podcastState.isScrubbing) return;
      podcastState.isScrubbing = false;
    }

    $("reader-article").addEventListener(
      "pointerdown",
      (e) => {
        if (isPodcastScrubberTarget(e.target)) {
          podcastState.isScrubbing = true;
        }
      },
      { passive: true },
    );

    $("reader-article").addEventListener(
      "touchstart",
      (e) => {
        if (isPodcastScrubberTarget(e.target)) {
          podcastState.isScrubbing = true;
        }
      },
      { passive: true },
    );

    window.addEventListener("pointerup", endPodcastScrub, { passive: true });
    window.addEventListener("pointercancel", endPodcastScrub, {
      passive: true,
    });
    window.addEventListener("touchend", endPodcastScrub, { passive: true });
    window.addEventListener("touchcancel", endPodcastScrub, { passive: true });

    $("reader-article").addEventListener("input", (e) => {
      const scrubber = isPodcastScrubberTarget(e.target) ? e.target : null;
      if (!scrubber) return;
      podcastState.isScrubbing = true;
      const val = Number(scrubber.value);
      const max = Number(scrubber.max) || 0;
      const pct = max > 0 ? Math.min(100, Math.max(0, (val / max) * 100)) : 0;
      scrubber.style.setProperty("--progress", `${pct.toFixed(1)}%`);
      const card = $("podcast-inline-player");
      if (card) {
        const elapsedEl = card.querySelector(".podcast-time-elapsed");
        if (elapsedEl) elapsedEl.textContent = formatClock(val);
        const remEl = card.querySelector(".podcast-time-remaining");
        if (remEl && max > 0) {
          remEl.textContent = `-${formatClock(Math.max(0, max - val))}`;
        }
      }
    });

    $("reader-article").addEventListener("change", (e) => {
      const scrubber = isPodcastScrubberTarget(e.target) ? e.target : null;
      if (!scrubber) return;
      podcastState.isScrubbing = false;
      const val = Number(scrubber.value);
      if (Number.isFinite(val)) {
        seekPodcastTo(val, state.currentArticle);
      }
      updateInlinePodcastPlayerUi();
    });

    $("reader-scroll").addEventListener("scroll", updateReaderScrollUi, {
      passive: true,
    });
    $("reader-back-to-top").addEventListener("click", () => {
      const reduceMotion =
        window.matchMedia &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      $("reader-scroll").scrollTo({
        top: 0,
        behavior: reduceMotion ? "auto" : "smooth",
      });
    });

    // Horizontal swipe in the reading area mirrors the side shortcuts:
    // swipe right → previous, swipe left → next. Only a decisive horizontal
    // gesture fires (|dx| ≥ 64px and at least twice |dy|), so vertical
    // scrolling and text selection are untouched. A gesture starting inside
    // horizontally scrollable content (a wide code block) pans that element
    // instead of paging — it is excluded at touchstart, when the hit target
    // is still known.
    let navTouch = null;
    $("reader-scroll").addEventListener(
      "touchstart",
      (e) => {
        if (e.touches.length !== 1) {
          navTouch = null;
          return;
        }
        if (
          e.target instanceof Element &&
          e.target.closest('input[type="range"], .podcast-scrubber')
        ) {
          navTouch = null;
          return;
        }
        const touch = e.touches[0];
        const viewportWidth = window.innerWidth || 0;
        if (
          touch.clientX < SWIPE_EDGE_GUARD_PX ||
          (viewportWidth > 0 &&
            touch.clientX > viewportWidth - SWIPE_EDGE_GUARD_PX)
        ) {
          navTouch = null;
          return;
        }
        navTouch = {
          x: touch.clientX,
          y: touch.clientY,
          inHScroller: hasHorizontalOverflow(e.target),
        };
      },
      { passive: true },
    );
    $("reader-scroll").addEventListener(
      "touchcancel",
      () => {
        navTouch = null;
      },
      { passive: true },
    );
    $("reader-scroll").addEventListener(
      "touchend",
      (e) => {
        if (!navTouch || navTouch.inHScroller) {
          navTouch = null;
          return;
        }
        const dx = e.changedTouches[0].clientX - navTouch.x;
        const dy = e.changedTouches[0].clientY - navTouch.y;
        navTouch = null;
        const selection =
          typeof window.getSelection === "function"
            ? window.getSelection()
            : null;
        if (selection && String(selection).trim().length > 0) {
          return;
        }
        if (Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 2) return;
        goAdjacentArticle(dx > 0 ? -1 : 1);
      },
      { passive: true },
    );

    $("reader-read-btn").addEventListener("click", async () => {
      const a = state.currentArticle;
      if (!a) return;
      const targetId = a.id;
      const prev = Boolean(a.isRead);
      const next = !prev;
      await runOptimisticArticleMutation({
        articleId: targetId,
        seqKey: "read",
        endpoint: `/api/articles/${targetId}/read`,
        body: { read: next },
        onOptimistic: () => {
          patchLocalArticle(targetId, { isRead: next });
          updateReaderBarLabels();
        },
        onRollback: () => {
          patchLocalArticle(targetId, { isRead: prev });
          if (state.currentArticle && state.currentArticle.id === targetId)
            updateReaderBarLabels();
        },
      });
    });

    $("reader-fulltext-btn").addEventListener("click", async () => {
      const a = state.currentArticle;
      if (!a) return;
      const targetId = a.id;
      if (fulltextInFlightId === targetId) return;
      const seq = ++fulltextSeq;
      fulltextInFlightId = targetId;
      const btn = $("reader-fulltext-btn");
      btn.classList.add("spinning");
      try {
        const res = await apiFetch(`/api/articles/${targetId}/fulltext`, {
          method: "POST",
          timeoutMs: LONG_TIMEOUT_MS,
        });
        if (
          seq !== fulltextSeq ||
          !state.currentArticle ||
          state.currentArticle.id !== targetId
        )
          return;
        state.currentArticle.extractedHtml = res.html;
        state.translationMode = "original";
        renderReader();
        showToast(tr("fulltextDone"));
      } catch (e) {
        if (
          seq === fulltextSeq &&
          state.currentArticle &&
          state.currentArticle.id === targetId &&
          !e.authCancelled
        ) {
          showToast(formatApiError(e));
        }
      } finally {
        if (seq === fulltextSeq) {
          fulltextInFlightId = null;
          btn.classList.remove("spinning");
        }
      }
    });

    $("btn-translate").addEventListener("click", async () => {
      const a = state.currentArticle;
      if (!a || state.translating) return;
      const targetId = a.id;
      if (a.translatedHtml && hasTranslatedBlocks(a)) {
        state.translationMode =
          state.translationMode === "original"
            ? "bilingual"
            : state.translationMode === "bilingual"
              ? "translation"
              : "original";
        renderReader();
        return;
      }
      // A legacy cached translation has no block index; ask for a forced
      // retranslation so bilingual mode can interleave its paragraphs. First
      // translations (translatedHtml null) simply translate normally.
      const upgradeLegacy = Boolean(a.translatedHtml);
      state.translating = true;
      updateReaderBarLabels();
      let didUpdateContent = false;
      try {
        const res = await apiFetch(`/api/articles/${targetId}/translate`, {
          method: "POST",
          timeoutMs: LONG_TIMEOUT_MS,
          body: JSON.stringify({
            lang: state.translateTargetLang,
            engine: state.translateEngine,
            ...(upgradeLegacy ? { force: true } : {}),
          }),
        });
        if (!state.currentArticle || state.currentArticle.id !== targetId)
          return;
        state.currentArticle.translatedHtml = res.translatedHtml;
        state.currentArticle.translatedTitle = res.translatedTitle;
        state.currentArticle.translatedLang = res.translatedLang;
        state.currentArticle.translatedBlocks = Array.isArray(
          res.translatedBlocks,
        )
          ? res.translatedBlocks
          : [];
        state.translationMode = hasTranslatedBlocks(state.currentArticle)
          ? "bilingual"
          : "translation";
        didUpdateContent = true;
      } catch (e) {
        if (
          state.currentArticle &&
          state.currentArticle.id === targetId &&
          !e.authCancelled
        ) {
          showToast(formatApiError(e));
        }
      } finally {
        if (state.currentArticle && state.currentArticle.id === targetId) {
          state.translating = false;
          if (didUpdateContent) {
            renderReader();
          } else {
            updateReaderBarLabels();
          }
        }
      }
    });

    $("btn-summarize").addEventListener("click", async () => {
      const a = state.currentArticle;
      if (!a || state.summarizing) return;
      const targetId = a.id;
      if (a.aiSummary && a.aiSummary.trim()) {
        $("reader-scroll").scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      state.summarizing = true;
      updateReaderBarLabels();
      let didUpdateSummary = false;
      try {
        const res = await apiFetch(`/api/articles/${targetId}/summarize`, {
          method: "POST",
          timeoutMs: LONG_TIMEOUT_MS,
        });
        if (!state.currentArticle || state.currentArticle.id !== targetId)
          return;
        state.currentArticle.aiSummary = res.summary;
        didUpdateSummary = true;
        $("reader-scroll").scrollTo({ top: 0, behavior: "smooth" });
      } catch (e) {
        if (
          state.currentArticle &&
          state.currentArticle.id === targetId &&
          !e.authCancelled
        ) {
          showToast(formatApiError(e));
        }
      } finally {
        if (state.currentArticle && state.currentArticle.id === targetId) {
          state.summarizing = false;
          if (didUpdateSummary) {
            renderReader();
          } else {
            updateReaderBarLabels();
          }
        }
      }
    });

    $("btn-star").addEventListener("click", async () => {
      const a = state.currentArticle;
      if (!a) return;
      const targetId = a.id;
      const prev = Boolean(a.isStarred);
      const next = !prev;
      await runOptimisticArticleMutation({
        articleId: targetId,
        seqKey: "starred",
        endpoint: `/api/articles/${targetId}/starred`,
        body: { starred: next },
        onOptimistic: () => {
          patchLocalArticle(targetId, { isStarred: next });
          updateReaderBarLabels();
        },
        onRollback: () => {
          patchLocalArticle(targetId, { isStarred: prev });
          if (state.currentArticle && state.currentArticle.id === targetId)
            updateReaderBarLabels();
        },
      });
    });

    $("btn-more").addEventListener("click", openMoreSheet);
    $("reader-typo-btn").addEventListener("click", openTypographySheet);
    $("typo-close-btn").addEventListener("click", closeAllSheets);
    $("typo-reset-btn").addEventListener("click", resetMobileTypography);
    document.querySelectorAll("#typo-font-pills .typo-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.font)
          updateMobileTypography({ readerFont: btn.dataset.font });
      });
    });
    $("typo-font-pills").addEventListener("keydown", (e) => {
      const pills = Array.from(
        document.querySelectorAll("#typo-font-pills .typo-pill"),
      );
      handleRovingKeydown(
        e,
        pills,
        (nextBtn) => {
          if (nextBtn.dataset.font) {
            updateMobileTypography({ readerFont: nextBtn.dataset.font });
          }
        },
        { vertical: true, homeEnd: true },
      );
    });
    document.querySelectorAll("#typo-align-pills .typo-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.align)
          updateMobileTypography({ readerAlign: btn.dataset.align });
      });
    });
    $("typo-align-pills").addEventListener("keydown", (e) => {
      const pills = Array.from(
        document.querySelectorAll("#typo-align-pills .typo-pill"),
      );
      handleRovingKeydown(
        e,
        pills,
        (nextBtn) => {
          if (nextBtn.dataset.align) {
            updateMobileTypography({ readerAlign: nextBtn.dataset.align });
          }
        },
        { vertical: true, homeEnd: true },
      );
    });
    $("typo-size-range").addEventListener("input", (e) => {
      updateMobileTypography({ readerSize: Number(e.target.value) });
    });
    $("typo-leading-range").addEventListener("input", (e) => {
      updateMobileTypography({ readerLeading: Number(e.target.value) });
    });
    $("typo-gap-range").addEventListener("input", (e) => {
      updateMobileTypography({ readerParagraphGap: Number(e.target.value) });
    });
    $("sheet-backdrop").addEventListener("click", closeAllSheets);
    $("more-sheet-cancel").addEventListener("click", closeAllSheets);
    $("sheet-cancel").addEventListener("click", closeAllSheets);
    if ($("triage-sheet-cancel")) {
      $("triage-sheet-cancel").addEventListener("click", closeAllSheets);
    }
    if ($("hl-note-sheet-close")) {
      $("hl-note-sheet-close").addEventListener("click", closeAllSheets);
    }
    if ($("hl-note-sheet-body")) {
      $("hl-note-sheet-body").addEventListener("click", async (e) => {
        const target = e.target;
        if (!(target instanceof Element)) return;
        const tabBtn = target.closest("[data-hl-tab-index]");
        if (tabBtn) {
          const idx = Number(tabBtn.getAttribute("data-hl-tab-index"));
          if (
            !Number.isNaN(idx) &&
            idx >= 0 &&
            idx < hlSheetState.highlights.length &&
            idx !== hlSheetState.activeIndex
          ) {
            hlSheetState.activeIndex = idx;
            const nextHl = hlSheetState.highlights[idx];
            hlSheetState.draftColor = normalizeHighlightColor(nextHl.color);
            hlSheetState.draftNote =
              typeof nextHl.note === "string" ? nextHl.note : "";
            renderHighlightNoteSheetBody();
            const activeTab = $("hl-note-sheet-body")?.querySelector(
              `[data-hl-tab-index="${idx}"]`,
            );
            if (activeTab instanceof HTMLElement) activeTab.focus();
          }
          return;
        }
        const dot = target.closest("[data-sheet-color]");
        if (dot) {
          const nextColor = normalizeHighlightColor(
            dot.getAttribute("data-sheet-color"),
          );
          hlSheetState.draftColor = nextColor;
          const body = $("hl-note-sheet-body");
          if (body) {
            const dots = Array.from(
              body.querySelectorAll("[data-sheet-color]"),
            );
            dots.forEach((btn) => {
              const active = btn.getAttribute("data-sheet-color") === nextColor;
              btn.classList.toggle("active", active);
              btn.setAttribute("aria-checked", active ? "true" : "false");
            });
            syncRovingTabindex(dots, dot);
            const quoteEl = body.querySelector(".hl-note-quote");
            if (quoteEl) quoteEl.setAttribute("data-color", nextColor);
          }
          return;
        }
        if (target.closest("#hl-note-save-btn")) {
          await saveActiveHighlightNote();
          return;
        }
        if (target.closest("#hl-note-delete-btn")) {
          const current =
            hlSheetState.highlights[hlSheetState.activeIndex] ||
            hlSheetState.highlights[0];
          await confirmAndDeleteHighlight(current, {
            closeSheetOnSuccess: true,
          });
        }
      });
      $("hl-note-sheet-body").addEventListener("input", (e) => {
        if (e.target && e.target.id === "hl-note-textarea") {
          hlSheetState.draftNote = e.target.value;
        }
      });
    }

    const hlSelBar = $("hl-selection-bar");
    if (hlSelBar) {
      const selColorsEl = $("hl-selection-colors");
      if (selColorsEl) {
        bindRovingRadioGroup(
          selColorsEl,
          ".hl-color-dot[data-color]",
          (nextDot) => {
            const picked = normalizeHighlightColor(
              nextDot.getAttribute("data-color"),
            );
            state.lastHighlightColor = picked;
            syncSelectionBarActiveColor();
          },
        );
      }
      hlSelBar.addEventListener("mousedown", (e) => {
        e.preventDefault();
      });
      hlSelBar.addEventListener("pointerdown", (e) => {
        e.preventDefault();
      });
      hlSelBar.addEventListener("click", async (e) => {
        const target = e.target;
        if (!(target instanceof Element)) return;
        const dot = target.closest(".hl-color-dot[data-color]");
        if (dot) {
          const picked = normalizeHighlightColor(
            dot.getAttribute("data-color"),
          );
          await createHighlightFromSelection(picked, { openNote: false });
          return;
        }
        if (target.closest("#hl-sel-highlight-btn")) {
          await createHighlightFromSelection(state.lastHighlightColor, {
            openNote: false,
          });
          return;
        }
        if (target.closest("#hl-sel-note-btn")) {
          await createHighlightFromSelection(state.lastHighlightColor, {
            openNote: true,
          });
        }
      });
    }

    document.addEventListener("selectionchange", () => {
      scheduleSelectionCheck(140);
    });
    $("reader-article").addEventListener("pointerup", () => {
      scheduleSelectionCheck(20);
    });
    $("reader-article").addEventListener("touchend", () => {
      scheduleSelectionCheck(60);
    });
    $("reader-scroll").addEventListener(
      "scroll",
      () => {
        if (
          $("hl-selection-bar") &&
          !$("hl-selection-bar").classList.contains("hidden")
        ) {
          hideSelectionBar();
        }
      },
      { passive: true },
    );
    if ($("reader-hl-fallback-close")) {
      $("reader-hl-fallback-close").addEventListener(
        "click",
        hideHighlightFallback,
      );
    }
    if ($("reader-hl-fallback-original")) {
      $("reader-hl-fallback-original").addEventListener("click", () => {
        const targetId = state.unmatchedHighlightId;
        state.translationMode = "original";
        renderReader();
        const contentEl = $("reader-article").querySelector(".reader-content");
        const match =
          targetId != null && contentEl
            ? findHighlightMark(contentEl, targetId)
            : null;
        if (match) {
          hideHighlightFallback();
          scrollAndPulseHighlightMark(match);
          updateReaderScrollUi();
        } else {
          updateHighlightFallbackAction();
        }
      });
    }
    document.addEventListener("keydown", (e) => {
      if (e.key === "Tab") {
        trapOverlayFocus(e);
        return;
      }
      if (e.key !== "Escape") return;
      if (!$("pair-sheet").classList.contains("hidden")) {
        e.preventDefault();
        closePairSheet(false);
      } else if (!$("confirm-sheet").classList.contains("hidden")) {
        e.preventDefault();
        closeConfirmSheet(false);
      } else if (
        SHEET_GROUP_IDS.some(
          (id) => $(id) && !$(id).classList.contains("hidden"),
        )
      ) {
        e.preventDefault();
        closeAllSheets();
      } else if (
        $("hl-selection-bar") &&
        !$("hl-selection-bar").classList.contains("hidden")
      ) {
        e.preventDefault();
        hideSelectionBar();
      } else if ($("drawer").classList.contains("open")) {
        e.preventDefault();
        closeDrawer();
      }
    });

    $("confirm-backdrop").addEventListener("click", () =>
      closeConfirmSheet(false),
    );
    $("confirm-cancel").addEventListener("click", () =>
      closeConfirmSheet(false),
    );
    $("confirm-ok").addEventListener("click", () => closeConfirmSheet(true));

    $("pair-form").addEventListener("submit", submitPairForm);
    $("pair-backdrop").addEventListener("click", () => closePairSheet(false));
    $("pair-cancel").addEventListener("click", () => closePairSheet(false));

    document.querySelectorAll(".connection-retry-btn").forEach((btn) => {
      btn.addEventListener("click", () => reconnectNow());
    });
    const offlineCachedBtn = $("list-offline-cached-btn");
    if (offlineCachedBtn) {
      offlineCachedBtn.addEventListener("click", () => {
        state.query = { kind: "offlineCache", value: null };
        hideBriefing();
        hideHighlights();
        renderDrawer();
        loadArticles(true);
      });
    }

    window.addEventListener("offline", () => {
      setConnectionState("offline");
    });
    window.addEventListener("online", () => {
      if (state.connection !== "online") {
        reconnectNow();
      }
    });
    // Sync with PC when returning to app/tab or periodically while visible.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && !state.authNeeded) {
        if (state.connection === "offline") {
          reconnectNow();
          return;
        }
        if (Date.now() - lastSyncAt < VISIBILITY_SYNC_COOLDOWN_MS) return;
        syncNow(true, true);
      }
    });
    setInterval(() => {
      if (document.visibilityState !== "visible" || state.authNeeded) return;
      if (state.connection === "offline") {
        reconnectNow();
      } else if (!state.currentArticle) {
        syncNow(true, true);
      }
    }, 15000);
  }

  async function init() {
    updateStaticLabels();
    applyTypography();
    bindEvents();

    const urlParams = new URLSearchParams(window.location.search);
    // Stable link (`/#token=...`): lets an installed PWA authenticate
    // permanently, then strips the credential from the address bar so it never
    // sits in history or gets shared by a copy of the URL. The token rides in
    // the fragment because that is never sent to the server, and the `?token=`
    // form of older links is still accepted.
    const hashParams = new URLSearchParams(
      window.location.hash.replace(/^#/, ""),
    );
    const urlToken = hashParams.get("token") || urlParams.get("token");
    let hadToken = false;
    if (urlToken && urlToken.trim()) {
      setToken(urlToken.trim());
      hadToken = true;
    }

    let pairFailureReason = null;
    const pairCode = urlParams.get("pair");
    if (pairCode && pairCode.trim()) {
      try {
        const res = await fetchWithTimeout(
          "/api/pair",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code: pairCode.trim() }),
          },
          DEFAULT_TIMEOUT_MS,
        );
        setConnectionState("online");
        if (res.ok) {
          const data = await res.json();
          if (data && data.token) setToken(data.token);
        } else {
          pairFailureReason = "expired";
        }
      } catch (err) {
        if (err && err.isNetwork) {
          setConnectionState("offline");
        } else {
          pairFailureReason = "expired";
        }
      }
      window.history.replaceState(null, "", window.location.pathname);
    } else if (hadToken) {
      window.history.replaceState(null, "", window.location.pathname);
      await fetchWithTimeout(
        "/api/auth",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${getToken()}`,
          },
          body: "{}",
        },
        DEFAULT_TIMEOUT_MS,
      ).catch((err) => {
        if (err && err.isNetwork) setConnectionState("offline");
      });
    } else if (getToken()) {
      // Refresh HttpOnly cookie for <img> requests on session restore
      await fetchWithTimeout(
        "/api/auth",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${getToken()}`,
          },
          body: "{}",
        },
        DEFAULT_TIMEOUT_MS,
      ).catch((err) => {
        if (err && err.isNetwork) setConnectionState("offline");
      });
    }

    if (pairFailureReason === "expired") {
      const paired = await requestPairing("expired");
      if (!paired) {
        state.authNeeded = true;
        renderArticleList();
        return;
      }
    }

    // No service worker: the LAN server is plain HTTP, and browsers only
    // install SWs on secure origins. "Add to Home Screen" still gives the
    // standalone UI from the manifest.
    await refreshCachedArticleIds();
    await loadBootstrap(false);
    if (state.authNeeded) {
      renderArticleList();
      return;
    }
    await loadArticles(true);
    lastSyncAt = Date.now();
    // A reload while reading leaves history.state naming the article; reopen
    // it now that the list (and the API token) are ready.
    restoreReader();
    // Same for an open briefing or highlights view: reopen without pushing a new entry.
    if (briefingHistoryEntry) openBriefing(true);
    if (highlightsHistoryEntry) openHighlights(true);
    // Same for a dedup run started before the reload: pick the poll back up.
    try {
      const runId = sessionStorage.getItem(DEDUP_RUN_KEY);
      if (runId) {
        state.dedupRunId = runId;
        pollDedup(runId);
      }
    } catch {}
  }

  function initScrollActivity() {
    const timers = new WeakMap();
    document.addEventListener(
      "scroll",
      (event) => {
        const el =
          event.target instanceof Element
            ? event.target
            : event.target === document
              ? document.scrollingElement
              : null;
        if (!el) return;
        el.classList.add("is-scrolling");
        const prev = timers.get(el);
        if (prev !== undefined) clearTimeout(prev);
        timers.set(
          el,
          setTimeout(() => {
            el.classList.remove("is-scrolling");
            timers.delete(el);
          }, 900),
        );
      },
      { capture: true, passive: true },
    );
  }

  initScrollActivity();
  initPodcastAudioController();
  init();
})();
