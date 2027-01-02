import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import {
  BRIEFING_PROFILE_IDS,
  type BriefingEngineConfig,
  type BriefingProfileId,
  defaultBriefingEngineConfig,
  MAX_FOCUS_INSTRUCTION_CHARS,
  normalizeProfileId,
  withUpdatedScheduleOverride,
} from "../lib/briefingProfiles";
import { getBriefingProfilesCopy } from "../lib/briefingProfilesI18n";
import {
  BRIEFING_DAY_OPTIONS,
  formatBriefingScopeKey,
  resolveBriefingScope,
} from "../lib/briefingScope";
import { persistedErrorText } from "../lib/errors";
import { parseIntegrations } from "../lib/integrations";
import {
  consumeSettingsScrollTarget,
  dispatchOpenSettings,
  requestSettingsScrollTarget,
  SETTINGS_OPEN_EVENT,
} from "../lib/settingsNav";
import { reportError, toast, useToasts, withUndo } from "../toast";
import type {
  BriefingCadence,
  BriefingSchedule,
  BriefingScheduleInput,
  BriefingSmtpConfig,
} from "../types";
import BriefingChannelsPanel, {
  type BriefingLocale,
  imPlatformLabel,
  resolveBriefingLocale,
} from "./BriefingChannelsPanel";
import { BriefingScopeOptions } from "./BriefingScopeOptions";
import Icon from "./Icon";

const LEGACY_BRIEFING_ERROR_CODES: Record<string, string> = {
  "AI response was incomplete": "aiIncompleteResponse",
  "AI returned an empty briefing": "aiEmptyResponse",
};

function getScheduleImCopy(locale: BriefingLocale) {
  if (locale === "zh") {
    return {
      nativeChannels: "原生推送渠道",
      hideManager: "收起渠道管理",
      manageChannels: "+ 管理渠道",
      noChannelsHint:
        "尚未配置原生 IM 渠道（支持 Telegram、飞书、钉钉、Discord、Slack、Bark）。",
      hideChannels: "收起渠道配置",
      configureChannels: "配置原生渠道",
      disabledTag: "已停用",
      deletedTag: "已删除",
      removeInvalidChannel: (label: string) => `移除失效渠道：${label}`,
      activeImCount: (count: number) => `${count} 个原生渠道`,
      invalidImCount: (count: number) => `${count} 个失效渠道引用`,
    };
  }
  if (locale === "ja") {
    return {
      nativeChannels: "ネイティブ通知チャネル",
      hideManager: "チャネル管理を閉じる",
      manageChannels: "+ チャネル管理",
      noChannelsHint:
        "ネイティブ IM チャネルはまだ設定されていません（Telegram、Feishu、DingTalk、Discord、Slack、Bark に対応）。",
      hideChannels: "チャネル設定を閉じる",
      configureChannels: "チャネルを設定",
      disabledTag: "無効",
      deletedTag: "削除済み",
      removeInvalidChannel: (label: string) => `無効なチャネルを削除: ${label}`,
      activeImCount: (count: number) => `ネイティブチャネル ${count} 件`,
      invalidImCount: (count: number) => `無効なチャネル参照 ${count} 件`,
    };
  }
  return {
    nativeChannels: "Native Push Channels",
    hideManager: "Hide Manager",
    manageChannels: "+ Manage Channels",
    noChannelsHint:
      "No native IM channels configured yet (Telegram, Feishu, DingTalk, Discord, Slack, Bark).",
    hideChannels: "Hide Channels",
    configureChannels: "Configure Channels",
    disabledTag: "Disabled",
    deletedTag: "Deleted",
    removeInvalidChannel: (label: string) =>
      `Remove inactive channel: ${label}`,
    activeImCount: (count: number) =>
      `${count} IM ${count === 1 ? "channel" : "channels"}`,
    invalidImCount: (count: number) =>
      `${count} inactive IM ${count === 1 ? "ref" : "refs"}`,
  };
}

function formatScheduleError(
  raw: string,
  translate: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const mapped = LEGACY_BRIEFING_ERROR_CODES[raw.trim()] ?? raw;
  return persistedErrorText(mapped, translate);
}

const WEEKDAY_KEYS = [
  "briefing.weekdays.sun",
  "briefing.weekdays.mon",
  "briefing.weekdays.tue",
  "briefing.weekdays.wed",
  "briefing.weekdays.thu",
  "briefing.weekdays.fri",
  "briefing.weekdays.sat",
] as const;

