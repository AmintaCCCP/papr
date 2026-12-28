import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { reportError, toast } from "../toast";
import type {
  BriefingImChannel,
  ImChannelKind,
  ImChannelTestResult,
} from "../types";
import Icon from "./Icon";
import "./BriefingChannelsPanel.css";

export const IM_CHANNEL_KINDS: readonly ImChannelKind[] = [
  "telegram",
  "feishu",
  "dingtalk",
  "discord",
  "slack",
  "bark",
] as const;

export function imPlatformLabel(kind: ImChannelKind, isZh: boolean): string {
  switch (kind) {
    case "telegram":
      return "Telegram";
    case "feishu":
      return isZh ? "飞书" : "Feishu";
    case "dingtalk":
      return isZh ? "钉钉" : "DingTalk";
    case "discord":
      return "Discord";
    case "slack":
      return "Slack";
    case "bark":
      return "Bark";
  }
}

function imPlatformChunkHint(kind: ImChannelKind, isZh: boolean): string {
  if (kind === "telegram") {
    return isZh ? "4096 字符自动分段" : "4096-char auto-split";
  }
  if (kind === "discord") {
    return isZh ? "2000 字符自动分段" : "2000-char auto-split";
  }
  return "";
}

function getCopy(isZh: boolean) {
  return {
    title: isZh ? "原生推送渠道" : "Native Push Channels",
    subtitle: isZh
      ? "开箱即用的聊天机器人与移动端通知渠道，支持单渠道即时测试。"
      : "Out-of-the-box IM bots & mobile push channels with instant per-channel testing.",
    addChannel: isZh ? "添加渠道" : "Add Channel",
    channelName: isZh ? "渠道名称" : "Channel Name",
    channelNamePlaceholder: isZh
      ? "例如：飞书 · 团队早报群"
      : "e.g. Feishu · Team Digest",
    webhookUrl: "Webhook URL",
    slackWebhookUrl: isZh ? "Incoming Webhook URL" : "Incoming Webhook URL",
    secretOptional: isZh ? "加签密钥（可选）" : "Signing Secret (optional)",
    botToken: "Bot Token",
    chatId: "Chat ID",
    apiBaseOptional: isZh
      ? "自定义 API 地址（可选）"
      : "Custom API Base URL (optional)",
    parseMode: isZh ? "解析模式" : "Parse Mode",
    parseModePlain: isZh ? "纯文本（默认）" : "Plain text (default)",
    useCard: isZh ? "使用交互卡片排版" : "Use interactive card layout",
    useEmbed: isZh ? "使用 Embed 卡片排版" : "Use Embed card layout",
    barkServerUrl: isZh ? "Bark 服务器地址" : "Bark Server URL",
    barkDeviceKey: isZh ? "Device Key" : "Device Key",
    barkGroupOptional: isZh ? "通知分组（可选）" : "Group (optional)",
    barkIconOptional: isZh ? "图标 URL（可选）" : "Icon URL (optional)",
    testSend: isZh ? "测试发送" : "Send Test",
    testing: isZh ? "测试中…" : "Testing…",
    saveChannel: isZh ? "保存渠道" : "Save Channel",
    saving: isZh ? "保存中…" : "Saving…",
    edit: isZh ? "编辑" : "Edit",
    deleteLabel: isZh ? "删除渠道" : "Delete channel",
    enableLabel: isZh ? "启用渠道" : "Enable channel",
    disableLabel: isZh ? "停用渠道" : "Disable channel",
    savedToast: isZh ? "推送渠道已保存" : "Push channel saved",
    deletedToast: isZh ? "推送渠道已删除" : "Push channel deleted",
    emptyList: isZh
      ? "尚未保存原生推送渠道，填写上方表单并点击「保存渠道」即可添加。"
      : "No native push channels saved yet. Configure the form above and click Save Channel.",
    testOkPrefix: isZh ? "测试成功：" : "Test succeeded: ",
    testOkSuffix: isZh ? "已收到测试简报" : "received test briefing",
    testFailPrefix: isZh ? "测试失败：" : "Test failed: ",
    platformsAriaLabel: isZh ? "推送平台" : "Push platforms",
  };
}

