import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { reportError, toast, withUndo } from "../toast";
import type {
  BriefingImChannel,
  ImChannelKind,
  ImChannelTestResult,
} from "../types";
import Icon from "./Icon";
import "./BriefingChannelsPanel.css";

const IM_CHANNEL_KINDS: readonly ImChannelKind[] = [
  "telegram",
  "feishu",
  "dingtalk",
  "discord",
  "slack",
  "bark",
] as const;

export type BriefingLocale = "zh" | "ja" | "en";

export function resolveBriefingLocale(
  language?: string | boolean,
): BriefingLocale {
  if (typeof language === "boolean") return language ? "zh" : "en";
  const lang = (language ?? "en").toLowerCase();
  if (lang.startsWith("zh")) return "zh";
  if (lang.startsWith("ja")) return "ja";
  return "en";
}

export function imPlatformLabel(
  kind: ImChannelKind,
  lang: string | boolean = "en",
): string {
  const locale = resolveBriefingLocale(lang);
  switch (kind) {
    case "telegram":
      return "Telegram";
    case "feishu":
      return locale === "zh" ? "飞书" : "Feishu";
    case "dingtalk":
      return locale === "zh" ? "钉钉" : "DingTalk";
    case "discord":
      return "Discord";
    case "slack":
      return "Slack";
    case "bark":
      return "Bark";
  }
}

function imPlatformChunkHint(
  kind: ImChannelKind,
  locale: BriefingLocale,
): string {
  if (kind === "telegram") {
    if (locale === "zh") return "4096 字符自动分段";
    if (locale === "ja") return "4096文字で自動分割";
    return "4096-char auto-split";
  }
  if (kind === "discord") {
    if (locale === "zh") return "2000 字符自动分段";
    if (locale === "ja") return "2000文字で自動分割";
    return "2000-char auto-split";
  }
  return "";
}