export function computeNextRunLabel(
  schedule: BriefingSchedule,
  t: (key: string, opts?: Record<string, unknown>) => string,
  now = new Date(),
): string {
  if (!schedule.enabled) return t("briefing.schedule.paused");
  const [hhStr, mmStr] = schedule.timeOfDay.split(":");
  const hh = Number(hhStr);
  const mm = Number(mmStr);
  if (Number.isNaN(hh) || Number.isNaN(mm)) return schedule.timeOfDay;

  const candidate = new Date(now);
  candidate.setHours(hh, mm, 0, 0);

  if (schedule.cadence === "weekly") {
    const targetDow = schedule.dayOfWeek ?? 0;
    let diff = (targetDow - candidate.getDay() + 7) % 7;
    if (diff === 0 && candidate <= now) diff = 7;
    candidate.setDate(candidate.getDate() + diff);
  } else if (candidate <= now) {
    candidate.setDate(candidate.getDate() + 1);
  }

  const sameDay =
    candidate.getFullYear() === now.getFullYear() &&
    candidate.getMonth() === now.getMonth() &&
    candidate.getDate() === now.getDate();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const isTomorrow =
    candidate.getFullYear() === tomorrow.getFullYear() &&
    candidate.getMonth() === tomorrow.getMonth() &&
    candidate.getDate() === tomorrow.getDate();

  const time = schedule.timeOfDay;
  if (sameDay) return t("briefing.schedule.nextToday", { time });
  if (isTomorrow) return t("briefing.schedule.nextTomorrow", { time });
  const wd = t(WEEKDAY_KEYS[candidate.getDay()] ?? WEEKDAY_KEYS[0]);
  return t("briefing.schedule.nextWeekday", { weekday: wd, time });
}

interface BriefingSchedulesPanelProps {
  /** Prefill values when creating a new schedule from AIBriefingView. */
  defaultDays?: number;
  defaultScopeKey?: string;
  /** Whether to show SMTP email server configuration (used in Settings). */
  showSmtp?: boolean;
  /** Optional close callback when displayed as a drawer or standalone panel. */
  onClose?: () => void;
  /** Hide the internal heading row when rendered inside BriefingScheduleModal. */
  hideHeader?: boolean;
}

