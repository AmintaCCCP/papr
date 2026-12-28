import type { AiContextRef } from "../types";

export interface QaPair {
  question: string;
  answer: string;
}

export interface AiChatActionCopy {
  saveNote: string;
  multiSelect: string;
  exitMultiSelect: string;
  copy: string;
  copied: string;
  retry: string;
  reedit: string;
  stoppedBadge: string;
  thinkSummary: string;
  thinkingSummary: string;
  selectedCount: (count: number) => string;
  mergeSaveNote: string;
  saveEachNote: string;
  exportObsidian: string;
  cancel: string;
  selectMessageAria: (index: number) => string;
  noteSavedToast: string;
  notesSavedToast: (count: number) => string;
  mergedNoteSavedToast: string;
  noArticleToast: string;
  obsidianSavedToast: string;
  obsidianMissingVaultFallbackToast: string;
  obsidianMissingVaultHintToast: string;
  copyFailedToast: string;
  selectAtLeastOneToast: string;
  mergedNoteTitlePrefix: string;
}

export function pickLocaleCopy(language: string | undefined): AiChatActionCopy {
  const lang = (language ?? "en").toLowerCase();
  if (lang.startsWith("zh")) {
    return {
      saveNote: "存笔记",
      multiSelect: "多选",
      exitMultiSelect: "退出多选",
      copy: "复制",
      copied: "已复制",
      retry: "重新回答",
      reedit: "放回编辑",
      stoppedBadge: "已停止生成",
      thinkSummary: "思考过程",
      thinkingSummary: "正在思考…",
      selectedCount: (count) => `已选 ${count} 条`,
      mergeSaveNote: "合并存为笔记",
      saveEachNote: "逐条存笔记",
      exportObsidian: "导出到 Obsidian",
      cancel: "取消",
      selectMessageAria: (index) => `选择第 ${index + 1} 条回答`,
      noteSavedToast: "已存入文章笔记",
      notesSavedToast: (count) => `已逐条存入 ${count} 条文章笔记`,
      mergedNoteSavedToast: "已合并存入文章笔记",
      noArticleToast:
        "当前会话未关联文章，可使用「导出到 Obsidian」或顶栏 Markdown 导出",
      obsidianSavedToast: "已导出到 Obsidian",
      obsidianMissingVaultFallbackToast:
        "未配置 Obsidian 仓库路径，已降级为本地 Markdown 文件保存",
      obsidianMissingVaultHintToast:
        "请先在「设置 → 集成 → Obsidian」配置仓库路径",
      copyFailedToast: "复制失败，请检查剪贴板权限",
      selectAtLeastOneToast: "请先选择至少一条问答",
      mergedNoteTitlePrefix: "AI 伴读精选笔记",
    };
  }
  if (lang.startsWith("ja")) {
    return {
      saveNote: "ノート保存",
      multiSelect: "複数選択",
      exitMultiSelect: "選択終了",
      copy: "コピー",
      copied: "コピー済み",
      retry: "再回答",
      reedit: "再編集",
      stoppedBadge: "生成を停止しました",
      thinkSummary: "思考プロセス",
      thinkingSummary: "思考中…",
      selectedCount: (count) => `${count} 件選択中`,
      mergeSaveNote: "まとめてノート保存",
      saveEachNote: "1件ずつ保存",
      exportObsidian: "Obsidianへ出力",
      cancel: "キャンセル",
      selectMessageAria: (index) => `${index + 1}番目の回答を選択`,
      noteSavedToast: "記事ノートに保存しました",
      notesSavedToast: (count) => `${count} 件のノートを保存しました`,
      mergedNoteSavedToast: "まとめて記事ノートに保存しました",
      noArticleToast:
        "記事が関連付けられていません。Obsidian出力またはMarkdown出力をご利用ください",
      obsidianSavedToast: "Obsidianに出力しました",
      obsidianMissingVaultFallbackToast:
        "Obsidian保管庫が未設定のため、ローカルMarkdownとして保存しました",
      obsidianMissingVaultHintToast:
        "設定 → 連携 → Obsidian で保管庫パスを設定してください",
      copyFailedToast: "コピーに失敗しました",
      selectAtLeastOneToast: "少なくとも1件のQ&Aを選択してください",
      mergedNoteTitlePrefix: "AI伴読ノート",
    };
  }
  return {
    saveNote: "Save note",
    multiSelect: "Select",
    exitMultiSelect: "Done",
    copy: "Copy",
    copied: "Copied",
    retry: "Retry",
    reedit: "Edit prompt",
    stoppedBadge: "Generation stopped",
    thinkSummary: "Thinking process",
    thinkingSummary: "Thinking…",
    selectedCount: (count) => `${count} selected`,
    mergeSaveNote: "Merge to note",
    saveEachNote: "Save each",
    exportObsidian: "Export to Obsidian",
    cancel: "Cancel",
    selectMessageAria: (index) => `Select answer ${index + 1}`,
    noteSavedToast: "Saved to article notes",
    notesSavedToast: (count) => `Saved ${count} notes to article`,
    mergedNoteSavedToast: "Saved merged note to article",
    noArticleToast:
      "No article is linked to this chat. Export to Obsidian or Markdown instead.",
    obsidianSavedToast: "Exported to Obsidian",
    obsidianMissingVaultFallbackToast:
      "Obsidian vault path not set — saved as a local Markdown file instead",
    obsidianMissingVaultHintToast:
      "Configure your Obsidian vault path in Settings → Integrations → Obsidian",
    copyFailedToast: "Failed to copy to clipboard",
    selectAtLeastOneToast: "Select at least one Q&A turn first",
    mergedNoteTitlePrefix: "AI Reading Notes",
  };
}