function getCopy(locale: BriefingLocale) {
  if (locale === "zh") {
    return {
      title: "原生推送渠道",
      subtitle: "开箱即用的聊天机器人与移动端通知渠道，支持单渠道即时测试。",
      addChannel: "添加渠道",
      channelName: "渠道名称",
      channelNamePlaceholder: "例如：飞书 · 团队早报群",
      webhookUrl: "Webhook URL",
      slackWebhookUrl: "Incoming Webhook URL",
      secretOptional: "加签密钥（可选）",
      botToken: "Bot Token",
      chatId: "Chat ID",
      apiBaseOptional: "自定义 API 地址（可选）",
      parseMode: "解析模式",
      parseModePlain: "纯文本（默认）",
      useCard: "使用交互卡片排版",
      useEmbed: "使用 Embed 卡片排版",
      barkServerUrl: "Bark 服务器地址",
      barkDeviceKey: "Device Key",
      barkGroupOptional: "通知分组（可选）",
      barkIconOptional: "图标 URL（可选）",
      testSend: "测试发送",
      testing: "测试中…",
      saveChannel: "保存渠道",
      saving: "保存中…",
      cancel: "取消",
      edit: "编辑",
      deleteLabel: "删除渠道",
      enableLabel: "启用渠道",
      disableLabel: "停用渠道",
      savedToast: "推送渠道已保存",
      deletedToast: "推送渠道已删除",
      emptyList: "尚未保存原生推送渠道，点击右上角「添加渠道」即可配置。",
      testOkPrefix: "测试成功：",
      testOkSuffix: "已收到测试简报",
      testFailPrefix: "测试失败：",
      platformsAriaLabel: "推送平台",
      errWebhookRequired: "请填写 Webhook URL",
      errHttpUrl: "请输入以 http:// 或 https:// 开头的有效 URL",
      errBotTokenRequired: "请填写 Telegram Bot Token",
      errChatIdRequired: "请填写 Telegram Chat ID",
      errBarkDeviceKeyRequired: "请填写 Bark Device Key",
    };
  }
  if (locale === "ja") {
    return {
      title: "ネイティブ通知チャネル",
      subtitle:
        "チャットボットやモバイル通知をすぐに利用でき、チャネルごとの即時テストに対応します。",
      addChannel: "チャネルを追加",
      channelName: "チャネル名",
      channelNamePlaceholder: "例: Feishu · チーム朝刊",
      webhookUrl: "Webhook URL",
      slackWebhookUrl: "Incoming Webhook URL",
      secretOptional: "署名シークレット（任意）",
      botToken: "Bot Token",
      chatId: "Chat ID",
      apiBaseOptional: "カスタム API URL（任意）",
      parseMode: "パースモード",
      parseModePlain: "プレーンテキスト（デフォルト）",
      useCard: "インタラクティブカードを使用",
      useEmbed: "Embedカードを使用",
      barkServerUrl: "Bark サーバーURL",
      barkDeviceKey: "Device Key",
      barkGroupOptional: "通知グループ（任意）",
      barkIconOptional: "アイコンURL（任意）",
      testSend: "テスト送信",
      testing: "テスト中…",
      saveChannel: "チャネルを保存",
      saving: "保存中…",
      cancel: "キャンセル",
      edit: "編集",
      deleteLabel: "チャネルを削除",
      enableLabel: "チャネルを有効化",
      disableLabel: "チャネルを無効化",
      savedToast: "通知チャネルを保存しました",
      deletedToast: "通知チャネルを削除しました",
      emptyList:
        "保存済みのネイティブ通知チャネルはまだありません。「チャネルを追加」をクリックして設定してください。",
      testOkPrefix: "テスト成功: ",
      testOkSuffix: "がテストブリーフィングを受信しました",
      testFailPrefix: "テスト失敗: ",
      platformsAriaLabel: "通知プラットフォーム",
      errWebhookRequired: "Webhook URL を入力してください",
      errHttpUrl:
        "http:// または https:// で始まる有効な URL を入力してください",
      errBotTokenRequired: "Telegram Bot Token を入力してください",
      errChatIdRequired: "Telegram Chat ID を入力してください",
      errBarkDeviceKeyRequired: "Bark Device Key を入力してください",
    };
  }
  return {
    title: "Native Push Channels",
    subtitle:
      "Out-of-the-box IM bots & mobile push channels with instant per-channel testing.",
    addChannel: "Add Channel",
    channelName: "Channel Name",
    channelNamePlaceholder: "e.g. Feishu · Team Digest",
    webhookUrl: "Webhook URL",
    slackWebhookUrl: "Incoming Webhook URL",
    secretOptional: "Signing Secret (optional)",
    botToken: "Bot Token",
    chatId: "Chat ID",
    apiBaseOptional: "Custom API Base URL (optional)",
    parseMode: "Parse Mode",
    parseModePlain: "Plain text (default)",
    useCard: "Use interactive card layout",
    useEmbed: "Use Embed card layout",
    barkServerUrl: "Bark Server URL",
    barkDeviceKey: "Device Key",
    barkGroupOptional: "Group (optional)",
    barkIconOptional: "Icon URL (optional)",
    testSend: "Send Test",
    testing: "Testing…",
    saveChannel: "Save Channel",
    saving: "Saving…",
    cancel: "Cancel",
    edit: "Edit",
    deleteLabel: "Delete channel",
    enableLabel: "Enable channel",
    disableLabel: "Disable channel",
    savedToast: "Push channel saved",
    deletedToast: "Push channel deleted",
    emptyList:
      "No native push channels saved yet. Click Add Channel to configure one.",
    testOkPrefix: "Test succeeded: ",
    testOkSuffix: "received test briefing",
    testFailPrefix: "Test failed: ",
    platformsAriaLabel: "Push platforms",
    errWebhookRequired: "Webhook URL is required",
    errHttpUrl: "Must be a valid http:// or https:// URL",
    errBotTokenRequired: "Telegram Bot Token is required",
    errChatIdRequired: "Telegram Chat ID is required",
    errBarkDeviceKeyRequired: "Bark Device Key is required",
  };
}

