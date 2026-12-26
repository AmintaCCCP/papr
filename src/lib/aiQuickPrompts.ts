export const AI_QUICK_PROMPTS_STORAGE_KEY = "papr-ai-quick-prompts-v1";
export const MAX_QUICK_PROMPT_LENGTH = 500;
export const MAX_QUICK_PROMPT_LABEL_LENGTH = 80;
export const MAX_QUICK_PROMPTS = 20;

export interface AiQuickPrompt {
  id: string;
  label: string;
  prompt: string;
}

export interface SlashPromptOption {
  id: string;
  label: string;
  prompt: string;
  isCustom: boolean;
}

export type AddQuickPromptError = "empty" | "too_long" | "limit" | "duplicate";

export type AddQuickPromptResult =
  | { ok: true; prompts: AiQuickPrompt[]; added: AiQuickPrompt }
  | { ok: false; reason: AddQuickPromptError };

export interface AiQuickPromptCopy {
  manageButton: string;
  drawerTitle: string;
  labelPlaceholder: string;
  labelAria: string;
  promptPlaceholder: string;
  promptAria: string;
  addButton: string;
  deletePrompt: string;
  emptyListHint: string;
  slashMenuLabel: string;
  slashMenuHint: string;
  slashEmpty: string;
  customBadge: string;
  builtinBadge: string;
  saveFailed: string;
  errors: Record<AddQuickPromptError, string>;
}

function normalizePromptKey(prompt: string): string {
  return prompt.trim().toLowerCase();
}

function defaultLabelForPrompt(prompt: string): string {
  const singleLine = prompt.replace(/\s+/g, " ").trim();
  if (singleLine.length <= 24) return singleLine;
  return `${singleLine.slice(0, 24)}…`;
}