/** Resolve the article ID to attach a chat note to.
 *  Prefers the currently open article; falls back to the first article context
 *  attached to the user's question. */
export function resolveTargetArticleId(
  selectedArticleId: number | null,
  contexts?: AiContextRef[],
): number | null {
  if (selectedArticleId != null) return selectedArticleId;
  if (contexts && contexts.length > 0) {
    const found = contexts.find(
      (c): c is Extract<AiContextRef, { kind: "article" }> =>
        c.kind === "article",
    );
    if (found) return found.articleId;
  }
  return null;
}

/** Strip `<think>...</think>` reasoning blocks (including unclosed streaming
 *  `<think>...`) from markdown while preserving literal `<think>` inside fenced
 *  code blocks. */
export function stripThinkBlocks(markdown: string): string {
  if (!markdown || !/<think\b/i.test(markdown)) {
    return markdown.trim();
  }
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let inThink = false;

  for (const line of lines) {
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch && !inThink) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }

    let cursor = 0;
    let kept = "";
    while (cursor < line.length) {
      if (!inThink) {
        const rest = line.slice(cursor);
        const openMatch = /<think\b[^>]*>/i.exec(rest);
        if (!openMatch) {
          kept += rest;
          break;
        }
        kept += rest.slice(0, openMatch.index);
        cursor += openMatch.index + openMatch[0].length;
        inThink = true;
      } else {
        const rest = line.slice(cursor);
        const closeMatch = /<\/think\s*>/i.exec(rest);
        if (!closeMatch) {
          cursor = line.length;
          break;
        }
        cursor += closeMatch.index + closeMatch[0].length;
        inThink = false;
      }
    }

    // Avoid pushing pure-empty lines that were solely think tags.
    if (kept.length > 0 || (!inThink && !/<\/?think\b/i.test(line))) {
      out.push(kept);
    }
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function summarizeQuestion(question: string, maxLen = 120): string {
  const clean = question.replace(/\s+/g, " ").trim();
  if (!clean) return "AI Q&A";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

/** Format a single Q&A exchange for `api.createHighlight`. */
export function formatQaForHighlight(
  question: string,
  answer: string,
): { quote: string; note: string } {
  const cleanQuestion = question.trim();
  const cleanAnswer = stripThinkBlocks(answer);
  const quote = summarizeQuestion(cleanQuestion);
  const parts: string[] = [];
  if (cleanQuestion) {
    parts.push(`**Q:** ${cleanQuestion}`);
  }
  if (cleanAnswer) {
    parts.push(`**A:**\n${cleanAnswer}`);
  }
  return {
    quote,
    note: parts.join("\n\n"),
  };
}

/** Merge multiple Q&A exchanges into a single structured article highlight note. */
export function formatMergedQaNote(
  pairs: QaPair[],
  title?: string,
): { quote: string; note: string } {
  const cleanTitle = (title ?? "").trim();
  const quote = cleanTitle
    ? summarizeQuestion(cleanTitle)
    : summarizeQuestion(pairs[0]?.question ?? "AI Q&A");

  const sections = pairs.map((pair, idx) => {
    const q = pair.question.trim();
    const a = stripThinkBlocks(pair.answer);
    const heading = q ? `### ${idx + 1}. ${q}` : `### ${idx + 1}.`;
    return a ? `${heading}\n\n${a}` : heading;
  });

  return {
    quote,
    note: sections.join("\n\n---\n\n"),
  };
}

/** Format selected Q&A exchanges into a clean Markdown document for Obsidian. */
export function formatObsidianQaMarkdown(
  pairs: QaPair[],
  title: string,
  articleUrl?: string | null,
): string {
  const cleanTitle = title.trim() || "AI Reading Notes";
  const nowIso = new Date().toISOString().slice(0, 10);
  const lines: string[] = [
    "---",
    `title: "${cleanTitle.replace(/"/g, '\\"')}"`,
    `date: ${nowIso}`,
    ...(articleUrl ? [`source: "${articleUrl.replace(/"/g, '\\"')}"`] : []),
    "tags: [papr, ai-chat]",
    "---",
    "",
    `# ${cleanTitle}`,
    "",
  ];

  if (articleUrl) {
    lines.push(`> Source: ${articleUrl}`, "");
  }

  for (const [idx, pair] of pairs.entries()) {
    const q = pair.question.trim();
    const a = stripThinkBlocks(pair.answer);
    lines.push(`## ${idx + 1}. ${q || "Q&A"}`, "");
    if (a) {
      lines.push(a, "");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