type ValidationField =
  | "webhookUrl"
  | "botToken"
  | "chatId"
  | "apiBaseUrl"
  | "barkDeviceKey"
  | "barkServerUrl"
  | "barkIcon";

type FieldErrors = Partial<Record<ValidationField, string>>;

/** Syntax-only `http://` / `https://` URL check (intentionally allows LAN/localhost/self-hosted hosts). */
function isValidHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function validateDraftChannel(
  draft: BriefingImChannel,
  copy: ReturnType<typeof getCopy>,
): FieldErrors {
  const errors: FieldErrors = {};
  switch (draft.kind) {
    case "feishu":
    case "dingtalk":
    case "discord":
    case "slack": {
      const url = draft.webhookUrl.trim();
      if (!url) {
        errors.webhookUrl = copy.errWebhookRequired;
      } else if (!isValidHttpUrl(url)) {
        errors.webhookUrl = copy.errHttpUrl;
      }
      break;
    }
    case "telegram": {
      if (!draft.botToken.trim()) {
        errors.botToken = copy.errBotTokenRequired;
      }
      if (!draft.chatId.trim()) {
        errors.chatId = copy.errChatIdRequired;
      }
      if (draft.apiBaseUrl.trim() && !isValidHttpUrl(draft.apiBaseUrl)) {
        errors.apiBaseUrl = copy.errHttpUrl;
      }
      break;
    }
    case "bark": {
      if (!draft.barkDeviceKey.trim()) {
        errors.barkDeviceKey = copy.errBarkDeviceKeyRequired;
      }
      if (draft.barkServerUrl.trim() && !isValidHttpUrl(draft.barkServerUrl)) {
        errors.barkServerUrl = copy.errHttpUrl;
      }
      if (draft.barkIcon.trim() && !isValidHttpUrl(draft.barkIcon)) {
        errors.barkIcon = copy.errHttpUrl;
      }
      break;
    }
  }
  return errors;
}

function createDraftChannel(
  kind: ImChannelKind,
  locale: BriefingLocale,
): BriefingImChannel {
  const id = `im-${kind}-${Date.now().toString(36)}`;
  return {
    id,
    name: `${imPlatformLabel(kind, locale)}`,
    kind,
    enabled: true,
    webhookUrl: "",
    secret: "",
    botToken: "",
    chatId: "",
    apiBaseUrl: "",
    parseMode: "",
    useCard: true,
    useEmbed: true,
    barkServerUrl: "https://api.day.app",
    barkDeviceKey: "",
    barkGroup: "Papr",
    barkIcon: "",
  };
}

interface DiagnosticState {
  channelLabel: string;
  result: ImChannelTestResult;
}