function createDraftChannel(
  kind: ImChannelKind,
  isZh: boolean,
): BriefingImChannel {
  const id = `im-${kind}-${Date.now().toString(36)}`;
  return {
    id,
    name: `${imPlatformLabel(kind, isZh)}`,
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
  const isZh = i18n.language.toLowerCase().startsWith("zh");
  const copy = getCopy(isZh);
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
    createDraftChannel("feishu", isZh),
  );
  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | "draft" | null>(null);
  const [diagnostic, setDiagnostic] = useState<DiagnosticState | null>(null);

  const selectPlatform = (kind: ImChannelKind) => {
    setDiagnostic(null);
    if (editingExistingId) {
      setDraft((prev) => ({ ...prev, kind }));
      return;
    }
    setDraft((prev) => ({
      ...createDraftChannel(kind, isZh),
      id: prev.id,
      name: imPlatformLabel(kind, isZh),
    }));
  };

  const startNewChannel = () => {
    setEditingExistingId(null);
    setDiagnostic(null);
    setDraft(createDraftChannel(draft.kind, isZh));
  };

  const editChannel = (ch: BriefingImChannel) => {
    setEditingExistingId(ch.id);
    setDiagnostic(null);
    setDraft({ ...ch });
  };

  const persistChannels = async (
    nextList: BriefingImChannel[],
    toastMsg?: string,
  ) => {
    setSaving(true);
    try {
      await api.briefingSaveImChannels(nextList);
      await qc.invalidateQueries({ queryKey: ["briefing-im-channels"] });
      if (toastMsg) toast.show(toastMsg);
    } catch (e) {
      reportError(e);
    } finally {
      setSaving(false);
    }
  };

  const handleSaveDraft = async () => {
    const normalized: BriefingImChannel = {
      ...draft,
      name: draft.name.trim() || imPlatformLabel(draft.kind, isZh),
    };
    const exists = savedChannels.some((c) => c.id === normalized.id);
    const nextList = exists
      ? savedChannels.map((c) => (c.id === normalized.id ? normalized : c))
      : [...savedChannels, normalized];
    await persistChannels(nextList, copy.savedToast);
    setEditingExistingId(null);
    setDraft(createDraftChannel(normalized.kind, isZh));
  };

  const handleToggleEnabled = async (ch: BriefingImChannel) => {
    const nextList = savedChannels.map((c) =>
      c.id === ch.id ? { ...c, enabled: !c.enabled } : c,
    );
    await persistChannels(nextList);
  };

  const handleDeleteChannel = async (ch: BriefingImChannel) => {
    const nextList = savedChannels.filter((c) => c.id !== ch.id);
    await persistChannels(nextList, copy.deletedToast);
    if (editingExistingId === ch.id) {
      setEditingExistingId(null);
      setDraft(createDraftChannel(draft.kind, isZh));
    }
  };

  const runTest = async (target: BriefingImChannel, key: string | "draft") => {
    setTestingId(key);
    setDiagnostic(null);
    try {
      const result = await api.briefingTestImChannel(target);
      const label = target.name.trim() || imPlatformLabel(target.kind, isZh);
      setDiagnostic({ channelLabel: label, result });
    } catch (e) {
      const label = target.name.trim() || imPlatformLabel(target.kind, isZh);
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

  return (
    <section className="briefing-im-panel" aria-label={copy.title}>
      <div className="briefing-im-head">
        <div>
          <h3 className="briefing-im-title">{copy.title}</h3>
          <div className="briefing-im-sub">{copy.subtitle}</div>
        </div>
        <button type="button" className="s-btn" onClick={startNewChannel}>
          <Icon name="plus" size={13} />
          {copy.addChannel}
        </button>
      </div>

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
              {imPlatformLabel(kind, isZh)}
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
              <label className="briefing-im-field" htmlFor={fieldId("chatId")}>
                <span>{copy.chatId}</span>
                <input
                  id={fieldId("chatId")}
                  className="s-text-input briefing-im-input-mono"
                  type="text"
                  value={draft.chatId}
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, chatId: e.target.value }))
                  }
                  placeholder="-1001234567890"
                />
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
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, botToken: e.target.value }))
                  }
                  placeholder="123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11"
                />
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
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, apiBaseUrl: e.target.value }))
                  }
                  placeholder="https://api.telegram.org"
                />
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
              <label className="briefing-im-field" htmlFor={fieldId("secret")}>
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
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, webhookUrl: e.target.value }))
                  }
                  placeholder={
                    draft.kind === "feishu"
                      ? "https://open.feishu.cn/open-apis/bot/v2/hook/..."
                      : "https://oapi.dingtalk.com/robot/send?access_token=..."
                  }
                />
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
                onChange={(e) =>
                  setDraft((p) => ({ ...p, webhookUrl: e.target.value }))
                }
                placeholder={
                  draft.kind === "discord"
                    ? "https://discord.com/api/webhooks/..."
                    : "https://hooks.slack.com/services/..."
                }
              />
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
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, barkDeviceKey: e.target.value }))
                  }
                  placeholder="your-bark-device-key"
                />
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
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, barkServerUrl: e.target.value }))
                  }
                  placeholder="https://api.day.app"
                />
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
                  onChange={(e) =>
                    setDraft((p) => ({ ...p, barkIcon: e.target.value }))
                  }
                  placeholder="https://example.com/icon.png"
                />
              </label>
            </>
          )}
        </div>

        <div className="briefing-im-form-footer">
          {draft.kind === "feishu" && (
            <label className="briefing-im-check" htmlFor={fieldId("useCard")}>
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
            <label className="briefing-im-check" htmlFor={fieldId("useEmbed")}>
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

      {/* Inline diagnostic banner */}
      {diagnostic && (
        <div
          className={`briefing-im-banner ${diagnostic.result.ok ? "ok" : "error"}`}
          role={diagnostic.result.ok ? "status" : "alert"}
        >
          <Icon name={diagnostic.result.ok ? "check" : "alert"} size={14} />
          <span>
            {diagnostic.result.ok
              ? `${copy.testOkPrefix}${diagnostic.channelLabel} ${copy.testOkSuffix}（${diagnostic.result.latencyMs}ms）`
              : `${copy.testFailPrefix}${diagnostic.channelLabel} — ${diagnostic.result.error || diagnostic.result.message}（${diagnostic.result.latencyMs}ms）`}
          </span>
        </div>
      )}

      {/* Saved channels list */}
      {savedChannels.length === 0 ? (
        <div className="briefing-im-empty">{copy.emptyList}</div>
      ) : (
        <div className="briefing-im-list">
          {savedChannels.map((ch) => {
            const chunkHint = imPlatformChunkHint(ch.kind, isZh);
            return (
              <div
                key={ch.id}
                className={`briefing-im-row ${ch.enabled ? "" : "disabled"}`}
              >
                <div className="briefing-im-row-info">
                  <span className="briefing-im-row-name">
                    {imPlatformLabel(ch.kind, isZh)} · {ch.name || ch.id}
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
                    onClick={() => void handleDeleteChannel(ch)}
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
