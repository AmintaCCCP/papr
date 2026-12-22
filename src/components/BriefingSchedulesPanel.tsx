import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { parseIntegrations } from "../lib/integrations";
import {
  consumeSettingsScrollTarget,
  dispatchOpenSettings,
  requestSettingsScrollTarget,
  SETTINGS_OPEN_EVENT,
} from "../lib/settingsNav";
import { reportError, toast, useToasts } from "../toast";
import type {
  BriefingCadence,
  BriefingSchedule,
  BriefingScheduleInput,
  BriefingScopeKind,
  BriefingSmtpConfig,
} from "../types";
import Icon from "./Icon";

const DAY_OPTIONS = [1, 3, 7] as const;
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

function scopeKeyFromSchedule(s: BriefingSchedule): string {
  if (s.scopeKind === "folder" && s.folderId != null) {
    return `folder:${s.folderId}`;
  }
  if (s.scopeKind === "feed" && s.feedId != null) {
    return `feed:${s.feedId}`;
  }
  return s.scopeKind || "all";
}

interface BriefingSchedulesPanelProps {
  /** Prefill values when creating a new schedule from AIBriefingView. */
  defaultDays?: number;
  defaultScopeKey?: string;
  /** Whether to show SMTP email server configuration (used in Settings). */
  showSmtp?: boolean;
  /** Optional close callback when displayed as a drawer in AIBriefingView. */
  onClose?: () => void;
}

export default function BriefingSchedulesPanel({
  defaultDays = 1,
  defaultScopeKey = "unread",
  showSmtp = false,
  onClose,
}: BriefingSchedulesPanelProps) {
  const { t } = useTranslation();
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
  const smtpQuery = useQuery({
    queryKey: ["briefing-smtp"],
    queryFn: api.briefingGetSmtpConfig,
  });
  const smtpBoxRef = useRef<HTMLDivElement>(null);

  const customWebhooks = useMemo(() => {
    const parsed = parseIntegrations(integrationsRaw.data ?? null);
    return parsed.customs.filter((c) => c.kind === "webhook");
  }, [integrationsRaw.data]);

  const [editingId, setEditingId] = useState<number | "new" | null>(null);
  const [saving, setSaving] = useState(false);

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

  const resolveScope = (
    key: string,
  ): {
    scopeKind: BriefingScopeKind;
    folderId: number | null;
    feedId: number | null;
    scopeLabel: string;
  } => {
    if (key === "unread") {
      return {
        scopeKind: "unread",
        folderId: null,
        feedId: null,
        scopeLabel: t("smart.unread"),
      };
    }
    if (key === "starred") {
      return {
        scopeKind: "starred",
        folderId: null,
        feedId: null,
        scopeLabel: t("smart.starred"),
      };
    }
    if (key.startsWith("folder:")) {
      const fid = Number(key.slice(7));
      const f = (folders.data ?? []).find((x) => x.id === fid);
      return {
        scopeKind: "folder",
        folderId: fid,
        feedId: null,
        scopeLabel: f?.name ?? t("smart.all"),
      };
    }
    if (key.startsWith("feed:")) {
      const fid = Number(key.slice(5));
      const f = (feeds.data ?? []).find((x) => x.id === fid);
      return {
        scopeKind: "feed",
        folderId: null,
        feedId: fid,
        scopeLabel: f?.title ?? t("smart.all"),
      };
    }
    return {
      scopeKind: "all",
      folderId: null,
      feedId: null,
      scopeLabel: t("smart.all"),
    };
  };

  const openNewForm = () => {
    const resolved = resolveScope(defaultScopeKey);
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
  };

  const openEditForm = (s: BriefingSchedule) => {
    setEditingId(s.id);
    setName(s.name);
    setCadence(s.cadence === "weekly" ? "weekly" : "daily");
    setTimeOfDay(s.timeOfDay);
    setDayOfWeek(s.dayOfWeek ?? 0);
    setScopeKey(scopeKeyFromSchedule(s));
    setDays(s.days);
    setBackfillDays(s.backfillDays);
    setAutoBackfill(s.autoBackfill);
    setWebhookIds(s.webhookIds);
    setEmailTo(s.emailTo);
  };

  const toggleWebhook = (id: string) => {
    setWebhookIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const saveSchedule = async () => {
    setSaving(true);
    try {
      const scope = resolveScope(scopeKey);
      const existing =
        typeof editingId === "number"
          ? (schedules.data ?? []).find((x) => x.id === editingId)
          : null;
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
        backfillDays: Math.max(0, Math.min(7, backfillDays)),
        autoBackfill,
        webhookIds,
        emailTo: emailTo.trim(),
      };
      if (typeof editingId === "number") {
        await api.briefingUpdateSchedule(editingId, input);
        toast.show(t("briefing.schedule.updated"));
      } else {
        await api.briefingCreateSchedule(input);
        toast.show(t("briefing.schedule.created"));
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

  const deleteSchedule = async (id: number) => {
    try {
      await api.briefingDeleteSchedule(id);
      if (editingId === id) setEditingId(null);
      await qc.invalidateQueries({ queryKey: ["briefing-schedules"] });
      await qc.invalidateQueries({ queryKey: ["briefing-gaps"] });
      toast.show(t("briefing.schedule.deleted"));
    } catch (e) {
      reportError(e);
    }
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

  const list = schedules.data ?? [];

  return (
    <div className="briefing-schedules-panel">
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
                <option value="all">{t("smart.all")}</option>
                <option value="unread">{t("smart.unread")}</option>
                <option value="starred">{t("smart.starred")}</option>
                {(folders.data ?? []).map((f) => (
                  <option key={`folder-${f.id}`} value={`folder:${f.id}`}>
                    {f.name}
                  </option>
                ))}
                {(feeds.data ?? []).map((f) => (
                  <option key={`feed-${f.id}`} value={`feed:${f.id}`}>
                    {f.title}
                  </option>
                ))}
              </select>
            </label>

            <label className="briefing-field">
              <span>{t("briefing.timeRange")}</span>
              <select
                className="s-select"
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
              >
                {DAY_OPTIONS.map((d) => (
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
                onChange={(e) => setBackfillDays(Number(e.target.value))}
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
                checked={autoBackfill}
                onChange={(e) => setAutoBackfill(e.target.checked)}
              />
              <span>{t("briefing.schedule.autoBackfill")}</span>
            </label>
          </div>

          <div className="briefing-delivery-fields">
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

      {list.length === 0 && editingId === null ? (
        <div className="briefing-schedules-empty">
          {t("briefing.schedule.empty")}
        </div>
      ) : (
        <div className="briefing-schedule-list">
          {list.map((s) => (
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
                  {s.lastStatus === "error" && (
                    <span
                      className="briefing-status-pill error"
                      title={s.lastError ?? undefined}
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
                  {s.webhookIds.length > 0 && (
                    <>
                      <span>·</span>
                      <span>
                        {t("briefing.delivery.webhookCount", {
                          count: s.webhookIds.length,
                        })}
                      </span>
                    </>
                  )}
                  {s.emailTo.trim() && (
                    <>
                      <span>·</span>
                      <span>{t("briefing.delivery.emailBadge")}</span>
                    </>
                  )}
                </div>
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