export default function BriefingChannelsPanel() {
  const { i18n } = useTranslation();
  const locale = resolveBriefingLocale(i18n.language);
  const copy = getCopy(locale);
  const qc = useQueryClient();
  const idPrefix = useId();

  const channelsQuery = useQuery({
    queryKey: ["briefing-im-channels"],
    queryFn: api.briefingListImChannels,
  });
  const savedChannels = channelsQuery.data ?? [];

  const [editingExistingId, setEditingExistingId] = useState<string | null>(
    null,
  );
  const [draft, setDraft] = useState<BriefingImChannel>(() =>
    createDraftChannel("feishu", locale),
  );
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | "draft" | null>(null);
  const [diagnostic, setDiagnostic] = useState<DiagnosticState | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [pendingDeleteIds, setPendingDeleteIds] = useState<Set<string>>(
    () => new Set(),
  );
  const pendingDeleteRef = useRef<Set<string>>(new Set());

  const visibleChannels = useMemo(
    () => savedChannels.filter((c) => !pendingDeleteIds.has(c.id)),
    [savedChannels, pendingDeleteIds],
  );

  const clearFieldError = (field: ValidationField) => {
    setFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const selectPlatform = (kind: ImChannelKind) => {
    setDiagnostic(null);
    setFieldErrors({});
    if (editingExistingId) {
      setDraft((prev) => ({ ...prev, kind }));
      return;
    }
    setDraft((prev) => ({
      ...createDraftChannel(kind, locale),
      id: prev.id,
      name: imPlatformLabel(kind, locale),
    }));
  };

  const startNewChannel = () => {
    setEditingExistingId(null);
    setDiagnostic(null);
    setFieldErrors({});
    setDraft(createDraftChannel(draft.kind, locale));
    setFormOpen(true);
  };

  const closeForm = () => {
    setFormOpen(false);
    setEditingExistingId(null);
    setFieldErrors({});
  };

  const editChannel = (ch: BriefingImChannel) => {
    setEditingExistingId(ch.id);
    setDiagnostic(null);
    setFieldErrors({});
    setDraft({ ...ch });
    setFormOpen(true);
  };

  const persistChannels = async (
    nextList: BriefingImChannel[],
    toastMsg?: string,
  ): Promise<boolean> => {
    setSaving(true);
    try {
      await api.briefingSaveImChannels(nextList);
      await qc.invalidateQueries({ queryKey: ["briefing-im-channels"] });
      if (toastMsg) toast.show(toastMsg);
      return true;
    } catch (e) {
      reportError(e);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveDraft = async () => {
    const errors = validateDraftChannel(draft, copy);
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }
    setFieldErrors({});
    const normalized: BriefingImChannel = {
      ...draft,
      name: draft.name.trim() || imPlatformLabel(draft.kind, locale),
    };
    const baseList = savedChannels.filter(
      (c) => !pendingDeleteRef.current.has(c.id),
    );
    const exists = baseList.some((c) => c.id === normalized.id);
    const nextList = exists
      ? baseList.map((c) => (c.id === normalized.id ? normalized : c))
      : [...baseList, normalized];
    const ok = await persistChannels(nextList, copy.savedToast);
    if (ok) {
      setEditingExistingId(null);
      setFormOpen(false);
      setDraft(createDraftChannel(normalized.kind, locale));
    }
  };

  const handleToggleEnabled = async (ch: BriefingImChannel) => {
    const nextList = savedChannels
      .filter((c) => !pendingDeleteRef.current.has(c.id))
      .map((c) => (c.id === ch.id ? { ...c, enabled: !c.enabled } : c));
    await persistChannels(nextList);
  };

  const handleDeleteChannel = (ch: BriefingImChannel) => {
    if (pendingDeleteRef.current.has(ch.id)) return;
    const wasEditing = editingExistingId === ch.id;
    const prevDraft = wasEditing ? { ...draft } : null;

    const removePending = () => {
      pendingDeleteRef.current.delete(ch.id);
      setPendingDeleteIds(new Set(pendingDeleteRef.current));
    };

    withUndo({
      text: copy.deletedToast,
      apply: () => {
        pendingDeleteRef.current.add(ch.id);
        setPendingDeleteIds(new Set(pendingDeleteRef.current));
        if (wasEditing) {
          setEditingExistingId(null);
          setFieldErrors({});
          setDraft(createDraftChannel(draft.kind, locale));
        }
      },
      commit: () => {
        const latest =
          qc.getQueryData<BriefingImChannel[]>(["briefing-im-channels"]) ??
          savedChannels;
        const nextList = latest.filter(
          (c) => c.id !== ch.id && !pendingDeleteRef.current.has(c.id),
        );
        setSaving(true);
        api
          .briefingSaveImChannels(nextList)
          .then(async () => {
            await qc.invalidateQueries({ queryKey: ["briefing-im-channels"] });
            removePending();
          })
          .catch((e) => {
            removePending();
            reportError(e);
          })
          .finally(() => {
            setSaving(false);
          });
      },
      revert: () => {
        removePending();
        if (wasEditing && prevDraft) {
          setEditingExistingId(ch.id);
          setDraft(prevDraft);
        }
      },
    });
  };

  const runTest = async (target: BriefingImChannel, key: string | "draft") => {
    setTestingId(key);
    setDiagnostic(null);
    try {
      const result = await api.briefingTestImChannel(target);
      const label = target.name.trim() || imPlatformLabel(target.kind, locale);
      setDiagnostic({ channelLabel: label, result });
    } catch (e) {
      const label = target.name.trim() || imPlatformLabel(target.kind, locale);
      setDiagnostic({
        channelLabel: label,
        result: {
          ok: false,
          latencyMs: 0,
          statusCode: null,
          message: "",
          error: e instanceof Error ? e.message : String(e),
        },
      });
    } finally {
      setTestingId(null);
    }
  };

  const fieldId = (suffix: string) => `${idPrefix}-${suffix}`;
  const formatLatency = (ms: number) =>
    locale === "zh" ? `（${ms}ms）` : ` (${ms}ms)`;

  const renderFieldError = (field: ValidationField) => {
    const msg = fieldErrors[field];
    if (!msg) return null;
    return (
      <span
        id={fieldId(`${field}-error`)}
        role="alert"
        style={{ color: "var(--danger)", fontSize: "11.5px" }}
      >
        {msg}
      </span>
    );
  };

  return (
    <section className="briefing-im-panel" aria-label={copy.title}>
      <div className="briefing-im-head">
        <div>
          <h3 className="briefing-im-title">{copy.title}</h3>
          <div className="briefing-im-sub">{copy.subtitle}</div>
        </div>
        <button
          type="button"
          className="s-btn"
          aria-expanded={formOpen}
          onClick={startNewChannel}
        >
          <Icon name="plus" size={13} />
          {copy.addChannel}
        </button>
      </div>

      {formOpen && (
        <>
          {/* 6-platform segmented selector */}
          <div
            className="briefing-im-tabs"
            role="tablist"
            aria-label={copy.platformsAriaLabel}
          >
            {IM_CHANNEL_KINDS.map((kind) => {
              const active = draft.kind === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`briefing-im-tab ${active ? "active" : ""}`}
                  onClick={() => selectPlatform(kind)}
                >
                  {imPlatformLabel(kind, locale)}
                </button>
              );
            })}
          </div>

          {/* Platform-specific draft form */}
          <div className="briefing-im-form">
            <div className="briefing-im-grid">
              <label className="briefing-im-field" htmlFor={fieldId("name")}>
                <span>{copy.channelName}</span>
                <input
                  id={fieldId("name")}
                  className="s-text-input"
                  type="text"
                  value={draft.name}
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, name: e.target.value }))
                  }
                  placeholder={copy.channelNamePlaceholder}
                />
              </label>

              {draft.kind === "telegram" && (
                <>
                  <label
                    className="briefing-im-field"
                    htmlFor={fieldId("chatId")}
                  >
                    <span>{copy.chatId}</span>
                    <input
                      id={fieldId("chatId")}
                      className="s-text-input briefing-im-input-mono"
                      type="text"
                      value={draft.chatId}
                      aria-invalid={Boolean(fieldErrors.chatId)}
                      aria-describedby={
                        fieldErrors.chatId ? fieldId("chatId-error") : undefined
                      }
                      onChange={(e) => {
                        clearFieldError("chatId");
                        setDraft((p) => ({ ...p, chatId: e.target.value }));
                      }}
                      placeholder="-1001234567890"
                    />
                    {renderFieldError("chatId")}
                  </label>
                  <label
                    className="briefing-im-field full"
                    htmlFor={fieldId("botToken")}
                  >
                    <span>{copy.botToken}</span>
                    <input
                      id={fieldId("botToken")}
                      className="s-text-input briefing-im-input-mono"
                      type="password"
                      value={draft.botToken}
                      aria-invalid={Boolean(fieldErrors.botToken)}
                      aria-describedby={
                        fieldErrors.botToken
                          ? fieldId("botToken-error")
                          : undefined
                      }
                      onChange={(e) => {
                        clearFieldError("botToken");
                        setDraft((p) => ({ ...p, botToken: e.target.value }));
                      }}
                      placeholder="123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11"
                    />
                    {renderFieldError("botToken")}
                  </label>
                  <label
                    className="briefing-im-field"
                    htmlFor={fieldId("apiBaseUrl")}
                  >
                    <span>{copy.apiBaseOptional}</span>
                    <input
                      id={fieldId("apiBaseUrl")}
                      className="s-text-input briefing-im-input-mono"
                      type="url"
                      value={draft.apiBaseUrl}
                      aria-invalid={Boolean(fieldErrors.apiBaseUrl)}
                      aria-describedby={
                        fieldErrors.apiBaseUrl
                          ? fieldId("apiBaseUrl-error")
                          : undefined
                      }
                      onChange={(e) => {
                        clearFieldError("apiBaseUrl");
                        setDraft((p) => ({ ...p, apiBaseUrl: e.target.value }));
                      }}
                      placeholder="https://api.telegram.org"
                    />
                    {renderFieldError("apiBaseUrl")}
                  </label>
                  <label
                    className="briefing-im-field"
                    htmlFor={fieldId("parseMode")}
                  >
                    <span>{copy.parseMode}</span>
                    <select
                      id={fieldId("parseMode")}
                      className="s-select"
                      value={draft.parseMode}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, parseMode: e.target.value }))
                      }
                    >
                      <option value="">{copy.parseModePlain}</option>
                      <option value="Markdown">Markdown</option>
                      <option value="MarkdownV2">MarkdownV2</option>
                      <option value="HTML">HTML</option>
                    </select>
                  </label>
                </>
              )}

              {(draft.kind === "feishu" || draft.kind === "dingtalk") && (
                <>
                  <label
                    className="briefing-im-field"
                    htmlFor={fieldId("secret")}
                  >
                    <span>{copy.secretOptional}</span>
                    <input
                      id={fieldId("secret")}
                      className="s-text-input briefing-im-input-mono"
                      type="password"
                      value={draft.secret}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, secret: e.target.value }))
                      }
                      placeholder={copy.secretOptional}
                    />
                  </label>
                  <label
                    className="briefing-im-field full"
                    htmlFor={fieldId("webhookUrl")}
                  >
                    <span>{copy.webhookUrl}</span>
                    <input
                      id={fieldId("webhookUrl")}
                      className="s-text-input briefing-im-input-mono"
                      type="url"
                      value={draft.webhookUrl}
                      aria-invalid={Boolean(fieldErrors.webhookUrl)}
                      aria-describedby={
                        fieldErrors.webhookUrl
                          ? fieldId("webhookUrl-error")
                          : undefined
                      }
                      onChange={(e) => {
                        clearFieldError("webhookUrl");
                        setDraft((p) => ({ ...p, webhookUrl: e.target.value }));
                      }}
                      placeholder={
                        draft.kind === "feishu"
                          ? "https://open.feishu.cn/open-apis/bot/v2/hook/..."
                          : "https://oapi.dingtalk.com/robot/send?access_token=..."
                      }
                    />
                    {renderFieldError("webhookUrl")}
                  </label>
                </>
              )}

              {(draft.kind === "discord" || draft.kind === "slack") && (
                <label
                  className="briefing-im-field full"
                  htmlFor={fieldId("webhookUrl")}
                >
                  <span>
                    {draft.kind === "slack"
                      ? copy.slackWebhookUrl
                      : copy.webhookUrl}
                  </span>
                  <input
                    id={fieldId("webhookUrl")}
                    className="s-text-input briefing-im-input-mono"
                    type="url"
                    value={draft.webhookUrl}
                    aria-invalid={Boolean(fieldErrors.webhookUrl)}
                    aria-describedby={
                      fieldErrors.webhookUrl
                        ? fieldId("webhookUrl-error")
                        : undefined
                    }
                    onChange={(e) => {
                      clearFieldError("webhookUrl");
                      setDraft((p) => ({ ...p, webhookUrl: e.target.value }));
                    }}
                    placeholder={
                      draft.kind === "discord"
                        ? "https://discord.com/api/webhooks/..."
                        : "https://hooks.slack.com/services/..."
                    }
                  />
                  {renderFieldError("webhookUrl")}
                </label>
              )}

              {draft.kind === "bark" && (
                <>
                  <label
                    className="briefing-im-field"
                    htmlFor={fieldId("barkDeviceKey")}
                  >
                    <span>{copy.barkDeviceKey}</span>
                    <input
                      id={fieldId("barkDeviceKey")}
                      className="s-text-input briefing-im-input-mono"
                      type="password"
                      value={draft.barkDeviceKey}
                      aria-invalid={Boolean(fieldErrors.barkDeviceKey)}
                      aria-describedby={
                        fieldErrors.barkDeviceKey
                          ? fieldId("barkDeviceKey-error")
                          : undefined
                      }
                      onChange={(e) => {
                        clearFieldError("barkDeviceKey");
                        setDraft((p) => ({
                          ...p,
                          barkDeviceKey: e.target.value,
                        }));
                      }}
                      placeholder="your-bark-device-key"
                    />
                    {renderFieldError("barkDeviceKey")}
                  </label>
                  <label
                    className="briefing-im-field full"
                    htmlFor={fieldId("barkServerUrl")}
                  >
                    <span>{copy.barkServerUrl}</span>
                    <input
                      id={fieldId("barkServerUrl")}
                      className="s-text-input briefing-im-input-mono"
                      type="url"
                      value={draft.barkServerUrl}
                      aria-invalid={Boolean(fieldErrors.barkServerUrl)}
                      aria-describedby={
                        fieldErrors.barkServerUrl
                          ? fieldId("barkServerUrl-error")
                          : undefined
                      }
                      onChange={(e) => {
                        clearFieldError("barkServerUrl");
                        setDraft((p) => ({
                          ...p,
                          barkServerUrl: e.target.value,
                        }));
                      }}
                      placeholder="https://api.day.app"
                    />
                    {renderFieldError("barkServerUrl")}
                  </label>
                  <label
                    className="briefing-im-field"
                    htmlFor={fieldId("barkGroup")}
                  >
                    <span>{copy.barkGroupOptional}</span>
                    <input
                      id={fieldId("barkGroup")}
                      className="s-text-input"
                      type="text"
                      value={draft.barkGroup}
                      onChange={(e) =>
                        setDraft((p) => ({ ...p, barkGroup: e.target.value }))
                      }
                      placeholder="Papr"
                    />
                  </label>
                  <label
                    className="briefing-im-field"
                    htmlFor={fieldId("barkIcon")}
                  >
                    <span>{copy.barkIconOptional}</span>
                    <input
                      id={fieldId("barkIcon")}
                      className="s-text-input briefing-im-input-mono"
                      type="url"
                      value={draft.barkIcon}
                      aria-invalid={Boolean(fieldErrors.barkIcon)}
                      aria-describedby={
                        fieldErrors.barkIcon
                          ? fieldId("barkIcon-error")
                          : undefined
                      }
                      onChange={(e) => {
                        clearFieldError("barkIcon");
                        setDraft((p) => ({ ...p, barkIcon: e.target.value }));
                      }}
                      placeholder="https://example.com/icon.png"
                    />
                    {renderFieldError("barkIcon")}
                  </label>
                </>
              )}
            </div>

            <div className="briefing-im-form-footer">
              {draft.kind === "feishu" && (
                <label
                  className="briefing-im-check"
                  htmlFor={fieldId("useCard")}
                >
                  <input
                    id={fieldId("useCard")}
                    type="checkbox"
                    checked={draft.useCard}
                    onChange={(e) =>
                      setDraft((p) => ({ ...p, useCard: e.target.checked }))
                    }
                  />
                  <span>{copy.useCard}</span>
                </label>
              )}
              {draft.kind === "discord" && (
                <label
                  className="briefing-im-check"
                  htmlFor={fieldId("useEmbed")}
                >
                  <input
                    id={fieldId("useEmbed")}
                    type="checkbox"
                    checked={draft.useEmbed}
                    onChange={(e) =>
                      setDraft((p) => ({ ...p, useEmbed: e.target.checked }))
                    }
                  />
                  <span>{copy.useEmbed}</span>
                </label>
              )}
              <div className="briefing-im-actions">
                <button type="button" className="s-btn" onClick={closeForm}>
                  {copy.cancel}
                </button>
                <button
                  type="button"
                  className="s-btn"
                  disabled={testingId !== null}
                  onClick={() => void runTest(draft, "draft")}
                >
                  {testingId === "draft" ? copy.testing : copy.testSend}
                </button>
                <button
                  type="button"
                  className="s-btn primary"
                  disabled={saving}
                  onClick={() => void handleSaveDraft()}
                >
                  {saving ? copy.saving : copy.saveChannel}
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {/* Inline diagnostic banner */}
      {diagnostic && (
        <div
          className={`briefing-im-banner ${diagnostic.result.ok ? "ok" : "error"}`}
          role={diagnostic.result.ok ? "status" : "alert"}
        >
          <Icon name={diagnostic.result.ok ? "check" : "alert"} size={14} />
          <span>
            {diagnostic.result.ok
              ? `${copy.testOkPrefix}${diagnostic.channelLabel} ${copy.testOkSuffix}${formatLatency(diagnostic.result.latencyMs)}`
              : `${copy.testFailPrefix}${diagnostic.channelLabel} — ${diagnostic.result.error || diagnostic.result.message}${formatLatency(diagnostic.result.latencyMs)}`}
          </span>
        </div>
      )}

      {/* Saved channels list */}
      {visibleChannels.length === 0 ? (
        <div className="briefing-im-empty">{copy.emptyList}</div>
      ) : (
        <div className="briefing-im-list">
          {visibleChannels.map((ch) => {
            const chunkHint = imPlatformChunkHint(ch.kind, locale);
            return (
              <div
                key={ch.id}
                className={`briefing-im-row ${ch.enabled ? "" : "disabled"}`}
              >
                <div className="briefing-im-row-info">
                  <span className="briefing-im-row-name">
                    {imPlatformLabel(ch.kind, locale)} · {ch.name || ch.id}
                  </span>
                  {chunkHint && (
                    <span className="briefing-im-row-hint">· {chunkHint}</span>
                  )}
                </div>
                <div className="briefing-im-row-actions">
                  <button
                    type="button"
                    className="s-btn"
                    disabled={testingId !== null}
                    onClick={() => void runTest(ch, ch.id)}
                  >
                    {testingId === ch.id ? copy.testing : copy.testSend}
                  </button>
                  <button
                    type="button"
                    className="s-btn"
                    onClick={() => editChannel(ch)}
                  >
                    {copy.edit}
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={ch.enabled}
                    aria-label={
                      ch.enabled ? copy.disableLabel : copy.enableLabel
                    }
                    className={`briefing-im-switch ${ch.enabled ? "on" : ""}`}
                    disabled={saving}
                    onClick={() => void handleToggleEnabled(ch)}
                  >
                    <span className="briefing-im-switch-thumb" />
                  </button>
                  <button
                    type="button"
                    className="icon-btn-sm"
                    aria-label={copy.deleteLabel}
                    title={copy.deleteLabel}
                    disabled={saving}
                    onClick={() => handleDeleteChannel(ch)}
                  >
                    <Icon name="trash" size={13} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