export default function BriefingSchedulesPanel({
  defaultDays = 1,
  defaultScopeKey = "unread",
  showSmtp = false,
  onClose,
  hideHeader = false,
}: BriefingSchedulesPanelProps) {
  const { t, i18n } = useTranslation();
  const locale = resolveBriefingLocale(i18n.language);
  const imCopy = getScheduleImCopy(locale);
  const qc = useQueryClient();

  const folders = useQuery({ queryKey: ["folders"], queryFn: api.listFolders });
  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  const schedules = useQuery({
    queryKey: ["briefing-schedules"],
    queryFn: api.briefingListSchedules,
  });
  const integrationsRaw = useQuery({
    queryKey: ["setting", "integrations"],
    queryFn: () => api.getSetting("integrations"),
  });
  const imChannelsQuery = useQuery({
    queryKey: ["briefing-im-channels"],
    queryFn: async () => {
      try {
        const res = await api.briefingListImChannels();
        return Array.isArray(res) ? res : [];
      } catch {
        return [];
      }
    },
  });
  const smtpQuery = useQuery({
    queryKey: ["briefing-smtp"],
    queryFn: api.briefingGetSmtpConfig,
  });
  const engineConfigQuery = useQuery({
    queryKey: ["briefing-engine-config"],
    queryFn: async () => {
      try {
        return await api.briefingGetEngineConfig();
      } catch {
        return defaultBriefingEngineConfig();
      }
    },
  });
  const profilesCopy = getBriefingProfilesCopy(i18n.language);
  const scheduleOverrides = engineConfigQuery.data?.scheduleOverrides ?? {};
  const smtpBoxRef = useRef<HTMLDivElement>(null);
  const [showImManager, setShowImManager] = useState(false);

  const imChannels = imChannelsQuery.data ?? [];
  const imChannelById = useMemo(
    () => new Map(imChannels.map((c) => [c.id, c])),
    [imChannels],
  );
  const enabledImChannels = useMemo(
    () => imChannels.filter((c) => c.enabled),
    [imChannels],
  );

  const customWebhooks = useMemo(() => {
    const parsed = parseIntegrations(integrationsRaw.data ?? null);
    return parsed.customs.filter((c) => c.kind === "webhook");
  }, [integrationsRaw.data]);

  const [editingId, setEditingId] = useState<number | "new" | null>(null);
  const [saving, setSaving] = useState(false);
  const [pendingDeleteIds, setPendingDeleteIds] = useState<Set<number>>(
    () => new Set(),
  );

  // Schedule editor form state
  const [name, setName] = useState("");
  const [cadence, setCadence] = useState<BriefingCadence>("daily");
  const [timeOfDay, setTimeOfDay] = useState("07:30");
  const [dayOfWeek, setDayOfWeek] = useState<number>(0);
  const [scopeKey, setScopeKey] = useState<string>(defaultScopeKey);
  const [days, setDays] = useState<number>(defaultDays);
  const [backfillDays, setBackfillDays] = useState<number>(3);
  const [autoBackfill, setAutoBackfill] = useState<boolean>(true);
  const [webhookIds, setWebhookIds] = useState<string[]>([]);
  const [emailTo, setEmailTo] = useState<string>("");
  const [scheduleProfile, setScheduleProfile] = useState<
    BriefingProfileId | ""
  >("");
  const [scheduleFocus, setScheduleFocus] = useState<string>("");

  // SMTP config state (when showSmtp is true)
  const [smtp, setSmtp] = useState<BriefingSmtpConfig>({
    enabled: false,
    host: "",
    port: 587,
    username: "",
    password: "",
    from: "",
    useTls: false,
    starttls: true,
  });
  const [smtpTestTo, setSmtpTestTo] = useState("");
  const [smtpBusy, setSmtpBusy] = useState(false);

  useEffect(() => {
    if (smtpQuery.data) {
      setSmtp(smtpQuery.data);
    }
  }, [smtpQuery.data]);

  useEffect(() => {
    if (!showSmtp) return;
    const scrollIfRequested = () => {
      if (!consumeSettingsScrollTarget("briefing-smtp-section")) return;
      const el = smtpBoxRef.current;
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
      }
    };
    scrollIfRequested();
    window.addEventListener(SETTINGS_OPEN_EVENT, scrollIfRequested);
    return () => {
      window.removeEventListener(SETTINGS_OPEN_EVENT, scrollIfRequested);
    };
  }, [showSmtp]);

  const smtpLoaded = smtpQuery.isSuccess;
  const smtpReady = Boolean(smtp.enabled && smtp.host.trim());

  const openSmtpSettings = () => {
    requestSettingsScrollTarget("briefing-smtp-section");
    dispatchOpenSettings("ai");
  };

  const openNewForm = () => {
    const resolved = resolveBriefingScope(
      defaultScopeKey,
      folders.data ?? [],
      feeds.data ?? [],
      t,
    );
    setEditingId("new");
    setName(`${resolved.scopeLabel} · ${defaultDays}d`);
    setCadence("daily");
    setTimeOfDay("07:30");
    setDayOfWeek(0);
    setScopeKey(defaultScopeKey);
    setDays(defaultDays);
    setBackfillDays(3);
    setAutoBackfill(true);
    setWebhookIds([]);
    setEmailTo("");
    setScheduleProfile("");
    setScheduleFocus("");
  };

  const openEditForm = (s: BriefingSchedule) => {
    const ov = scheduleOverrides[String(s.id)];
    setEditingId(s.id);
    setName(s.name);
    setCadence(s.cadence === "weekly" ? "weekly" : "daily");
    setTimeOfDay(s.timeOfDay);
    setDayOfWeek(s.dayOfWeek ?? 0);
    setScopeKey(formatBriefingScopeKey(s));
    setDays(s.days);
    setBackfillDays(s.backfillDays);
    setAutoBackfill(s.backfillDays > 0 ? s.autoBackfill : false);
    setWebhookIds(s.webhookIds);
    setEmailTo(s.emailTo);
    setScheduleProfile(ov?.profile ? normalizeProfileId(ov.profile) : "");
    setScheduleFocus(ov?.focusInstruction ?? "");
  };

  const toggleWebhook = (id: string) => {
    setWebhookIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const saveSchedule = async () => {
    setSaving(true);
    try {
      const scope = resolveBriefingScope(
        scopeKey,
        folders.data ?? [],
        feeds.data ?? [],
        t,
      );
      const existing =
        typeof editingId === "number"
          ? (schedules.data ?? []).find((x) => x.id === editingId)
          : null;
      const clampedBackfillDays = Math.max(0, Math.min(7, backfillDays));
      const input: BriefingScheduleInput = {
        name: name.trim() || `${scope.scopeLabel} · ${days}d`,
        cadence,
        timeOfDay,
        dayOfWeek: cadence === "weekly" ? dayOfWeek : null,
        scopeKind: scope.scopeKind,
        folderId: scope.folderId,
        feedId: scope.feedId,
        scopeLabel: scope.scopeLabel,
        days,
        enabled: existing ? existing.enabled : true,
        backfillDays: clampedBackfillDays,
        autoBackfill: clampedBackfillDays > 0 ? autoBackfill : false,
        webhookIds,
        emailTo: emailTo.trim(),
      };
      let savedSchedule: BriefingSchedule;
      if (typeof editingId === "number") {
        savedSchedule = await api.briefingUpdateSchedule(editingId, input);
        toast.show(t("briefing.schedule.updated"));
      } else {
        savedSchedule = await api.briefingCreateSchedule(input);
        toast.show(t("briefing.schedule.created"));
      }
      try {
        const baseCfg =
          qc.getQueryData<BriefingEngineConfig>(["briefing-engine-config"]) ??
          defaultBriefingEngineConfig();
        const nextCfg = withUpdatedScheduleOverride(
          baseCfg,
          savedSchedule.id,
          scheduleProfile ? normalizeProfileId(scheduleProfile) : null,
          scheduleFocus,
        );
        const persistedCfg = await api.briefingSaveEngineConfig(nextCfg);
        qc.setQueryData(["briefing-engine-config"], persistedCfg);
      } catch {
        // Schedule itself succeeded; don't block closing the form if config save fails.
      }
      if (input.emailTo && smtpLoaded && !smtpReady) {
        useToasts.getState().push({
          text: t("briefing.delivery.smtpDisabledSaveWarn"),
          tone: "default",
          priority: "high",
          duration: 6000,
          action: !showSmtp
            ? {
                label: t("briefing.delivery.configureSmtp"),
                run: openSmtpSettings,
              }
            : undefined,
        });
      }
      setEditingId(null);
      await qc.invalidateQueries({ queryKey: ["briefing-schedules"] });
      await qc.invalidateQueries({ queryKey: ["briefing-gaps"] });
    } catch (e) {
      reportError(e);
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (s: BriefingSchedule) => {
    try {
      await api.briefingToggleSchedule(s.id, !s.enabled);
      await qc.invalidateQueries({ queryKey: ["briefing-schedules"] });
      await qc.invalidateQueries({ queryKey: ["briefing-gaps"] });
    } catch (e) {
      reportError(e);
    }
  };

  const deleteSchedule = (id: number) => {
    if (pendingDeleteIds.has(id)) return;
    withUndo({
      text: t("briefing.schedule.deleted"),
      apply: () => {
        setPendingDeleteIds((prev) => {
          const next = new Set(prev);
          next.add(id);
          return next;
        });
        setEditingId((prev) => (prev === id ? null : prev));
      },
      commit: () => {
        api
          .briefingDeleteSchedule(id)
          .then(async () => {
            try {
              const current = qc.getQueryData<BriefingEngineConfig>([
                "briefing-engine-config",
              ]);
              if (current?.scheduleOverrides?.[String(id)]) {
                const scheduleOverrides = { ...current.scheduleOverrides };
                delete scheduleOverrides[String(id)];
                const persisted = await api.briefingSaveEngineConfig({
                  ...current,
                  scheduleOverrides,
                });
                qc.setQueryData(["briefing-engine-config"], persisted);
              }
            } catch {
              // Schedule deletion succeeded; stale override cleanup is best-effort.
            }
            await qc.invalidateQueries({ queryKey: ["briefing-schedules"] });
            await qc.invalidateQueries({ queryKey: ["briefing-gaps"] });
            setPendingDeleteIds((prev) => {
              if (!prev.has(id)) return prev;
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
          })
          .catch((e) => {
            setPendingDeleteIds((prev) => {
              if (!prev.has(id)) return prev;
              const next = new Set(prev);
              next.delete(id);
              return next;
            });
            reportError(e);
          });
      },
      revert: () => {
        setPendingDeleteIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      },
    });
  };

  const saveSmtp = async () => {
    setSmtpBusy(true);
    try {
      await api.briefingSaveSmtpConfig(smtp);
      await qc.invalidateQueries({ queryKey: ["briefing-smtp"] });
      toast.show(t("briefing.smtp.saved"));
    } catch (e) {
      reportError(e);
    } finally {
      setSmtpBusy(false);
    }
  };

  const testSmtp = async () => {
    setSmtpBusy(true);
    try {
      await api.briefingTestSmtp(smtp, smtpTestTo.trim() || null);
      toast.show(t("briefing.smtp.testOk"));
    } catch (e) {
      reportError(e);
    } finally {
      setSmtpBusy(false);
    }
  };

  const boundInvalidImRefs = useMemo(() => {
    const out: Array<{
      targetId: string;
      status: "disabled" | "deleted";
      label: string;
    }> = [];
    for (const wid of webhookIds) {
      if (!wid.startsWith("im:")) continue;
      const rawId = wid.slice(3);
      const found = imChannelById.get(rawId);
      if (found && found.enabled) continue;
      if (found) {
        out.push({
          targetId: wid,
          status: "disabled",
          label: `${imPlatformLabel(found.kind, locale)} · ${found.name || found.id}`,
        });
      } else {
        out.push({
          targetId: wid,
          status: "deleted",
          label: rawId,
        });
      }
    }
    return out;
  }, [webhookIds, imChannelById, locale]);

  const visibleList = useMemo(
    () => (schedules.data ?? []).filter((s) => !pendingDeleteIds.has(s.id)),
    [schedules.data, pendingDeleteIds],
  );

  return (
    <div className="briefing-schedules-panel">
      {hideHeader ? (
        editingId === null && (
          <div className="briefing-schedule-modal-toolbar">
            <button
              type="button"
              className="s-btn primary"
              onClick={openNewForm}
            >
              <Icon name="plus" size={13} />
              {t("briefing.schedule.add")}
            </button>
          </div>
        )
      ) : (
        <div className="briefing-schedules-head">
          <div>
            <div className="briefing-schedules-title">
              {t("briefing.schedule.title")}
            </div>
            <div className="briefing-schedules-sub">
              {t("briefing.schedule.subtitle")}
            </div>
          </div>
          <div className="briefing-schedules-actions">
            {editingId === null && (
              <button
                type="button"
                className="s-btn primary"
                onClick={openNewForm}
              >
                <Icon name="plus" size={13} />
                {t("briefing.schedule.add")}
              </button>
            )}
            {onClose && (
              <button
                type="button"
                className="icon-btn-sm"
                aria-label={t("common.close")}
                onClick={onClose}
              >
                <Icon name="x" size={14} />
              </button>
            )}
          </div>
        </div>
      )}

      {editingId !== null && (
        <div className="briefing-schedule-form">
          <div className="briefing-schedule-grid">
            <label className="briefing-field">
              <span>{t("briefing.schedule.name")}</span>
              <input
                className="s-text-input"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("briefing.schedule.namePlaceholder")}
              />
            </label>

            <label className="briefing-field">
              <span>{t("briefing.schedule.cadence")}</span>
              <select
                className="s-select"
                value={cadence}
                onChange={(e) => setCadence(e.target.value as BriefingCadence)}
              >
                <option value="daily">{t("briefing.schedule.daily")}</option>
                <option value="weekly">{t("briefing.schedule.weekly")}</option>
              </select>
            </label>

            <label className="briefing-field">
              <span>{t("briefing.schedule.time")}</span>
              <input
                className="s-text-input"
                type="time"
                value={timeOfDay}
                onChange={(e) => setTimeOfDay(e.target.value)}
              />
            </label>

            {cadence === "weekly" && (
              <label className="briefing-field">
                <span>{t("briefing.schedule.weekday")}</span>
                <select
                  className="s-select"
                  value={dayOfWeek}
                  onChange={(e) => setDayOfWeek(Number(e.target.value))}
                >
                  {WEEKDAY_KEYS.map((k, idx) => (
                    <option key={k} value={idx}>
                      {t(k)}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="briefing-field">
              <span>{t("briefing.scope")}</span>
              <select
                className="s-select"
                value={scopeKey}
                onChange={(e) => setScopeKey(e.target.value)}
              >
                <BriefingScopeOptions
                  folders={folders.data ?? []}
                  feeds={feeds.data ?? []}
                  t={t}
                />
              </select>
            </label>

            <label className="briefing-field">
              <span>{t("briefing.timeRange")}</span>
              <select
                className="s-select"
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
              >
                {BRIEFING_DAY_OPTIONS.map((d) => (
                  <option key={d} value={d}>
                    {t(`briefing.days${d}`)}
                  </option>
                ))}
              </select>
            </label>

            <label className="briefing-field">
              <span>{t("briefing.schedule.backfillDays")}</span>
              <select
                className="s-select"
                value={backfillDays}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setBackfillDays(next);
                  if (next === 0) setAutoBackfill(false);
                }}
              >
                {[0, 1, 2, 3, 5, 7].map((d) => (
                  <option key={d} value={d}>
                    {d === 0
                      ? t("briefing.schedule.backfillOff")
                      : t("briefing.schedule.backfillWindow", { count: d })}
                  </option>
                ))}
              </select>
            </label>

            <label className="briefing-field briefing-field-check">
              <input
                type="checkbox"
                checked={backfillDays > 0 && autoBackfill}
                disabled={backfillDays === 0}
                onChange={(e) => setAutoBackfill(e.target.checked)}
              />
              <span>{t("briefing.schedule.autoBackfill")}</span>
            </label>

            <label className="briefing-field">
              <span>{profilesCopy.scheduleProfileLabel}</span>
              <select
                className="s-select"
                value={scheduleProfile}
                onChange={(e) =>
                  setScheduleProfile(
                    e.target.value ? normalizeProfileId(e.target.value) : "",
                  )
                }
              >
                <option value="">{profilesCopy.scheduleProfileInherit}</option>
                {BRIEFING_PROFILE_IDS.map((pid) => (
                  <option key={pid} value={pid}>
                    {profilesCopy.profiles[pid].label}
                  </option>
                ))}
              </select>
            </label>

            <label className="briefing-field briefing-field-wide">
              <span>{profilesCopy.scheduleFocusLabel}</span>
              <input
                className="s-text-input"
                type="text"
                maxLength={MAX_FOCUS_INSTRUCTION_CHARS}
                value={scheduleFocus}
                onChange={(e) =>
                  setScheduleFocus(
                    e.target.value.slice(0, MAX_FOCUS_INSTRUCTION_CHARS),
                  )
                }
                placeholder={profilesCopy.scheduleFocusPlaceholder}
              />
            </label>
          </div>

          <div className="briefing-delivery-fields">
            <div className="briefing-field">
              <span>{imCopy.nativeChannels}</span>
              {enabledImChannels.length > 0 || boundInvalidImRefs.length > 0 ? (
                <div className="briefing-im-chips">
                  {enabledImChannels.map((ch) => {
                    const targetId = `im:${ch.id}`;
                    const active = webhookIds.includes(targetId);
                    return (
                      <button
                        key={ch.id}
                        type="button"
                        aria-pressed={active}
                        className={`briefing-im-chip ${active ? "active" : ""}`}
                        onClick={() => toggleWebhook(targetId)}
                      >
                        {active && <Icon name="check" size={12} />}
                        {imPlatformLabel(ch.kind, locale)} · {ch.name || ch.id}
                      </button>
                    );
                  })}
                  {boundInvalidImRefs.map((ref) => {
                    const statusText =
                      ref.status === "disabled"
                        ? imCopy.disabledTag
                        : imCopy.deletedTag;
                    const chipLabel = `${ref.label} (${statusText})`;
                    return (
                      <button
                        key={ref.targetId}
                        type="button"
                        aria-pressed={true}
                        aria-label={imCopy.removeInvalidChannel(chipLabel)}
                        title={imCopy.removeInvalidChannel(chipLabel)}
                        className="briefing-im-chip"
                        style={{
                          borderColor: "var(--danger-line)",
                          background: "var(--danger-soft)",
                          color: "var(--danger)",
                        }}
                        onClick={() => toggleWebhook(ref.targetId)}
                      >
                        <Icon name="alert" size={12} />
                        <span>{chipLabel}</span>
                        <Icon name="x" size={11} />
                      </button>
                    );
                  })}
                  {!showSmtp && (
                    <button
                      type="button"
                      className="briefing-im-chip"
                      onClick={() => setShowImManager((prev) => !prev)}
                    >
                      {showImManager
                        ? imCopy.hideManager
                        : imCopy.manageChannels}
                    </button>
                  )}
                </div>
              ) : (
                <div className="briefing-delivery-hint">
                  <span className="briefing-delivery-hint-text">
                    {imCopy.noChannelsHint}
                  </span>
                  {!showSmtp && (
                    <button
                      type="button"
                      className="s-btn"
                      onClick={() => setShowImManager((prev) => !prev)}
                    >
                      {showImManager
                        ? imCopy.hideChannels
                        : imCopy.configureChannels}
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="briefing-field">
              <span>{t("briefing.delivery.webhooks")}</span>
              {customWebhooks.length > 0 ? (
                <div className="briefing-webhook-chips">
                  {customWebhooks.map((wh) => {
                    const active = webhookIds.includes(wh.id);
                    return (
                      <button
                        key={wh.id}
                        type="button"
                        aria-pressed={active}
                        className={`briefing-chip ${active ? "active" : ""}`}
                        onClick={() => toggleWebhook(wh.id)}
                      >
                        {wh.name || wh.id}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div className="briefing-delivery-hint">
                  <span className="briefing-delivery-hint-text">
                    {t("briefing.delivery.noWebhooksHint")}
                  </span>
                  <button
                    type="button"
                    className="s-btn"
                    onClick={() => dispatchOpenSettings("integrations")}
                  >
                    {t("briefing.delivery.setupWebhook")}
                  </button>
                </div>
              )}
            </div>

            <div className="briefing-field">
              <label className="briefing-field">
                <span>{t("briefing.delivery.emailTo")}</span>
                <input
                  className="s-text-input"
                  type="text"
                  value={emailTo}
                  onChange={(e) => setEmailTo(e.target.value)}
                  placeholder="you@example.com"
                />
              </label>
              {smtpLoaded && smtpReady && (
                <div className="briefing-delivery-hint ok" role="status">
                  <span className="briefing-delivery-hint-text">
                    <Icon name="check" size={12} />
                    {t("briefing.delivery.smtpReady")}
                  </span>
                </div>
              )}
              {smtpLoaded && !smtpReady && (
                <div className="briefing-delivery-hint warn" role="status">
                  <span className="briefing-delivery-hint-text">
                    <Icon name="alert" size={12} />
                    {t("briefing.delivery.smtpDisabledHint")}
                  </span>
                  {!showSmtp && (
                    <button
                      type="button"
                      className="s-btn"
                      onClick={openSmtpSettings}
                    >
                      {t("briefing.delivery.configureSmtp")}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="briefing-form-footer">
            <button
              type="button"
              className="s-btn"
              onClick={() => setEditingId(null)}
              disabled={saving}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="s-btn primary"
              onClick={saveSchedule}
              disabled={saving}
            >
              {t("common.save")}
            </button>
          </div>
        </div>
      )}

      {schedules.isLoading && editingId === null ? (
        <div className="briefing-schedules-state" role="status">
          {t("common.loading")}
        </div>
      ) : schedules.isError && editingId === null ? (
        <div className="briefing-schedules-state is-error" role="alert">
          <span>{t("common.loadFailed")}</span>
          <button
            type="button"
            className="s-btn"
            onClick={() => void schedules.refetch()}
            disabled={schedules.isFetching}
          >
            {t("common.retry")}
          </button>
        </div>
      ) : visibleList.length === 0 && editingId === null ? (
        <div className="briefing-schedules-empty">
          {t("briefing.schedule.empty")}
        </div>
      ) : (
        <div className="briefing-schedule-list">
          {visibleList.map((s) => (
            <div
              key={s.id}
              className={`briefing-schedule-row ${s.enabled ? "" : "paused"}`}
            >
              <div className="briefing-schedule-info">
                <div className="briefing-schedule-name">
                  <span>{s.name}</span>
                  <span className="briefing-schedule-badge">
                    {s.cadence === "weekly"
                      ? `${t(WEEKDAY_KEYS[s.dayOfWeek ?? 0] ?? WEEKDAY_KEYS[0])} ${s.timeOfDay}`
                      : `${t("briefing.schedule.daily")} · ${s.timeOfDay}`}
                  </span>
                  {scheduleOverrides[String(s.id)]?.profile && (
                    <span
                      className="briefing-schedule-badge briefing-schedule-profile-badge"
                      title={
                        scheduleOverrides[String(s.id)]?.focusInstruction ||
                        undefined
                      }
                    >
                      {
                        profilesCopy.profiles[
                          normalizeProfileId(
                            scheduleOverrides[String(s.id)]?.profile,
                          )
                        ].shortLabel
                      }
                    </span>
                  )}
                  {s.lastStatus === "error" && (
                    <span
                      className="briefing-status-pill error"
                      title={
                        s.lastError
                          ? formatScheduleError(s.lastError, t)
                          : undefined
                      }
                    >
                      {t("briefing.schedule.statusError")}
                    </span>
                  )}
                </div>
                <div className="briefing-schedule-meta">
                  <span>
                    {s.scopeLabel} · {s.days}d
                  </span>
                  <span>·</span>
                  <span>{computeNextRunLabel(s, t)}</span>
                  {(() => {
                    let activeImCount = 0;
                    let invalidImCount = 0;
                    let customCount = 0;
                    for (const id of s.webhookIds) {
                      if (id.startsWith("im:")) {
                        const ch = imChannelById.get(id.slice(3));
                        if (ch?.enabled) {
                          activeImCount += 1;
                        } else {
                          invalidImCount += 1;
                        }
                      } else {
                        customCount += 1;
                      }
                    }
                    return (
                      <>
                        {activeImCount > 0 && (
                          <>
                            <span>·</span>
                            <span>{imCopy.activeImCount(activeImCount)}</span>
                          </>
                        )}
                        {invalidImCount > 0 && (
                          <>
                            <span>·</span>
                            <span className="briefing-status-pill error">
                              {imCopy.invalidImCount(invalidImCount)}
                            </span>
                          </>
                        )}
                        {customCount > 0 && (
                          <>
                            <span>·</span>
                            <span>
                              {t("briefing.delivery.webhookCount", {
                                count: customCount,
                              })}
                            </span>
                          </>
                        )}
                      </>
                    );
                  })()}
                  {s.emailTo.trim() && (
                    <>
                      <span>·</span>
                      <span>{t("briefing.delivery.emailBadge")}</span>
                    </>
                  )}
                </div>
                {s.lastStatus === "error" && s.lastError && (
                  <div className="briefing-schedule-error-banner" role="alert">
                    <Icon name="alert" size={12} />
                    <span>{formatScheduleError(s.lastError, t)}</span>
                  </div>
                )}
              </div>
              <div className="briefing-schedule-row-actions">
                <button
                  type="button"
                  className="s-btn"
                  onClick={() => toggleEnabled(s)}
                >
                  {s.enabled
                    ? t("briefing.schedule.pause")
                    : t("briefing.schedule.resume")}
                </button>
                <button
                  type="button"
                  className="s-btn"
                  onClick={() => openEditForm(s)}
                >
                  {t("common.edit")}
                </button>
                <button
                  type="button"
                  className="icon-btn-sm"
                  aria-label={t("common.delete")}
                  title={t("common.delete")}
                  onClick={() => deleteSchedule(s.id)}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {(showSmtp || showImManager) && <BriefingChannelsPanel />}

      {showSmtp && (
        <div
          id="briefing-smtp-section"
          ref={smtpBoxRef}
          className="briefing-smtp-box"
        >
          <div className="briefing-schedules-head">
            <div>
              <div className="briefing-schedules-title">
                {t("briefing.smtp.title")}
              </div>
              <div className="briefing-schedules-sub">
                {t("briefing.smtp.subtitle")}
              </div>
            </div>
            <label className="briefing-field-check">
              <input
                type="checkbox"
                checked={smtp.enabled}
                onChange={(e) =>
                  setSmtp((prev) => ({ ...prev, enabled: e.target.checked }))
                }
              />
              <span>{t("briefing.smtp.enable")}</span>
            </label>
          </div>
          {smtp.enabled && (
            <>
              <div className="briefing-schedule-grid">
                <label className="briefing-field">
                  <span>{t("briefing.smtp.host")}</span>
                  <input
                    className="s-text-input"
                    type="text"
                    value={smtp.host}
                    onChange={(e) =>
                      setSmtp((p) => ({ ...p, host: e.target.value }))
                    }
                    placeholder="smtp.example.com"
                  />
                </label>
                <label className="briefing-field">
                  <span>{t("briefing.smtp.port")}</span>
                  <input
                    className="s-text-input"
                    type="number"
                    value={smtp.port}
                    onChange={(e) =>
                      setSmtp((p) => ({
                        ...p,
                        port: Number(e.target.value) || 587,
                      }))
                    }
                  />
                </label>
                <label className="briefing-field">
                  <span>{t("briefing.smtp.username")}</span>
                  <input
                    className="s-text-input"
                    type="text"
                    value={smtp.username}
                    onChange={(e) =>
                      setSmtp((p) => ({ ...p, username: e.target.value }))
                    }
                  />
                </label>
                <label className="briefing-field">
                  <span>{t("briefing.smtp.password")}</span>
                  <input
                    className="s-text-input"
                    type="password"
                    value={smtp.password}
                    onChange={(e) =>
                      setSmtp((p) => ({ ...p, password: e.target.value }))
                    }
                  />
                </label>
                <label className="briefing-field">
                  <span>{t("briefing.smtp.from")}</span>
                  <input
                    className="s-text-input"
                    type="email"
                    value={smtp.from}
                    onChange={(e) =>
                      setSmtp((p) => ({ ...p, from: e.target.value }))
                    }
                    placeholder="papr@example.com"
                  />
                </label>
                <label className="briefing-field">
                  <span>{t("briefing.smtp.testTo")}</span>
                  <input
                    className="s-text-input"
                    type="email"
                    value={smtpTestTo}
                    onChange={(e) => setSmtpTestTo(e.target.value)}
                    placeholder={smtp.from || "you@example.com"}
                  />
                </label>
                <label className="briefing-field briefing-field-check">
                  <input
                    type="checkbox"
                    checked={smtp.starttls}
                    onChange={(e) =>
                      setSmtp((p) => ({
                        ...p,
                        starttls: e.target.checked,
                        useTls: e.target.checked ? false : p.useTls,
                      }))
                    }
                  />
                  <span>STARTTLS (587)</span>
                </label>
                <label className="briefing-field briefing-field-check">
                  <input
                    type="checkbox"
                    checked={smtp.useTls}
                    onChange={(e) =>
                      setSmtp((p) => ({
                        ...p,
                        useTls: e.target.checked,
                        starttls: e.target.checked ? false : p.starttls,
                      }))
                    }
                  />
                  <span>TLS (465)</span>
                </label>
              </div>
              <div className="briefing-form-footer">
                <button
                  type="button"
                  className="s-btn"
                  onClick={testSmtp}
                  disabled={smtpBusy || !smtp.host.trim()}
                >
                  {t("briefing.smtp.test")}
                </button>
                <button
                  type="button"
                  className="s-btn primary"
                  onClick={saveSmtp}
                  disabled={smtpBusy}
                >
                  {t("common.save")}
                </button>
              </div>
            </>
          )}
          {!smtp.enabled && (
            <div className="briefing-form-footer">
              <button
                type="button"
                className="s-btn"
                onClick={saveSmtp}
                disabled={smtpBusy}
              >
                {t("common.save")}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
