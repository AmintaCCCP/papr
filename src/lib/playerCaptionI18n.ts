export interface PlayerCaptionCopy {
  stripAriaLabel: string;
  toggleLabel: string;
  toggleShowTitle: string;
  toggleHideTitle: string;
  toggleNoTranscriptTitle: string;
  toggleLoadingTitle: string;
  toggleShortLabel: string;
  replayCurrentAria: (text: string) => string;
  jumpNextAria: (text: string) => string;
  upcomingPrefix: string;
}

type Lang = "zh" | "en" | "ja";

function resolveLang(language?: string): Lang {
  const normalized = (language ?? "en").toLowerCase();
  if (normalized.startsWith("zh")) return "zh";
  if (normalized.startsWith("ja")) return "ja";
  return "en";
}

const DICT: Record<Lang, PlayerCaptionCopy> = {
  zh: {
    stripAriaLabel: "播客实时字幕",
    toggleLabel: "播客字幕",
    toggleShowTitle: "显示随行字幕",
    toggleHideTitle: "隐藏随行字幕",
    toggleNoTranscriptTitle: "当前单集暂无可用字幕",
    toggleLoadingTitle: "正在加载单集字幕…",
    toggleShortLabel: "字幕",
    replayCurrentAria: (text) => `点击重听当前句：${text}`,
    jumpNextAria: (text) => `点击跳转下一句：${text}`,
    upcomingPrefix: "下一句",
  },
  en: {
    stripAriaLabel: "Live podcast captions",
    toggleLabel: "Podcast captions",
    toggleShowTitle: "Show live captions",
    toggleHideTitle: "Hide live captions",
    toggleNoTranscriptTitle: "No transcript available for this episode",
    toggleLoadingTitle: "Loading episode transcript…",
    toggleShortLabel: "CC",
    replayCurrentAria: (text) => `Replay current line: ${text}`,
    jumpNextAria: (text) => `Jump to next line: ${text}`,
    upcomingPrefix: "Next",
  },
  ja: {
    stripAriaLabel: "ポッドキャストリアルタイム字幕",
    toggleLabel: "ポッドキャスト字幕",
    toggleShowTitle: "リアルタイム字幕を表示",
    toggleHideTitle: "リアルタイム字幕を非表示",
    toggleNoTranscriptTitle: "このエピソードには利用可能な字幕がありません",
    toggleLoadingTitle: "字幕を読み込み中…",
    toggleShortLabel: "字幕",
    replayCurrentAria: (text) => `現在のフレーズを聞き直す：${text}`,
    jumpNextAria: (text) => `次のフレーズへ移動：${text}`,
    upcomingPrefix: "次へ",
  },
};

export function getPlayerCaptionCopy(language?: string): PlayerCaptionCopy {
  return DICT[resolveLang(language)];
}