function createPromptId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `qp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Safely load and sanitize persisted custom quick prompts from localStorage. */
export function loadAiQuickPrompts(): AiQuickPrompt[] {
  if (typeof localStorage === "undefined") return [];
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(AI_QUICK_PROMPTS_STORAGE_KEY);
  } catch {
    return [];
  }
  if (!raw) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const seen = new Set<string>();
  const seenIds = new Set<string>();
  const out: AiQuickPrompt[] = [];
  for (let idx = 0; idx < parsed.length; idx++) {
    if (out.length >= MAX_QUICK_PROMPTS) break;
    const item = parsed[idx];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawPrompt = typeof rec.prompt === "string" ? rec.prompt.trim() : "";
    if (!rawPrompt || rawPrompt.length > MAX_QUICK_PROMPT_LENGTH) continue;
    const key = normalizePromptKey(rawPrompt);
    if (seen.has(key)) continue;
    seen.add(key);

    const rawLabel =
      typeof rec.label === "string"
        ? rec.label.trim().slice(0, MAX_QUICK_PROMPT_LABEL_LENGTH).trim()
        : "";
    let id =
      typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `qp-${idx}`;
    if (seenIds.has(id)) {
      let suffix = 1;
      let candidate = `qp-${idx}-${suffix}`;
      while (seenIds.has(candidate)) {
        suffix += 1;
        candidate = `qp-${idx}-${suffix}`;
      }
      id = candidate;
    }
    seenIds.add(id);
    out.push({
      id,
      label: rawLabel || defaultLabelForPrompt(rawPrompt),
      prompt: rawPrompt,
    });
  }
  return out;
}

/** Safely persist custom quick prompts to localStorage. */
export function saveAiQuickPrompts(prompts: AiQuickPrompt[]): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    localStorage.setItem(
      AI_QUICK_PROMPTS_STORAGE_KEY,
      JSON.stringify(prompts.slice(0, MAX_QUICK_PROMPTS)),
    );
    return true;
  } catch {
    return false;
  }
}

/** Validate and append a custom quick prompt. */
export function addAiQuickPrompt(
  existing: AiQuickPrompt[],
  input: { label?: string; prompt: string },
): AddQuickPromptResult {
  const prompt = input.prompt.trim();
  if (!prompt) {
    return { ok: false, reason: "empty" };
  }
  if (prompt.length > MAX_QUICK_PROMPT_LENGTH) {
    return { ok: false, reason: "too_long" };
  }
  if (existing.length >= MAX_QUICK_PROMPTS) {
    return { ok: false, reason: "limit" };
  }
  const key = normalizePromptKey(prompt);
  if (existing.some((item) => normalizePromptKey(item.prompt) === key)) {
    return { ok: false, reason: "duplicate" };
  }
  const rawLabel = (input.label ?? "")
    .trim()
    .slice(0, MAX_QUICK_PROMPT_LABEL_LENGTH)
    .trim();
  const added: AiQuickPrompt = {
    id: createPromptId(),
    label: rawLabel || defaultLabelForPrompt(prompt),
    prompt,
  };
  return {
    ok: true,
    prompts: [...existing, added],
    added,
  };
}

/** Remove a custom quick prompt by id. */
export function removeAiQuickPrompt(
  existing: AiQuickPrompt[],
  id: string,
): AiQuickPrompt[] {
  return existing.filter((item) => item.id !== id);
}

/** Extract the slash command query if the composer starts with `/` on a single line. */
export function extractSlashQuery(draft: string): string | null {
  if (!draft.startsWith("/") || draft.includes("\n")) {
    return null;
  }
  return draft.slice(1).trim().toLowerCase();
}

/** Build filtered slash command candidates (custom prompts before built-in starters). */
export function filterSlashPrompts(
  draft: string,
  customPrompts: AiQuickPrompt[],
  starters: string[],
): SlashPromptOption[] | null {
  const query = extractSlashQuery(draft);
  if (query === null) return null;

  const options: SlashPromptOption[] = [];
  const seen = new Set<string>();

  for (const item of customPrompts) {
    const key = normalizePromptKey(item.prompt);
    if (seen.has(key)) continue;
    seen.add(key);
    options.push({
      id: `custom-${item.id}`,
      label: item.label,
      prompt: item.prompt,
      isCustom: true,
    });
  }

  for (let idx = 0; idx < starters.length; idx++) {
    const text = starters[idx].trim();
    if (!text) continue;
    const key = normalizePromptKey(text);
    if (seen.has(key)) continue;
    seen.add(key);
    options.push({
      id: `builtin-${idx}`,
      label: text,
      prompt: text,
      isCustom: false,
    });
  }

  if (!query) return options;
  return options.filter(
    (opt) =>
      opt.label.toLowerCase().includes(query) ||
      opt.prompt.toLowerCase().includes(query),
  );
}

export function getAiQuickPromptCopy(
  language: string | undefined,
): AiQuickPromptCopy {
  const lang = (language ?? "en").toLowerCase();
  if (lang.startsWith("zh")) {
    return {
      manageButton: "快捷提示词",
      drawerTitle: "自定义快捷提示词",
      labelPlaceholder: "短标题（可选）",
      labelAria: "快捷提示词标题",
      promptPlaceholder: "输入常用提问模板，在输入框键入 / 可快速调用…",
      promptAria: "快捷提示词正文",
      addButton: "添加",
      deletePrompt: "删除快捷提示词",
      emptyListHint: "暂无自定义快捷提示词，添加后可在空态和 / 菜单中一键调用",
      slashMenuLabel: "斜杠快捷指令",
      slashMenuHint: "↑↓ 选择 · Enter/Tab 填入 · Esc 关闭",
      slashEmpty: "没有匹配的快捷提示词",
      customBadge: "自定义",
      builtinBadge: "内置",
      saveFailed: "无法保存到本地存储，更改仅在当前会话有效",
      errors: {
        empty: "提示词内容不能为空",
        too_long: `提示词不能超过 ${MAX_QUICK_PROMPT_LENGTH} 个字符`,
        limit: `最多保存 ${MAX_QUICK_PROMPTS} 条自定义快捷提示词`,
        duplicate: "已存在相同的快捷提示词",
      },
    };
  }
  if (lang.startsWith("ja")) {
    return {
      manageButton: "クイックプロンプト",
      drawerTitle: "カスタムクイックプロンプト",
      labelPlaceholder: "短いタイトル（任意）",
      labelAria: "クイックプロンプトのタイトル",
      promptPlaceholder: "よく使う質問を入力（/ で素早く呼び出せます）…",
      promptAria: "クイックプロンプト本文",
      addButton: "追加",
      deletePrompt: "クイックプロンプトを削除",
      emptyListHint:
        "カスタムプロンプトはありません。追加すると初期画面や / メニューで使えます",
      slashMenuLabel: "スラッシュコマンド候補",
      slashMenuHint: "↑↓ 移動 · Enter/Tab 入力 · Esc 閉じる",
      slashEmpty: "一致するプロンプトがありません",
      customBadge: "カスタム",
      builtinBadge: "標準",
      saveFailed:
        "ローカルストレージに保存できませんでした。変更はこのセッションのみ有効です",
      errors: {
        empty: "プロンプトを入力してください",
        too_long: `プロンプトは ${MAX_QUICK_PROMPT_LENGTH} 文字以内で入力してください`,
        limit: `カスタムプロンプトは最大 ${MAX_QUICK_PROMPTS} 件までです`,
        duplicate: "同じプロンプトがすでに登録されています",
      },
    };
  }
  return {
    manageButton: "Prompts",
    drawerTitle: "Custom quick prompts",
    labelPlaceholder: "Short title (optional)",
    labelAria: "Quick prompt title",
    promptPlaceholder:
      "Write a reusable prompt (type / in composer to insert)…",
    promptAria: "Quick prompt content",
    addButton: "Add",
    deletePrompt: "Delete quick prompt",
    emptyListHint:
      "No custom prompts yet. Saved prompts appear in empty chat and the / menu.",
    slashMenuLabel: "Slash quick prompts",
    slashMenuHint: "↑↓ navigate · Enter/Tab insert · Esc close",
    slashEmpty: "No matching prompts",
    customBadge: "Custom",
    builtinBadge: "Built-in",
    saveFailed:
      "Could not save to local storage; changes apply to this session only",
    errors: {
      empty: "Prompt cannot be empty",
      too_long: `Prompt must be ${MAX_QUICK_PROMPT_LENGTH} characters or fewer`,
      limit: `You can save up to ${MAX_QUICK_PROMPTS} custom prompts`,
      duplicate: "This prompt already exists",
    },
  };
}
