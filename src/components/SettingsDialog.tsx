import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import {
  lazy,
  Suspense,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { type EinkAmbientPreset, useEinkMode } from "../einkMode";
import { useArticleActions } from "../hooks/articleActions";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { usePersistedSetting } from "../hooks/usePersistedSetting";
import { useSpeechVoices } from "../hooks/useSpeechVoices";
import { LANGUAGES, type Language, setLanguage } from "../i18n";
import { errorText, persistedErrorText } from "../lib/errors";
import { feedHost } from "../lib/feedMeta";
import { formatBytes, formatBytesCompact } from "../lib/formatBytes";
import { isComposingKey } from "../lib/ime";
import { NO_AUTOCORRECT } from "../lib/inputProps";
import {
  BUILTIN_KEYS,
  BUILTIN_META,
  type BuiltinConfig,
  type BuiltinKey,
  builtinReady,
  type CustomIntegration,
  type IntegrationSettings,
  MAX_ICON_BYTES,
  MAX_ICON_LENGTH,
  NOTION_MAPPING_FIELDS,
  type NotionFieldMapping,
  type NotionMappingField,
  newIntegrationId,
  normalizeNotionDatabaseId,
  PLACEHOLDERS,
  parseIntegrations,
  resolveIntegrationIcon,
  schemeStaticallyValid,
  WEBHOOK_METHODS,
} from "../lib/integrations";
import { renderQrSvgDataUrl } from "../lib/offlineQrCode";
import {
  parseRulesBackup,
  RULE_BACKUP_FILENAME,
  serializeRulesBackup,
} from "../lib/ruleBackup";
import {
  buildClonedRuleDraft,
  type ClonedRuleDraft,
  filterRules,
  hasActiveRuleFilters,
  type RuleActionFilter,
  type RuleStatusFilter,
} from "../lib/ruleListFilter";
import { getRuleListCopy } from "../lib/ruleListI18n";
import "./RulesListToolbar.css";
import {
  exportSelectedOpmlXml,
  importOpmlFile,
  importSelectedOpmlFeeds,
  isExportableFeed,
  previewOpmlContent,
} from "../lib/opml";
import { registerOverlayEscape } from "../lib/overlay";
import {
  clampXhsMaxDetails,
  effectiveXhsFetchDetails,
  PARSER_FIELDS,
  PARSER_KEYS,
  PARSER_META,
  type ParserConfig,
  type ParserKey,
  type ParsersSettings,
  parseParsers,
  parserReady,
  XHS_DEFAULT_MAX_DETAILS_PER_REFRESH,
  XHS_MAX_DETAILS_PER_REFRESH,
  XHS_MIN_DETAILS_PER_REFRESH,
} from "../lib/parsers";
import { isMac, modCombo } from "../lib/platform";
import {
  ASR_LANGUAGE_OPTIONS,
  asrStageLabelKey,
  CLOUD_ASR_PRESETS,
  getCloudAsrPreset,
} from "../lib/podcastAsr";
import {
  computeExpiresAt,
  formatRuleRemaining,
  isRuleExpired,
  type RuleDurationPreset,
} from "../lib/ruleExpiry";
import { saveTextFile } from "../lib/save";
import {
  getSettingsSection,
  matchesSettingsFilter,
  resolveSettingsSection,
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  type SettingsSectionId,
} from "../lib/settingsNav";
import {
  type CharacterShortcutsMode,
  findConflictsForBinding,
  findShortcutConflicts,
  formatShortcutKey,
  formatShortcutKeys,
  getEffectiveShortcutKeys,
  recordShortcutFromEvent,
  SHORTCUT_BY_ID,
  SHORTCUT_GROUPS,
  type ShortcutId,
} from "../lib/shortcuts";
import { checkForUpdates } from "../lib/updater";
import { usePlayer } from "../player";
import { usePodcastAsr } from "../podcastAsr";
import { type ReflectiveLcdPanel, useReflectiveLcd } from "../reflectiveLcd";
import {
  CUSTOM_CSS_MAX_BYTES,
  type OpenMode,
  type PodcastTab,
  READER_BOUNDS,
  type ReaderTranslationMode,
  resolveMode,
  useUi,
  utf8ByteLength,
} from "../store";
import {
  CLASSIC_THEMES,
  CURATED_THEMES,
  type ThemePresetDefinition,
} from "../themes";
import { reportError, toast } from "../toast";
import type {
  Feed,
  Folder,
  OpmlImportSelection,
  OpmlPreview,
  PlatformAuthStatus,
  PodcastAsrConfig,
  RsshubEngineUpdateInfo,
  Rule,
  RuleAction,
  RuleActionConfig,
  RuleCondition,
  RuleField,
  RuleOpenAction,
  RuleOperator,
  RulePreview,
  RuleRewrite,
  WebxtractEngineUpdateInfo,
} from "../types";
import {
  RULE_ACTIONS,
  RULE_FIELDS,
  RULE_OPEN_ACTIONS,
  RULE_OPERATORS,
} from "../types";
import ConfirmDialog from "./ConfirmDialog";
import CustomFontPicker from "./CustomFontPicker";
import DiagnosticExportSection from "./DiagnosticExportSection";
import FeedAvatar from "./FeedAvatar";
import Icon, { type IconName } from "./Icon";
import { IntegrationIcon } from "./IntegrationIcon";
import McpClientsGroup from "./McpClientsGroup";
import OpmlTransferModal from "./OpmlTransferModal";
import PlatformLogo from "./PlatformLogo";
import SemanticSettingsSection from "./SemanticSettingsSection";
import { Row, Segmented, Select, Slider, Toggle } from "./SettingsControls";
import TinyAsrSettingsPanel from "./TinyAsrSettingsPanel";
import TriageDedupSettingsSection from "./TriageDedupSettingsSection";

const AiSettingsSection = lazy(() => import("./AiSettingsSection"));

interface Props {
  onClose: () => void;
  onToast: (msg: string) => void;
  initialSection?: string;
  onAddFeed: () => void;
  /** Open the RSSHub route marketplace (owned by App, alongside the other
   *  top-level dialogs). */
  onOpenMarketplace: () => void;
  /** Open the Feed Health Auditor modal. */
  onOpenFeedHealth?: () => void;
}

function pickLocaleCopy(
  lang: string,
  copy: { en: string; zh: string; ja: string },
): string {
  const normalized = lang.toLowerCase();
  if (normalized.startsWith("zh")) return copy.zh;
  if (normalized.startsWith("ja")) return copy.ja;
  return copy.en;
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** The app version read from the Tauri bundle config at runtime, cached so the
 *  one IPC round-trip is shared between the sidebar footer and the About pane.
 *  Sourcing it live keeps the displayed version from drifting out of sync with
 *  `tauri.conf.json` the way a hardcoded string does on every release bump. */
let versionPromise: Promise<string> | null = null;
function useAppVersion(): string {
  const [version, setVersion] = useState("");
  useEffect(() => {
    versionPromise ??= getVersion().catch(() => "");
    let live = true;
    versionPromise.then((v) => {
      if (live) setVersion(v);
    });
    return () => {
      live = false;
    };
  }, []);
  return version;
}

export default function SettingsDialog({
  onClose,
  onToast,
  initialSection,
  onAddFeed,
  onOpenMarketplace,
  onOpenFeedHealth,
}: Props) {
  const { t } = useTranslation();
  const [section, setSection] = useState<SettingsSectionId>(() =>
    resolveSettingsSection(initialSection),
  );
  const [filter, setFilter] = useState("");
  const feeds = useQuery({ queryKey: ["feeds"], queryFn: api.listFeeds });
  const folders = useQuery({
    queryKey: ["folders"],
    queryFn: () => api.listFolders().catch(() => [] as Folder[]),
  });
  const windowRef = useRef<HTMLDivElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<Map<SettingsSectionId, HTMLButtonElement>>(new Map());
  const version = useAppVersion();
  useFocusTrap(windowRef);

  // Follow external deep-link changes even if Settings is already open.
  useEffect(() => {
    if (initialSection !== undefined) {
      setSection(resolveSettingsSection(initialSection));
    }
  }, [initialSection]);

  // Escape closes the dialog from anywhere inside it; "/" focuses the sidebar
  // filter when focus is not inside a text field. `isComposingKey` skips keys
  // belonging to an active IME composition.
  useEffect(() => {
    const hasNestedModal = () =>
      Boolean(
        windowRef.current?.querySelector(".modal-backdrop") ||
          document.querySelector(
            '[data-papr-overlay="modal"]:not([data-papr-overlay-id="settings"])',
          ),
      );
    const unregisterEscape = registerOverlayEscape(() => {
      if (hasNestedModal()) return;
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        windowRef.current?.contains(active) &&
        (active.tagName === "INPUT" || active.tagName === "TEXTAREA")
      ) {
        active.blur();
      }
      onClose();
    });
    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e) || e.defaultPrevented) return;
      if (
        e.key === "/" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !hasNestedModal()
      ) {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target?.isContentEditable
        ) {
          return;
        }
        e.preventDefault();
        filterRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      unregisterEscape();
    };
  }, [onClose]);

  const cur = getSettingsSection(section);
  const feedCount = feeds.data?.length ?? 0;

  const subs: Record<SettingsSectionId, string> = useMemo(
    () => ({
      general: t("settings.sub.general"),
      appearance: t("settings.sub.appearance"),
      reading: t("settings.sub.reading"),
      podcast: t("settings.sub.podcast"),
      subscriptions: t("settings.sub.subscriptions", { count: feedCount }),
      filters: t("settings.sub.filters"),
      triage: t("settings.sub.triage"),
      ai: t("settings.sub.ai"),
      semantic: t("settings.sub.semantic"),
      sync: t("settings.sub.sync"),
      integrations: t("settings.sub.integrations"),
      parsers: t("settings.sub.parsers"),
      shortcuts: t("settings.sub.shortcuts"),
      notifications: t("settings.sub.notifications"),
      advanced: t("settings.sub.advanced"),
      about: t("settings.sub.about"),
    }),
    [t, feedCount],
  );

  const groupedSections = useMemo(
    () =>
      SETTINGS_GROUPS.map((group) => ({
        group,
        sections: SETTINGS_SECTIONS.filter(
          (s) =>
            s.group === group.id &&
            matchesSettingsFilter(s, filter, t(s.labelKey), subs[s.id]),
        ),
      })).filter((g) => g.sections.length > 0),
    [filter, subs, t],
  );

  const visibleSections = useMemo(
    () => groupedSections.flatMap((g) => g.sections),
    [groupedSections],
  );

  // Keep at least one visible tab focusable via Tab even when filtering hides
  // the currently active section.
  const activeTabInView = visibleSections.some((s) => s.id === section);
  const focusableTabId = activeTabInView ? section : visibleSections[0]?.id;

  const focusTab = (id: SettingsSectionId) => {
    setSection(id);
    tabRefs.current.get(id)?.focus();
  };

  const handleTabKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    id: SettingsSectionId,
  ) => {
    if (isComposingKey(e.nativeEvent) || visibleSections.length === 0) return;
    const idx = visibleSections.findIndex((s) => s.id === id);
    if (idx === -1) return;

    let nextIdx: number | null = null;
    if (e.key === "ArrowDown") {
      nextIdx = (idx + 1) % visibleSections.length;
    } else if (e.key === "ArrowUp") {
      nextIdx = (idx - 1 + visibleSections.length) % visibleSections.length;
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = visibleSections.length - 1;
    }

    if (nextIdx !== null) {
      e.preventDefault();
      focusTab(visibleSections[nextIdx].id);
    }
  };

  return (
    <div
      className="settings-backdrop"
      data-papr-overlay="modal"
      data-papr-overlay-id="settings"
      {...useBackdropClose(onClose)}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption */}
      <div
        className="settings-window"
        ref={windowRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("settings.title")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="settings-sidebar">
          <div className="settings-sidebar-title">
            <span>{t("settings.title")}</span>
            <span className="badge">{modCombo(",")}</span>
          </div>
          <div className="settings-filter">
            <input
              ref={filterRef}
              type="text"
              className="settings-filter-input"
              value={filter}
              placeholder={t("settings.filterPlaceholder")}
              aria-label={t("settings.filterPlaceholder")}
              {...NO_AUTOCORRECT}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (isComposingKey(e.nativeEvent)) return;
                if (e.key === "ArrowDown" && visibleSections.length > 0) {
                  e.preventDefault();
                  focusTab(visibleSections[0].id);
                } else if (e.key === "Enter" && visibleSections.length > 0) {
                  e.preventDefault();
                  focusTab(visibleSections[0].id);
                }
              }}
            />
            {filter && (
              <button
                type="button"
                className="settings-filter-clear"
                aria-label={t("common.clear")}
                onClick={() => {
                  setFilter("");
                  filterRef.current?.focus();
                }}
              >
                <Icon name="x" size={12} />
              </button>
            )}
          </div>
          <div
            className="settings-nav-list"
            role="tablist"
            aria-orientation="vertical"
            aria-label={t("settings.title")}
          >
            {groupedSections.map(({ group, sections }) => (
              <div className="settings-nav-group" key={group.id}>
                <div className="settings-nav-group-title" aria-hidden="true">
                  {t(group.labelKey)}
                </div>
                {sections.map((s) => {
                  const selected = section === s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      role="tab"
                      id={`settings-nav-${s.id}`}
                      aria-selected={selected}
                      aria-controls={`settings-panel-${s.id}`}
                      tabIndex={focusableTabId === s.id ? 0 : -1}
                      ref={(el) => {
                        if (el) tabRefs.current.set(s.id, el);
                        else tabRefs.current.delete(s.id);
                      }}
                      className={`settings-nav-item ${selected ? "active" : ""}`}
                      onClick={() => setSection(s.id)}
                      onKeyDown={(e) => handleTabKeyDown(e, s.id)}
                    >
                      <span className="nav-ico">
                        <Icon name={s.icon} size={15} />
                      </span>
                      <span className="nav-label">{t(s.labelKey)}</span>
                    </button>
                  );
                })}
              </div>
            ))}
            {groupedSections.length === 0 && (
              <div className="settings-nav-empty">
                {t("settings.filterEmpty")}
              </div>
            )}
          </div>
          <div className="settings-version">Papr{version && ` ${version}`}</div>
        </div>

        <div className="settings-content">
          <div className="settings-header">
            <h2>{t(cur.labelKey)}</h2>
            <span className="sub">{subs[section]}</span>
          </div>
          <button
            type="button"
            className="settings-close"
            onClick={onClose}
            title={t("settings.closeTitle")}
            aria-label={t("settings.closeTitle")}
          >
            <Icon name="x" size={15} />
          </button>

          <div
            className="settings-scroll"
            role="tabpanel"
            id={`settings-panel-${section}`}
            aria-labelledby={`settings-nav-${section}`}
          >
            {section === "general" && <GeneralSection />}
            {section === "appearance" && <AppearanceSection />}
            {section === "reading" && <ReadingSection onToast={onToast} />}
            {section === "podcast" && <PodcastSection />}
            {section === "triage" && (
              <TriageDedupSettingsSection onToast={onToast} />
            )}
            {section === "ai" && (
              <Suspense fallback={null}>
                <AiSettingsSection onToast={onToast} />
              </Suspense>
            )}
            {section === "semantic" && (
              <SemanticSettingsSection onToast={onToast} />
            )}
            {section === "subscriptions" && (
              <SubscriptionsSection
                feeds={feeds.data ?? []}
                folders={folders.data ?? []}
                onToast={onToast}
                onAddFeed={onAddFeed}
                onOpenFeedHealth={onOpenFeedHealth}
              />
            )}
            {section === "filters" && (
              <FiltersSection
                feeds={feeds.data ?? []}
                onToast={onToast}
                onOpenIntegrations={() => setSection("integrations")}
              />
            )}
            {section === "sync" && <SyncSection onToast={onToast} />}
            {section === "integrations" && <IntegrationsSection />}
            {section === "parsers" && (
              <ParsersSection
                onOpenMarketplace={onOpenMarketplace}
                onToast={onToast}
              />
            )}
            {section === "shortcuts" && <ShortcutsSection />}
            {section === "notifications" && <NotificationsSection />}
            {section === "advanced" && <AdvancedSection onToast={onToast} />}
            {section === "about" && <AboutSection />}
          </div>
        </div>
      </div>
    </div>
  );
}

/** A toggle row backed by a persisted backend setting ("1" / "0"). */
function SettingFlag({
  settingKey,
  label,
  desc,
  fallback = false,
  onChanged,
}: {
  settingKey: string;
  label: string;
  desc?: string;
  fallback?: boolean;
  onChanged?: (v: boolean) => void;
}) {
  const { value, commit } = usePersistedSetting<boolean>({
    settingKey,
    defaultValue: fallback,
    parse: (raw) => raw === "1",
    serialize: (v) => (v ? "1" : "0"),
    onChanged,
  });
  return (
    <Row label={label} desc={desc}>
      <Toggle checked={value} onChange={(v) => void commit(v)} />
    </Row>
  );
}

/** Open-at-login toggle, backed by the OS via the autostart plugin. */
function LaunchAtLogin() {
  const { t } = useTranslation();
  const [on, setOn] = useState(false);
  useEffect(() => {
    isEnabled()
      .then(setOn)
      .catch(() => {});
  }, []);
  const change = async (v: boolean) => {
    try {
      if (v) await enable();
      else await disable();
      setOn(v);
    } catch (e) {
      reportError(e);
    }
  };
  return (
    <Row
      label={t("settings.general.launchAtLogin")}
      desc={t("settings.general.launchAtLoginDesc")}
    >
      <Toggle checked={on} onChange={change} />
    </Row>
  );
}

/* ── general ─────────────────────────────────────────────── */
// Auto-refresh "off" is stored as a year-long interval — the only lever the
// backend scheduler exposes (it reads `refresh_interval_min`, minimum 5).
const OFF_INTERVAL = 525600;

// A persisted numeric setting, coerced into the range its `<Slider>` accepts.
// Settings live in the backend DB and are normally written numeric, but a
// stale value from an older build with different slider limits — or a corrupt
// non-numeric value — would otherwise flow straight into a `<Slider>`: an
// out-of-range value pins the thumb at the limit while the readout shows a
// contradicting number, and a NaN renders the value as a literal "NaN". This
// mirrors `store.ts`'s `ls.num`, which validates the localStorage-backed
// reader sliders for exactly the same reason.
function clampSetting(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw == null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function GeneralSection() {
  const { t } = useTranslation();
  const prefs = useUi((s) => s.prefs);
  const setPref = useUi((s) => s.setPref);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [refreshMins, setRefreshMins] = useState(30);
  const [closeToTray, setCloseToTray] = useState(true);

  useEffect(() => {
    api
      .getSetting("refresh_interval_min")
      .then((v) => {
        const n = v ? Number(v) : 30;
        // A finite interval at/above the "off" sentinel means auto-refresh is
        // disabled; anything else is a live interval clamped to the slider's
        // 5–120 range (a stale larger value would otherwise show e.g. "150
        // minutes" with the thumb stuck at 120, and a NaN would read "NaN").
        if (Number.isFinite(n) && n >= 100000) setAutoRefresh(false);
        else {
          setAutoRefresh(true);
          setRefreshMins(clampSetting(v ?? null, 30, 5, 120));
        }
      })
      .catch(() => {});
    api
      .getSetting("close_to_tray")
      .then((v) => {
        if (v != null) {
          setCloseToTray(v === "1" || v === "true");
        }
      })
      .catch(() => {});
  }, []);

  const writeInterval = (auto: boolean, mins: number) => {
    api
      .setSetting(
        "refresh_interval_min",
        auto ? String(mins) : String(OFF_INTERVAL),
      )
      .catch(() => {});
  };

  const changeCloseToTray = async (v: boolean) => {
    const prev = closeToTray;
    setCloseToTray(v);
    try {
      await api.setSetting("close_to_tray", v ? "1" : "0");
    } catch (e) {
      setCloseToTray((cur) => (cur === v ? prev : cur));
      reportError(e);
    }
  };

  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.general.refresh")}
        </h3>
        <Row
          label={t("settings.general.autoRefresh")}
          desc={t("settings.general.autoRefreshDesc")}
        >
          <Toggle
            checked={autoRefresh}
            onChange={(v) => {
              setAutoRefresh(v);
              writeInterval(v, refreshMins);
            }}
          />
        </Row>
        {autoRefresh && (
          <Row
            label={t("settings.general.refreshInterval")}
            desc={t("settings.general.refreshIntervalDesc")}
          >
            <Slider
              value={refreshMins}
              min={5}
              max={120}
              step={5}
              unit={t("settings.general.minutesUnit")}
              onChange={setRefreshMins}
              onCommit={(m) => writeInterval(true, m)}
            />
          </Row>
        )}
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.general.readBehavior")}
        </h3>
        <Row label={t("settings.general.markReadOnOpen")}>
          <Toggle
            checked={prefs.markReadOnOpen}
            onChange={(v) => setPref({ markReadOnOpen: v })}
          />
        </Row>
        <Row
          label={t("settings.general.markReadOnScroll")}
          desc={t("settings.general.markReadOnScrollDesc")}
        >
          <Toggle
            checked={prefs.markReadOnScroll}
            onChange={(v) => setPref({ markReadOnScroll: v })}
          />
        </Row>
        <Row
          label={t("settings.general.markReadOnListScroll")}
          desc={t("settings.general.markReadOnListScrollDesc")}
        >
          <Toggle
            checked={prefs.markReadOnListScroll}
            onChange={(v) => setPref({ markReadOnListScroll: v })}
          />
        </Row>
        <Row
          label={t("settings.general.markReadOnHover")}
          desc={t("settings.general.markReadOnHoverDesc")}
        >
          <Toggle
            checked={prefs.markReadOnHover}
            onChange={(v) => setPref({ markReadOnHover: v })}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.general.startup")}
        </h3>
        <LaunchAtLogin />
        <Row
          label={t("settings.general.closeToTray")}
          desc={t("settings.general.closeToTrayDesc")}
        >
          <Toggle checked={closeToTray} onChange={changeCloseToTray} />
        </Row>
        <Row
          label={t("settings.general.startupView")}
          desc={t("settings.general.startupViewDesc")}
        >
          <Select
            value={prefs.startupView}
            options={[
              { value: "all", label: t("settings.general.startupAll") },
              { value: "unread", label: t("smart.unread") },
              { value: "starred", label: t("smart.starred") },
              { value: "last", label: t("settings.general.startupLast") },
            ]}
            onChange={(v) => setPref({ startupView: v })}
          />
        </Row>
        <Row label={t("settings.general.hideReadOnStartup")}>
          <Toggle
            checked={prefs.hideReadOnStartup}
            onChange={(v) => setPref({ hideReadOnStartup: v })}
          />
        </Row>
      </div>
    </>
  );
}

function ThemePreviewCard({
  preset,
  active,
  resolvedMode,
  onSelect,
}: {
  preset: ThemePresetDefinition;
  active: boolean;
  resolvedMode: "light" | "dark";
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const previewMode = preset.darkFirst ? "dark" : resolvedMode;
  const swatch = preset.preview[previewMode];

  return (
    <button
      type="button"
      className={`theme-card ${active ? "active" : ""}`}
      data-theme-option={preset.id}
      aria-pressed={active}
      onClick={onSelect}
    >
      <div
        className="theme-preview-mini"
        data-layout={swatch.layout}
        style={{
          background: swatch.floor,
          borderColor: swatch.hair,
        }}
        aria-hidden="true"
      >
        <div
          className="theme-preview-pane theme-preview-sb"
          style={{
            background: swatch.sidebar,
            borderRightColor: swatch.hair,
          }}
        >
          <span
            className="theme-preview-bar theme-preview-bar--accent"
            style={{ background: swatch.accent }}
          />
          <span
            className="theme-preview-bar"
            style={{ background: swatch.ink }}
          />
          <span
            className="theme-preview-bar theme-preview-bar--short"
            style={{ background: swatch.ink }}
          />
        </div>
        <div
          className="theme-preview-pane theme-preview-list"
          style={{
            background: swatch.list,
            borderRightColor: swatch.hair,
          }}
        >
          <div
            className="theme-preview-card-item"
            style={{
              background: swatch.reader,
              borderLeft:
                swatch.layout === "broadsheet" || swatch.layout === "nocturne"
                  ? `2px solid ${swatch.accent}`
                  : undefined,
            }}
          >
            <span
              className="theme-preview-bar theme-preview-bar--accent"
              style={{ background: swatch.accent }}
            />
          </div>
          <span
            className="theme-preview-bar"
            style={{ background: swatch.ink }}
          />
          <span
            className="theme-preview-bar theme-preview-bar--short"
            style={{ background: swatch.ink }}
          />
        </div>
        <div
          className="theme-preview-pane theme-preview-reader"
          style={{
            background:
              swatch.layout === "cards" ? swatch.floor : swatch.reader,
          }}
        >
          <div
            className="theme-preview-sheet"
            style={{
              background: swatch.reader,
              border:
                swatch.layout === "cards"
                  ? `1px solid ${swatch.hair}`
                  : undefined,
            }}
          >
            <span
              className="theme-preview-bar theme-preview-bar--accent"
              style={{ background: swatch.accent }}
            />
            <span
              className="theme-preview-bar"
              style={{ background: swatch.ink }}
            />
            <span
              className="theme-preview-bar theme-preview-bar--short"
              style={{ background: swatch.ink }}
            />
          </div>
        </div>
      </div>
      <div className="theme-card-head">
        <span className="theme-card-name">{t(preset.nameKey)}</span>
        {preset.darkFirst && (
          <span className="theme-badge-dark">
            {t("settings.appearance.darkNativeBadge")}
          </span>
        )}
      </div>
      <span className="theme-card-desc">{t(preset.descKey)}</span>
    </button>
  );
}

/* ── appearance ──────────────────────────────────────────── */
function AppearanceSection() {
  const { t, i18n } = useTranslation();
  const palette = useUi((s) => s.palette);
  const setPalette = useUi((s) => s.setPalette);
  const mode = useUi((s) => s.mode);
  const setMode = useUi((s) => s.setMode);
  const density = useUi((s) => s.density);
  const setDensity = useUi((s) => s.setDensity);
  const viewMode = useUi((s) => s.viewMode);
  const setViewMode = useUi((s) => s.setViewMode);
  const prefs = useUi((s) => s.prefs);
  const setPref = useUi((s) => s.setPref);
  const customCss = useUi((s) => s.customCss);
  const customCssEnabled = useUi((s) => s.customCssEnabled);
  const setCustomCss = useUi((s) => s.setCustomCss);
  const setCustomCssEnabled = useUi((s) => s.setCustomCssEnabled);
  const resetCustomCss = useUi((s) => s.resetCustomCss);
  const resolvedMode = resolveMode(mode);
  const einkEnabled = useEinkMode((s) => s.enabled);
  const einkAmbient = useEinkMode((s) => s.ambient);
  const setEinkEnabled = useEinkMode((s) => s.setEnabled);
  const setEinkAmbient = useEinkMode((s) => s.setAmbient);
  const lcdEnabled = useReflectiveLcd((s) => s.enabled);
  const lcdPanel = useReflectiveLcd((s) => s.panel);
  const setLcdEnabled = useReflectiveLcd((s) => s.setEnabled);
  const activateLcdPanel = useReflectiveLcd((s) => s.activatePanel);

  const cssTextareaId = useId();
  const cssFileInputRef = useRef<HTMLInputElement>(null);
  const [cssDraft, setCssDraft] = useState(customCss);
  const [cssError, setCssError] = useState<
    null | "too-large" | "storage-error"
  >(null);

  useEffect(() => {
    setCssDraft(customCss);
  }, [customCss]);

  const cssBytes = utf8ByteLength(cssDraft);

  const handleCssChange = (next: string) => {
    setCssDraft(next);
    const res = setCustomCss(next);
    if (!res.ok) {
      setCssError(res.reason);
      toast.error(
        res.reason === "too-large"
          ? t("settings.appearance.customCssTooLarge")
          : t("settings.appearance.customCssStorageError"),
      );
    } else {
      setCssError(null);
    }
  };

  const handleCssFileChange = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > CUSTOM_CSS_MAX_BYTES) {
      setCssError("too-large");
      toast.error(t("settings.appearance.customCssTooLarge"));
      return;
    }
    try {
      const text = await file.text();
      const res = setCustomCss(text);
      if (!res.ok) {
        setCssError(res.reason);
        toast.error(
          res.reason === "too-large"
            ? t("settings.appearance.customCssTooLarge")
            : t("settings.appearance.customCssStorageError"),
        );
        return;
      }
      setCssDraft(useUi.getState().customCss);
      setCssError(null);
      setCustomCssEnabled(true);
      toast.show(
        t("settings.appearance.customCssImported", { name: file.name }),
      );
    } catch (err) {
      reportError(err);
    }
  };

  const handleCssReset = () => {
    resetCustomCss();
    setCssDraft("");
    setCssError(null);
    toast.show(t("settings.appearance.customCssResetDone"));
  };

  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.appearance.language")}
        </h3>
        <Row
          label={t("settings.appearance.uiLanguage")}
          desc={t("settings.appearance.languageDesc")}
        >
          <Select
            value={i18n.language}
            options={LANGUAGES.map((l) => ({ value: l.code, label: l.label }))}
            onChange={(v) => setLanguage(v as Language)}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.appearance.theme")}
        </h3>
        {einkEnabled && (
          <div
            role="status"
            data-eink-override-banner="true"
            className="eink-override-banner eink-override-banner--settings"
          >
            <span>
              {pickLocaleCopy(i18n.language, {
                en: "E-Ink mode is currently enabled and overrides theme colors and light/dark appearance. Your selections are still saved for when E-Ink is turned off.",
                zh: "墨水屏模式当前已开启，正在覆盖主题配色与明暗外观。您仍可修改偏好，关闭墨水屏后立即生效。",
                ja: "現在 E-Ink モードが有効なため、テーマ配色とライト/ダーク外観を上書きしています。変更は保存され、E-Ink をオフにすると反映されます。",
              })}
            </span>
            <button
              type="button"
              className="s-btn"
              onClick={() => setEinkEnabled(false)}
            >
              {pickLocaleCopy(i18n.language, {
                en: "Turn off E-Ink",
                zh: "关闭墨水屏",
                ja: "E-Ink をオフ",
              })}
            </button>
          </div>
        )}
        {!einkEnabled && lcdEnabled && (
          <div
            role="status"
            data-lcd-override-banner="true"
            className="eink-override-banner eink-override-banner--settings"
          >
            <span>{t("lcd.overrideBannerSettings")}</span>
            <button
              type="button"
              className="s-btn"
              onClick={() => setLcdEnabled(false)}
            >
              {t("lcd.turnOff")}
            </button>
          </div>
        )}
        <div className="theme-group-block" data-testid="settings-display-modes">
          <h4 className="theme-group-heading">
            {t("lcd.displayModesHeading")}
          </h4>
          <div className="display-modes-grid">
            <div
              className={`display-mode-card ${einkEnabled ? "is-active" : ""}`}
            >
              <div className="display-mode-head">
                <div className="display-mode-title-wrap">
                  <div className="display-mode-title-row">
                    <span className="display-mode-title">
                      {t("eink.popoverTitle")}
                    </span>
                    <span
                      className={`display-mode-badge ${einkEnabled ? "is-on" : ""}`}
                    >
                      {einkEnabled ? t("eink.statusOn") : t("eink.statusOff")}
                    </span>
                  </div>
                  <span className="display-mode-desc">
                    {t("eink.popoverSubtitle")}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={einkEnabled}
                  aria-label={t("eink.enableLabel")}
                  className="eink-switch"
                  onClick={() => setEinkEnabled(!einkEnabled)}
                >
                  <span className="eink-switch-thumb" aria-hidden="true" />
                </button>
              </div>
              <div className="eink-presets">
                {(
                  [
                    {
                      value: "window",
                      label: t("eink.ambientWindow"),
                      hint: t("eink.ambientWindowHint"),
                    },
                    {
                      value: "sunlight",
                      label: t("eink.ambientSunlight"),
                      hint: t("eink.ambientSunlightHint"),
                    },
                    {
                      value: "lamp",
                      label: t("eink.ambientLamp"),
                      hint: t("eink.ambientLampHint"),
                    },
                  ] as Array<{
                    value: EinkAmbientPreset;
                    label: string;
                    hint: string;
                  }>
                ).map((opt) => {
                  const active = einkEnabled && einkAmbient === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={active}
                      title={opt.hint}
                      className={`eink-preset-btn ${active ? "on" : ""}`}
                      onClick={() => {
                        if (!einkEnabled) setEinkEnabled(true);
                        setEinkAmbient(opt.value);
                      }}
                    >
                      <span
                        className="eink-preset-swatch"
                        data-swatch={opt.value}
                        aria-hidden="true"
                      />
                      <span>{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div
              className={`display-mode-card ${lcdEnabled ? "is-active" : ""}`}
            >
              <div className="display-mode-head">
                <div className="display-mode-title-wrap">
                  <div className="display-mode-title-row">
                    <span className="display-mode-title">
                      {t("lcd.sectionTitle")}
                    </span>
                    <span
                      className={`display-mode-badge ${lcdEnabled ? "is-on" : ""}`}
                    >
                      {lcdEnabled ? t("eink.statusOn") : t("eink.statusOff")}
                    </span>
                  </div>
                  <span className="display-mode-desc">
                    {t("lcd.sectionSubtitle")}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={lcdEnabled}
                  aria-label={t("lcd.enableLabel")}
                  className="eink-switch"
                  onClick={() => setLcdEnabled(!lcdEnabled)}
                >
                  <span className="eink-switch-thumb" aria-hidden="true" />
                </button>
              </div>
              <div className="lcd-panel-grid">
                {(
                  [
                    {
                      value: "olive-stn",
                      label: t("lcd.panelOlive"),
                      code: "STN",
                      hint: t("lcd.panelOliveHint"),
                    },
                    {
                      value: "silver-fstn",
                      label: t("lcd.panelSilver"),
                      code: "FSTN",
                      hint: t("lcd.panelSilverHint"),
                    },
                    {
                      value: "el-backlit",
                      label: t("lcd.panelEl"),
                      code: "EL",
                      hint: t("lcd.panelElHint"),
                    },
                  ] as Array<{
                    value: ReflectiveLcdPanel;
                    label: string;
                    code: string;
                    hint: string;
                  }>
                ).map((opt) => {
                  const active = lcdEnabled && lcdPanel === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      aria-pressed={active}
                      title={opt.hint}
                      className={`lcd-panel-btn ${active ? "on" : ""}`}
                      onClick={() => activateLcdPanel(opt.value)}
                    >
                      <span
                        className="lcd-panel-swatch"
                        data-lcd-swatch={opt.value}
                        aria-hidden="true"
                      >
                        <span className="lcd-panel-swatch-dot" />
                      </span>
                      <span>{opt.label}</span>
                      <span className="lcd-panel-code">{opt.code}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
        <p className="theme-gallery-desc">
          {t("settings.appearance.paletteDesc")}
        </p>
        <div className="theme-gallery-section">
          <div className="theme-group-block">
            <h4 className="theme-group-heading">
              {t("settings.appearance.classicThemes")}
            </h4>
            <div className="theme-grid">
              {CLASSIC_THEMES.map((preset) => (
                <ThemePreviewCard
                  key={preset.id}
                  preset={preset}
                  active={palette === preset.id}
                  resolvedMode={resolvedMode}
                  onSelect={() => setPalette(preset.id)}
                />
              ))}
            </div>
          </div>
          <div className="theme-group-block">
            <h4 className="theme-group-heading">
              {t("settings.appearance.curatedThemes")}
            </h4>
            <div className="theme-grid">
              {CURATED_THEMES.map((preset) => (
                <ThemePreviewCard
                  key={preset.id}
                  preset={preset}
                  active={palette === preset.id}
                  resolvedMode={resolvedMode}
                  onSelect={() => setPalette(preset.id)}
                />
              ))}
            </div>
          </div>
        </div>
        <Row
          label={t("settings.appearance.appearance")}
          desc={t("settings.appearance.appearanceDesc")}
        >
          <Segmented
            value={mode}
            options={[
              { value: "light", label: t("settings.appearance.light") },
              { value: "dark", label: t("settings.appearance.dark") },
              { value: "system", label: t("settings.appearance.system") },
            ]}
            onChange={setMode}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.appearance.layout")}
        </h3>
        <Row
          label={t("settings.appearance.density")}
          desc={t("settings.appearance.densityDesc")}
        >
          <Segmented
            value={density}
            options={[
              {
                value: "compact",
                label: t("settings.appearance.densityCompact"),
              },
              { value: "cozy", label: t("settings.appearance.densityCozy") },
              {
                value: "spacious",
                label: t("settings.appearance.densitySpacious"),
              },
            ]}
            onChange={setDensity}
          />
        </Row>
        <Row label={t("settings.appearance.listStyle")}>
          <Segmented
            value={viewMode}
            options={[
              { value: "list", label: t("settings.appearance.listStyleList") },
              { value: "card", label: t("settings.appearance.listStyleCard") },
              {
                value: "gallery",
                label: t("settings.appearance.listStyleGallery"),
              },
            ]}
            onChange={setViewMode}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.appearance.details")}
        </h3>
        <Row label={t("settings.appearance.sidebarCounts")}>
          <Toggle
            checked={prefs.showSidebarCounts}
            onChange={(v) => setPref({ showSidebarCounts: v })}
          />
        </Row>
        <Row
          label={t("settings.appearance.cardThumbs")}
          desc={t("settings.appearance.cardThumbsDesc")}
        >
          <Toggle
            checked={prefs.showCardThumbs}
            onChange={(v) => setPref({ showCardThumbs: v })}
          />
        </Row>
        <Row
          label={t("settings.appearance.hideListSummary")}
          desc={t("settings.appearance.hideListSummaryDesc")}
        >
          <Toggle
            checked={prefs.hideListSummary}
            onChange={(v) => setPref({ hideListSummary: v })}
          />
        </Row>
        <Row
          label={t("settings.appearance.reduceMotion")}
          desc={t("settings.appearance.reduceMotionDesc")}
        >
          <Toggle
            checked={prefs.reduceMotion}
            onChange={(v) => setPref({ reduceMotion: v })}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.appearance.customCss")}
        </h3>
        <Row
          label={t("settings.appearance.customCssEnable")}
          desc={t("settings.appearance.customCssDesc")}
        >
          <Toggle checked={customCssEnabled} onChange={setCustomCssEnabled} />
        </Row>
        <div className="s-css-editor">
          <div className="s-css-header">
            <label htmlFor={cssTextareaId} className="s-css-label">
              {t("settings.appearance.customCssEditorLabel")}
            </label>
            <span className="s-css-bytes">
              {cssBytes < 1024
                ? `${cssBytes} B`
                : `${(cssBytes / 1024).toFixed(1)} KB`}{" "}
              / {Math.round(CUSTOM_CSS_MAX_BYTES / 1024)} KB
            </span>
          </div>
          <textarea
            id={cssTextareaId}
            className={
              cssError
                ? "s-css-textarea s-css-textarea-invalid"
                : "s-css-textarea"
            }
            rows={8}
            value={cssDraft}
            onChange={(e) => handleCssChange(e.target.value)}
            placeholder={t("settings.appearance.customCssPlaceholder")}
            aria-invalid={cssError ? "true" : undefined}
            {...NO_AUTOCORRECT}
          />
          {cssError && (
            <p className="s-css-error" role="alert">
              {cssError === "too-large"
                ? t("settings.appearance.customCssTooLarge")
                : t("settings.appearance.customCssStorageError")}
            </p>
          )}
          <div className="s-css-actions">
            <input
              ref={cssFileInputRef}
              type="file"
              accept=".css,text/css"
              aria-label={t("settings.appearance.customCssImport")}
              style={{ display: "none" }}
              onChange={handleCssFileChange}
            />
            <button
              type="button"
              className="s-btn"
              onClick={() => cssFileInputRef.current?.click()}
            >
              {t("settings.appearance.customCssImport")}
            </button>
            <button
              type="button"
              className="s-btn"
              disabled={cssDraft.length === 0 && customCssEnabled}
              onClick={handleCssReset}
            >
              {t("settings.appearance.customCssReset")}
            </button>
          </div>
          <details className="s-css-ref">
            <summary>{t("settings.appearance.customCssRefTitle")}</summary>
            <div className="s-css-ref-body">
              <p>{t("settings.appearance.customCssRefTokens")}</p>
              <code className="s-css-ref-code">
                --paper, --panel, --reader, --ink, --accent, --hair,
                --control-border
              </code>
              <p>{t("settings.appearance.customCssRefSelectors")}</p>
              <code className="s-css-ref-code">
                [data-mode="dark"], .article-body
              </code>
              <p className="s-css-ref-note">
                {t("settings.appearance.customCssRefNote")}
              </p>
            </div>
          </details>
        </div>
      </div>
    </>
  );
}

/* ── reading ─────────────────────────────────────────────── */
function ReadingSection({ onToast }: { onToast: (m: string) => void }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const readerFont = useUi((s) => s.readerFont);
  const setReaderFont = useUi((s) => s.setReaderFont);
  const readerCustomFont = useUi((s) => s.readerCustomFont);
  const setReaderCustomFont = useUi((s) => s.setReaderCustomFont);
  const readerSize = useUi((s) => s.readerSize);
  const readerLeading = useUi((s) => s.readerLeading);
  const readerWidth = useUi((s) => s.readerWidth);
  const readerParagraphGap = useUi((s) => s.readerParagraphGap);
  const readerLetterSpacing = useUi((s) => s.readerLetterSpacing);
  const readerAlign = useUi((s) => s.readerAlign);
  const setReaderAlign = useUi((s) => s.setReaderAlign);
  const setReader = useUi((s) => s.setReader);
  const resetReaderTypography = useUi((s) => s.resetReaderTypography);
  const prefs = useUi((s) => s.prefs);
  const setPref = useUi((s) => s.setPref);
  const voiceUri = usePlayer((s) => s.voiceUri);
  const setVoiceUri = usePlayer((s) => s.setVoiceUri);
  const autoScroll = usePlayer((s) => s.autoScroll);
  const setAutoScroll = usePlayer((s) => s.setAutoScroll);
  const { supported: ttsSupported, voices } = useSpeechVoices();

  const [translateEngine, setTranslateEngine] = useState("llm");
  const [translateLang, setTranslateLang] = useState("");

  useEffect(() => {
    Promise.all([
      api.getSetting("translate_engine"),
      api.getSetting("translate_target_lang"),
    ])
      .then(([eng, tl]) => {
        if (
          eng === "google" ||
          eng === "deepl" ||
          eng === "bing" ||
          eng === "llm"
        ) {
          setTranslateEngine(eng);
        }
        if (tl) setTranslateLang(tl);
      })
      .catch(reportError);
  }, []);

  const saveTranslationSetting = (key: string, value: string, label: string) =>
    api
      .setSetting(key, value)
      .then(() => {
        onToast(t("settings.advanced.aiSaved", { label }));
        return qc.invalidateQueries({ queryKey: ["setting", key] });
      })
      .catch(reportError);

  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.reading.font")}</h3>
        <Row
          label={t("settings.reading.bodyFont")}
          desc={t("settings.reading.bodyFontDesc")}
        >
          <Select
            value={readerFont}
            options={[
              { value: "serif", label: t("settings.reading.serif") },
              { value: "sans", label: t("settings.reading.sans") },
              {
                value: "hyperlegible",
                label: t("settings.reading.hyperlegible"),
              },
              { value: "mono", label: t("settings.reading.mono") },
              {
                value: "system-serif",
                label: t("settings.reading.systemSerif"),
              },
              {
                value: "system-sans",
                label: t("settings.reading.systemSans"),
              },
              { value: "custom", label: t("settings.reading.customFont") },
            ]}
            onChange={(v) => setReaderFont(v as typeof readerFont)}
          />
        </Row>
        {readerFont === "custom" && (
          <div className="custom-font-settings-block">
            <div className="settings-row-label">
              {t("settings.reading.customFontLabel")}
            </div>
            <CustomFontPicker
              variant="settings"
              value={readerCustomFont}
              onChange={setReaderCustomFont}
            />
          </div>
        )}
        <Row label={t("settings.reading.fontSize")}>
          <Slider
            value={readerSize}
            min={READER_BOUNDS.size.min}
            max={READER_BOUNDS.size.max}
            unit="px"
            onChange={(v) => setReader({ readerSize: v })}
          />
        </Row>
        <Row label={t("settings.reading.lineHeight")}>
          <Slider
            value={readerLeading}
            min={READER_BOUNDS.leading.min}
            max={READER_BOUNDS.leading.max}
            step={5}
            unit="%"
            onChange={(v) => setReader({ readerLeading: v })}
          />
        </Row>
        <Row label={t("settings.reading.paragraphGap")}>
          <Slider
            value={readerParagraphGap}
            min={READER_BOUNDS.paragraphGap.min}
            max={READER_BOUNDS.paragraphGap.max}
            step={5}
            unit="%"
            onChange={(v) => setReader({ readerParagraphGap: v })}
          />
        </Row>
        <Row label={t("settings.reading.letterSpacing")}>
          <Slider
            value={readerLetterSpacing}
            min={READER_BOUNDS.letterSpacing.min}
            max={READER_BOUNDS.letterSpacing.max}
            step={1}
            unit="‰"
            onChange={(v) => setReader({ readerLetterSpacing: v })}
          />
        </Row>
        <Row label={t("settings.reading.alignment")}>
          <Segmented
            value={readerAlign}
            options={[
              { value: "left", label: t("settings.reading.alignLeft") },
              { value: "justify", label: t("settings.reading.alignJustify") },
            ]}
            onChange={setReaderAlign}
          />
        </Row>
        <Row label={t("settings.reading.resetTypography")}>
          <button
            type="button"
            className="s-btn"
            onClick={resetReaderTypography}
          >
            {t("settings.reading.resetTypography")}
          </button>
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.reading.layout")}</h3>
        <Row label={t("settings.reading.maxWidth")}>
          <Slider
            value={readerWidth}
            min={READER_BOUNDS.width.min}
            max={READER_BOUNDS.width.max}
            step={20}
            unit="px"
            onChange={(v) => setReader({ readerWidth: v })}
          />
        </Row>
        <Row
          label={t("settings.reading.readingTime")}
          desc={t("settings.reading.readingTimeDesc")}
        >
          <Toggle
            checked={prefs.showReadingTime}
            onChange={(v) => setPref({ showReadingTime: v })}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.reading.openModeTitle")}
        </h3>
        <Row
          label={t("settings.reading.defaultOpenMode")}
          desc={t("settings.reading.defaultOpenModeDesc")}
        >
          <Select
            value={prefs.defaultOpenMode}
            options={[
              {
                value: "reader",
                label: t("settings.subscriptions.openReader"),
              },
              {
                value: "extracted",
                label: t("settings.subscriptions.openExtracted"),
              },
              { value: "web", label: t("settings.subscriptions.openWeb") },
            ]}
            onChange={(v) => setPref({ defaultOpenMode: v as OpenMode })}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.reading.translation")}
        </h3>
        <Row
          label={t("settings.advanced.translateEngine")}
          desc={t("settings.advanced.translateEngineDesc")}
        >
          <Select
            value={translateEngine}
            options={[
              {
                value: "llm",
                label: t("settings.advanced.translateEngineLlm"),
              },
              { value: "google", label: "Google" },
              { value: "deepl", label: "DeepL" },
              { value: "bing", label: "Bing" },
            ]}
            onChange={(v) => {
              setTranslateEngine(v);
              void saveTranslationSetting(
                "translate_engine",
                v,
                t("settings.advanced.translateEngineLabel"),
              );
            }}
          />
        </Row>
        <Row
          label={t("settings.advanced.translateLang")}
          desc={t("settings.advanced.translateLangDesc")}
        >
          <Select
            value={translateLang || i18n.language}
            options={LANGUAGES.map((l) => ({ value: l.code, label: l.label }))}
            onChange={(v) => {
              setTranslateLang(v as Language);
              void saveTranslationSetting(
                "translate_target_lang",
                v,
                t("settings.advanced.translateLangLabel"),
              );
            }}
          />
        </Row>
        <Row
          label={t("settings.reading.translationDisplay")}
          desc={t("settings.reading.translationDisplayDesc")}
        >
          <Segmented
            value={prefs.translationDisplayMode}
            options={[
              {
                value: "bilingual" as const,
                label: t("settings.reading.translationDisplayBilingual"),
              },
              {
                value: "translation" as const,
                label: t("settings.reading.translationDisplayOnly"),
              },
            ]}
            onChange={(v) => setPref({ translationDisplayMode: v })}
          />
        </Row>
        <Row
          label={t("settings.reading.listBilingualTitles")}
          desc={t("settings.reading.listBilingualTitlesDesc")}
        >
          <Toggle
            checked={prefs.listBilingualTitles}
            onChange={(v) => setPref({ listBilingualTitles: v })}
          />
        </Row>
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.reading.readAloud")}
        </h3>
        <Row
          label={t("settings.reading.ttsVoice")}
          desc={
            !ttsSupported
              ? t("player.ttsUnsupported")
              : voices.length === 0
                ? t("player.ttsNoVoices")
                : t("settings.reading.ttsVoiceDesc")
          }
        >
          <Select
            value={voiceUri}
            options={[
              { value: "", label: t("player.voiceDefault") },
              ...voices.map((v) => ({
                value: v.voiceURI,
                label: `${v.name} (${v.lang})`,
              })),
            ]}
            onChange={setVoiceUri}
          />
        </Row>
        <Row
          label={t("settings.reading.ttsAutoScroll")}
          desc={t("settings.reading.ttsAutoScrollDesc")}
        >
          <Toggle checked={autoScroll} onChange={setAutoScroll} />
        </Row>
      </div>
    </>
  );
}

/* ── podcast / listen-and-read ───────────────────────────── */

function PodcastSection() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const prefs = useUi((s) => s.prefs);
  const setPref = useUi((s) => s.setPref);

  const { data: asrStatus } = useQuery({
    queryKey: ["podcast-asr-status"],
    queryFn: () => api.getPodcastAsrStatus(),
    staleTime: 15_000,
  });

  const { data: asrConfig } = useQuery({
    queryKey: ["podcast-asr-config"],
    queryFn: () => api.getPodcastAsrConfig(),
    staleTime: 15_000,
  });

  const DEFAULT_CACHE_QUOTA_MB = 2048;
  const MIN_CACHE_QUOTA_MB = 64;

  const { data: podcastDownloads = [] } = useQuery({
    queryKey: ["podcast-downloads"],
    queryFn: () =>
      typeof api.listPodcastDownloads === "function"
        ? api.listPodcastDownloads()
        : Promise.resolve([]),
    staleTime: 15_000,
  });

  const { data: savedQuotaRaw } = useQuery({
    queryKey: ["setting", "podcast_cache_quota_mb"],
    queryFn: () => api.getSetting("podcast_cache_quota_mb"),
    staleTime: 15_000,
  });

  const activeQuotaMb = (() => {
    if (!savedQuotaRaw) return DEFAULT_CACHE_QUOTA_MB;
    const parsed = Number.parseInt(savedQuotaRaw.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed >= MIN_CACHE_QUOTA_MB
      ? parsed
      : DEFAULT_CACHE_QUOTA_MB;
  })();

  const [quotaInput, setQuotaInput] = useState(String(DEFAULT_CACHE_QUOTA_MB));
  const [quotaError, setQuotaError] = useState<string | null>(null);
  const [savingQuota, setSavingQuota] = useState(false);
  const [deletingDownloadId, setDeletingDownloadId] = useState<number | null>(
    null,
  );
  const [clearingDownloads, setClearingDownloads] = useState(false);
  const [confirmClearDownloads, setConfirmClearDownloads] = useState(false);

  useEffect(() => {
    setQuotaInput(String(activeQuotaMb));
    setQuotaError(null);
  }, [activeQuotaMb]);

  const completedDownloads = useMemo(
    () => podcastDownloads.filter((item) => item.status === "completed"),
    [podcastDownloads],
  );
  const completedDownloadIdsKey = useMemo(
    () => completedDownloads.map((item) => item.articleId).join(","),
    [completedDownloads],
  );
  const [episodeTitles, setEpisodeTitles] = useState<Record<number, string>>(
    {},
  );
  const fetchedEpisodeIdsRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    if (typeof api.getArticle !== "function" || !completedDownloadIdsKey)
      return;
    const missingIds = completedDownloadIdsKey
      .split(",")
      .map((s) => Number(s))
      .filter(
        (id) => Number.isFinite(id) && !fetchedEpisodeIdsRef.current.has(id),
      );
    if (missingIds.length === 0) return;

    let cancelled = false;
    void Promise.all(
      missingIds.map(async (articleId) => {
        try {
          const article = await api.getArticle(articleId);
          const title = article?.title?.trim();
          return title ? ([articleId, title] as const) : null;
        } catch {
          return null;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const updates: Record<number, string> = {};
      for (const entry of entries) {
        if (entry) {
          fetchedEpisodeIdsRef.current.add(entry[0]);
          updates[entry[0]] = entry[1];
        }
      }
      if (Object.keys(updates).length > 0) {
        setEpisodeTitles((prev) => ({ ...prev, ...updates }));
      }
    });

    return () => {
      cancelled = true;
    };
  }, [completedDownloadIdsKey]);
  const totalCachedBytes = completedDownloads.reduce(
    (sum, item) => sum + (item.totalBytes ?? item.downloadedBytes ?? 0),
    0,
  );

  const handleSaveQuota = async () => {
    const trimmed = quotaInput.trim();
    if (!/^\d+$/.test(trimmed)) {
      setQuotaError(t("settings.podcast.cacheQuotaInvalid"));
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed < MIN_CACHE_QUOTA_MB) {
      setQuotaError(t("settings.podcast.cacheQuotaInvalid"));
      return;
    }
    setQuotaError(null);
    setSavingQuota(true);
    try {
      await api.setSetting("podcast_cache_quota_mb", String(parsed));
      qc.setQueryData(["setting", "podcast_cache_quota_mb"], String(parsed));
      toast.show(t("settings.podcast.cacheQuotaSaved"));
    } catch (err) {
      reportError(err);
    } finally {
      setSavingQuota(false);
    }
  };

  const handleDeleteDownload = async (articleId: number) => {
    setDeletingDownloadId(articleId);
    try {
      await api.deletePodcastDownload(articleId);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["podcast-downloads"] }),
        qc.invalidateQueries({ queryKey: ["podcast-download", articleId] }),
        qc.invalidateQueries({ queryKey: ["podcast-download"] }),
      ]);
    } catch (err) {
      reportError(err);
    } finally {
      setDeletingDownloadId(null);
    }
  };

  const handleClearAllDownloads = async () => {
    if (completedDownloads.length === 0) return;
    setClearingDownloads(true);
    try {
      for (const item of completedDownloads) {
        await api.deletePodcastDownload(item.articleId);
      }
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["podcast-downloads"] }),
        qc.invalidateQueries({ queryKey: ["podcast-download"] }),
      ]);
      toast.show(t("settings.podcast.cacheClearedToast"));
    } catch (err) {
      reportError(err);
    } finally {
      setClearingDownloads(false);
    }
  };

  const [cloudBaseUrl, setCloudBaseUrl] = useState("");
  const [cloudModel, setCloudModel] = useState("");
  const [cloudApiKey, setCloudApiKey] = useState("");
  const [cloudKeyDirty, setCloudKeyDirty] = useState(false);
  const [showCloudKey, setShowCloudKey] = useState(false);
  const [savingAsr, setSavingAsr] = useState(false);
  const [asrSaveError, setAsrSaveError] = useState<string | null>(null);
  const [lastFailedAsrPayload, setLastFailedAsrPayload] = useState<Partial<{
    mode: "local" | "cloud";
    language: string;
    cloudProvider: "doubao" | "siliconflow" | "groq" | "openai" | "custom";
    cloudBaseUrl: string;
    cloudModel: string;
    cloudApiKey: string;
  }> | null>(null);
  const [cloudKeySavedNotice, setCloudKeySavedNotice] = useState(false);
  const [cloudCheckResult, setCloudCheckResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const modelDownload = usePodcastAsr((s) => s.modelDownload);
  const downloadingModel = modelDownload.downloading;
  const downloadStage = modelDownload.stage;
  const downloadPct = modelDownload.pct;
  const downloadBytes = modelDownload.bytes;
  const downloadError = modelDownload.error;

  useEffect(() => {
    usePodcastAsr.getState().setSettingsMounted(true);
    return () => {
      usePodcastAsr.getState().setSettingsMounted(false);
    };
  }, []);

  const activeMode = asrConfig?.mode ?? prefs.podcastAsrMode;
  const activeLanguage = asrConfig?.language ?? prefs.podcastAsrLanguage;
  const activeProvider =
    asrConfig?.cloudProvider ?? prefs.podcastAsrCloudProvider;
  const activePreset = getCloudAsrPreset(activeProvider);

  useEffect(() => {
    if (!asrConfig) return;
    setCloudBaseUrl(asrConfig.cloudBaseUrl ?? "");
    setCloudModel(asrConfig.cloudModel ?? "");
    // The API key is write-only: the backend returns only hasCloudApiKey.
    setCloudApiKey("");
    setCloudKeyDirty(false);
    setPref({
      podcastAsrMode: asrConfig.mode,
      podcastAsrLocalEngine: asrConfig.localEngine ?? "qwen3",
      podcastAsrLanguage: asrConfig.language,
      podcastAsrCloudProvider: asrConfig.cloudProvider,
    });
  }, [asrConfig, setPref]);

  const persistAsrConfig = async (
    next: Partial<{
      mode: "local" | "cloud";
      localEngine: "qwen3" | "tinyasr";
      language: string;
      cloudProvider: "doubao" | "siliconflow" | "groq" | "openai" | "custom";
      cloudBaseUrl: string;
      cloudModel: string;
      cloudApiKey: string;
    }>,
  ) => {
    const prevPrefs = {
      podcastAsrMode: prefs.podcastAsrMode,
      podcastAsrLocalEngine: prefs.podcastAsrLocalEngine,
      podcastAsrLanguage: prefs.podcastAsrLanguage,
      podcastAsrCloudProvider: prefs.podcastAsrCloudProvider,
    };
    const prevCachedConfig = qc.getQueryData<PodcastAsrConfig>([
      "podcast-asr-config",
    ]);
    const mode = next.mode ?? activeMode;
    const localEngine =
      next.localEngine ?? asrConfig?.localEngine ?? prefs.podcastAsrLocalEngine;
    const language = next.language ?? activeLanguage;
    const cloudProvider = next.cloudProvider ?? activeProvider;
    const baseUrl = next.cloudBaseUrl ?? cloudBaseUrl;
    const model = next.cloudModel ?? cloudModel;
    setAsrSaveError(null);
    setLastFailedAsrPayload(null);
    setPref({
      podcastAsrMode: mode,
      podcastAsrLocalEngine: localEngine,
      podcastAsrLanguage: language,
      podcastAsrCloudProvider: cloudProvider,
    });
    qc.setQueryData<PodcastAsrConfig>(["podcast-asr-config"], (prev) =>
      prev
        ? {
            ...prev,
            mode,
            localEngine,
            language,
            cloudProvider,
            cloudBaseUrl: baseUrl,
            cloudModel: model,
            ...(next.cloudApiKey !== undefined
              ? { hasCloudApiKey: next.cloudApiKey.trim().length > 0 }
              : {}),
          }
        : prev,
    );
    setSavingAsr(true);
    try {
      const saved = await api.savePodcastAsrConfig({
        mode,
        localEngine,
        language,
        cloudProvider,
        cloudBaseUrl: baseUrl,
        cloudModel: model,
        ...(next.cloudApiKey !== undefined
          ? { cloudApiKey: next.cloudApiKey }
          : {}),
      });
      qc.setQueryData(["podcast-asr-config"], saved);
      window.dispatchEvent(new CustomEvent("papr:podcast-asr-changed"));
      if (next.cloudApiKey !== undefined) {
        const hadKey = next.cloudApiKey.trim().length > 0;
        setCloudApiKey("");
        setCloudKeyDirty(false);
        setCloudKeySavedNotice(hadKey);
        if (hadKey) {
          toast.show(
            pickLocaleCopy(i18n.language, {
              en: "API key saved",
              zh: "API 密钥已保存",
              ja: "API キーを保存しました",
            }),
          );
        }
      }
    } catch (err) {
      setPref(prevPrefs);
      if (prevCachedConfig !== undefined) {
        qc.setQueryData(["podcast-asr-config"], prevCachedConfig);
      }
      reportError(err);
      setAsrSaveError(errorText(err));
      setLastFailedAsrPayload(next);
    } finally {
      setSavingAsr(false);
    }
  };

  const validateCloudAsrConfig = () => {
    const trimmedUrl = (cloudBaseUrl || activePreset.baseUrl || "").trim();
    const trimmedModel = (cloudModel || activePreset.defaultModel || "").trim();
    const hasKey =
      Boolean(asrConfig?.hasCloudApiKey) || cloudApiKey.trim().length > 0;
    const issues: string[] = [];
    if (!trimmedUrl || !isValidHttpUrl(trimmedUrl)) {
      issues.push(
        pickLocaleCopy(i18n.language, {
          en: "Base URL must be a valid http:// or https:// address",
          zh: "Base URL 需为有效的 http:// 或 https:// 地址",
          ja: "Base URL は有効な http:// または https:// アドレスである必要があります",
        }),
      );
    }
    if (!trimmedModel) {
      issues.push(
        pickLocaleCopy(i18n.language, {
          en: "Model name is required",
          zh: "请填写模型名称",
          ja: "モデル名を入力してください",
        }),
      );
    }
    if (!hasKey) {
      issues.push(
        pickLocaleCopy(i18n.language, {
          en: "API key is missing",
          zh: "尚未配置 API 密钥",
          ja: "API キーが未設定です",
        }),
      );
    }
    if (issues.length > 0) {
      setCloudCheckResult({ ok: false, message: issues.join("；") });
    } else {
      setCloudCheckResult({
        ok: true,
        message: pickLocaleCopy(i18n.language, {
          en: "Cloud transcription configuration looks valid.",
          zh: "云端转写配置完整，可正常使用。",
          ja: "クラウド文字起こし設定は有効です。",
        }),
      });
    }
  };

  const handleProviderChange = (
    provider: "doubao" | "siliconflow" | "groq" | "openai" | "custom",
  ) => {
    const preset = getCloudAsrPreset(provider);
    setCloudBaseUrl(preset.baseUrl);
    setCloudModel(preset.defaultModel);
    setCloudApiKey("");
    setCloudKeyDirty(false);
    void persistAsrConfig({
      cloudProvider: provider,
      cloudBaseUrl: preset.baseUrl,
      cloudModel: preset.defaultModel,
    });
  };

  const handleDownloadModel = () => {
    usePodcastAsr.getState().startModelDownload({ queryClient: qc });
  };

  const handleCancelDownload = () => {
    usePodcastAsr.getState().cancelModelDownload();
  };

  const handleDeleteModel = async () => {
    if (usePodcastAsr.getState().modelDownload.downloading) return;
    usePodcastAsr.getState().clearModelDownloadError();
    try {
      const status = await api.deletePodcastAsrModel();
      qc.setQueryData(["podcast-asr-status"], status);
    } catch (err) {
      usePodcastAsr.getState().setModelDownloadError(errorText(err));
    }
  };

  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.podcast.subtitlesGroup")}
        </h3>
        <Row
          label={t("settings.podcast.subtitleMode")}
          desc={t("settings.podcast.subtitleModeDesc")}
        >
          <Select<ReaderTranslationMode>
            value={prefs.podcastSubtitleMode}
            options={[
              { value: "original", label: t("reader.original") },
              { value: "bilingual", label: t("reader.bilingual") },
              { value: "translation", label: t("reader.translation") },
            ]}
            onChange={(v) => setPref({ podcastSubtitleMode: v })}
          />
        </Row>
        <Row
          label={t("settings.podcast.autoTranslate")}
          desc={t("settings.podcast.autoTranslateDesc")}
        >
          <Toggle
            checked={prefs.podcastAutoTranslate}
            onChange={(v) => setPref({ podcastAutoTranslate: v })}
          />
        </Row>
        <Row
          label={t("settings.podcast.autoFollow")}
          desc={t("settings.podcast.autoFollowDesc")}
        >
          <Toggle
            checked={prefs.podcastAutoFollow}
            onChange={(v) => setPref({ podcastAutoFollow: v })}
          />
        </Row>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.podcast.asrGroup")}
        </h3>
        <Row
          label={t("settings.podcast.asrMode")}
          desc={t("settings.podcast.asrModeDesc")}
        >
          <div
            className="seg settings-asr-mode-seg"
            role="tablist"
            aria-label={t("settings.podcast.asrMode")}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === "local"}
              tabIndex={activeMode === "local" ? 0 : -1}
              className={`seg-btn${activeMode === "local" ? " active" : ""}`}
              onClick={() => void persistAsrConfig({ mode: "local" })}
              onKeyDown={(e) => {
                if (
                  e.key === "ArrowRight" ||
                  e.key === "ArrowLeft" ||
                  e.key === "End"
                ) {
                  e.preventDefault();
                  void persistAsrConfig({ mode: "cloud" });
                  (
                    e.currentTarget.nextElementSibling as HTMLElement | null
                  )?.focus();
                }
              }}
            >
              {t("settings.podcast.asrModeLocal")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === "cloud"}
              tabIndex={activeMode === "cloud" ? 0 : -1}
              className={`seg-btn${activeMode === "cloud" ? " active" : ""}`}
              onClick={() => void persistAsrConfig({ mode: "cloud" })}
              onKeyDown={(e) => {
                if (
                  e.key === "ArrowLeft" ||
                  e.key === "ArrowRight" ||
                  e.key === "Home"
                ) {
                  e.preventDefault();
                  void persistAsrConfig({ mode: "local" });
                  (
                    e.currentTarget.previousElementSibling as HTMLElement | null
                  )?.focus();
                }
              }}
            >
              {t("settings.podcast.asrModeCloud")}
            </button>
          </div>
        </Row>

        <Row
          label={t("settings.podcast.asrLanguage")}
          desc={t("settings.podcast.asrLanguageDesc")}
        >
          <Select<string>
            value={activeLanguage}
            options={ASR_LANGUAGE_OPTIONS.map((opt) => ({
              value: opt.value,
              label: t(opt.labelKey),
            }))}
            onChange={(v) => void persistAsrConfig({ language: v })}
          />
        </Row>

        {activeMode === "local" ? (
          <TinyAsrSettingsPanel
            language={i18n.language}
            activeLanguage={activeLanguage}
            asrConfig={asrConfig}
            onConfigSaved={(saved) => {
              const nextEngine = saved.localEngine ?? "qwen3";
              setPref({ podcastAsrLocalEngine: nextEngine });
              qc.setQueryData(["podcast-asr-config"], saved);
              void qc.invalidateQueries({ queryKey: ["podcast-asr-status"] });
              void qc.invalidateQueries({ queryKey: ["tinyasr-status"] });
            }}
          >
            <div className="settings-asr-card">
              <div className="settings-asr-card-head">
                <div>
                  <div className="settings-asr-card-title">
                    {t("settings.podcast.asrLocalModelTitle")}
                  </div>
                  <div className="settings-asr-card-desc">
                    {t("settings.podcast.asrLocalModelDesc")}
                  </div>
                </div>
                <span
                  className={`settings-asr-status-pill${asrStatus?.modelInstalled ? " is-ready" : ""}`}
                >
                  {asrStatus?.modelInstalled
                    ? t("settings.podcast.asrModelInstalled", {
                        size: formatBytesCompact(asrStatus.modelSizeBytes),
                      })
                    : t("settings.podcast.asrModelNotInstalled")}
                </span>
              </div>

              {downloadingModel && (
                <div className="settings-asr-progress">
                  <div className="settings-asr-progress-meta">
                    <span>{t(asrStageLabelKey(downloadStage))}</span>
                    <span>
                      {downloadBytes
                        ? `${formatBytesCompact(downloadBytes.done)} / ${formatBytesCompact(downloadBytes.total)} · ${downloadPct}%`
                        : `${downloadPct}%`}
                    </span>
                  </div>
                  <div
                    className="podcast-asr-progress-track"
                    role="progressbar"
                    aria-valuenow={downloadPct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className="podcast-asr-progress-fill"
                      style={{ width: `${Math.max(downloadPct, 4)}%` }}
                    />
                  </div>
                </div>
              )}

              {downloadError && (
                <div className="settings-asr-error" role="alert">
                  {downloadError}
                </div>
              )}

              <div className="settings-asr-card-actions">
                {downloadingModel ? (
                  <button
                    type="button"
                    className="btn"
                    onClick={handleCancelDownload}
                  >
                    {t("reader.podcastAsrCancel")}
                  </button>
                ) : asrStatus?.modelInstalled ? (
                  <button
                    type="button"
                    className="btn"
                    disabled={downloadingModel}
                    onClick={() => void handleDeleteModel()}
                  >
                    {t("settings.podcast.asrDeleteModel")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn primary"
                    onClick={handleDownloadModel}
                  >
                    {t("settings.podcast.asrDownloadModel")}
                  </button>
                )}
              </div>
            </div>
          </TinyAsrSettingsPanel>
        ) : (
          <div className="settings-asr-cloud">
            <Row
              label={t("settings.podcast.asrCloudProvider")}
              desc={t("settings.podcast.asrCloudProviderDesc")}
            >
              <Select<"doubao" | "siliconflow" | "groq" | "openai" | "custom">
                value={activeProvider}
                options={CLOUD_ASR_PRESETS.map((p) => ({
                  value: p.id,
                  label: t(p.labelKey),
                }))}
                onChange={handleProviderChange}
              />
            </Row>
            <Row
              label={t("settings.podcast.asrCloudBaseUrl")}
              desc={t("settings.podcast.asrCloudBaseUrlDesc")}
            >
              <input
                type="text"
                className="s-input"
                aria-label={t("settings.podcast.asrCloudBaseUrl")}
                value={cloudBaseUrl}
                placeholder={
                  activePreset.baseUrl || "https://api.example.com/v1"
                }
                onChange={(e) => setCloudBaseUrl(e.target.value)}
                onBlur={() => void persistAsrConfig({ cloudBaseUrl })}
                {...NO_AUTOCORRECT}
              />
            </Row>
            <Row
              label={t("settings.podcast.asrCloudModel")}
              desc={t("settings.podcast.asrCloudModelDesc")}
            >
              <>
                <input
                  type="text"
                  className="s-input"
                  aria-label={t("settings.podcast.asrCloudModel")}
                  list={`asr-models-${activeProvider}`}
                  value={cloudModel}
                  placeholder={activePreset.defaultModel || "whisper-1"}
                  onChange={(e) => setCloudModel(e.target.value)}
                  onBlur={() => void persistAsrConfig({ cloudModel })}
                  {...NO_AUTOCORRECT}
                />
                {activePreset.models.length > 0 && (
                  <datalist id={`asr-models-${activeProvider}`}>
                    {activePreset.models.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                )}
              </>
            </Row>
            <Row
              label={t("settings.podcast.asrCloudApiKey")}
              desc={t("settings.podcast.asrCloudApiKeyDesc")}
            >
              <div className="settings-asr-key-wrap">
                <input
                  type={showCloudKey ? "text" : "password"}
                  className="s-input"
                  aria-label={t("settings.podcast.asrCloudApiKey")}
                  value={cloudApiKey}
                  placeholder={
                    asrConfig?.hasCloudApiKey
                      ? t("settings.podcast.asrCloudApiKeySavedPlaceholder")
                      : t("settings.podcast.asrCloudApiKeyPlaceholder")
                  }
                  onChange={(e) => {
                    setCloudApiKey(e.target.value);
                    setCloudKeyDirty(true);
                  }}
                  onBlur={() => {
                    if (cloudKeyDirty || cloudApiKey !== "") {
                      void persistAsrConfig({ cloudApiKey });
                    }
                  }}
                  disabled={savingAsr}
                  {...NO_AUTOCORRECT}
                />
                <button
                  type="button"
                  className="btn"
                  onClick={() => setShowCloudKey((v) => !v)}
                >
                  {showCloudKey
                    ? t("settings.podcast.asrHideKey")
                    : t("settings.podcast.asrShowKey")}
                </button>
              </div>
            </Row>
            <div className="u-row-wrap u-mt-2">
              <button
                type="button"
                className="s-btn"
                onClick={validateCloudAsrConfig}
              >
                {pickLocaleCopy(i18n.language, {
                  en: "Check configuration",
                  zh: "校验配置",
                  ja: "設定を確認",
                })}
              </button>
              {cloudKeySavedNotice && (
                <span role="status" className="u-text-success-sm">
                  {pickLocaleCopy(i18n.language, {
                    en: "API key saved",
                    zh: "API 密钥已保存",
                    ja: "API キーを保存しました",
                  })}
                </span>
              )}
              {cloudCheckResult && (
                <span
                  role={cloudCheckResult.ok ? "status" : "alert"}
                  className={
                    cloudCheckResult.ok
                      ? "u-text-success-sm"
                      : "u-text-danger-sm"
                  }
                >
                  {cloudCheckResult.message}
                </span>
              )}
            </div>
          </div>
        )}
        {asrSaveError && (
          <div role="alert" className="s-inline-alert">
            <span>{asrSaveError}</span>
            {lastFailedAsrPayload && (
              <button
                type="button"
                className="s-btn"
                disabled={savingAsr}
                onClick={() => void persistAsrConfig(lastFailedAsrPayload)}
              >
                {t("common.retry")}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.podcast.studyGroup")}
        </h3>
        <Row
          label={t("settings.podcast.studyTabsEnabled")}
          desc={t("settings.podcast.studyTabsEnabledDesc")}
        >
          <Toggle
            checked={prefs.podcastStudyTabsEnabled}
            onChange={(v) => setPref({ podcastStudyTabsEnabled: v })}
          />
        </Row>
        <Row
          label={t("settings.podcast.defaultTab")}
          desc={t("settings.podcast.defaultTabDesc")}
        >
          <Select<PodcastTab>
            value={prefs.podcastDefaultTab}
            options={[
              { value: "shownotes", label: t("reader.podcastShowNotes") },
              { value: "transcript", label: t("reader.podcastTranscript") },
              { value: "guide", label: t("reader.podcastGuide") },
              { value: "deepread", label: t("reader.podcastDeepRead") },
            ]}
            onChange={(v) => setPref({ podcastDefaultTab: v })}
          />
        </Row>
        <Row
          label={t("settings.podcast.showInlineTimestamps")}
          desc={t("settings.podcast.showInlineTimestampsDesc")}
        >
          <Toggle
            checked={prefs.podcastShowInlineTimestamps}
            onChange={(v) => setPref({ podcastShowInlineTimestamps: v })}
          />
        </Row>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.podcast.playbackGroup")}
        </h3>
        <Row
          label={t("settings.podcast.autoPlayNext")}
          desc={t("settings.podcast.autoPlayNextDesc")}
        >
          <Toggle
            checked={prefs.podcastAutoPlayNext}
            onChange={(v) => setPref({ podcastAutoPlayNext: v })}
          />
        </Row>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.podcast.offlineDownloadsGroup")}
        </h3>
        <Row
          label={t("settings.podcast.cacheUsage")}
          desc={t("settings.podcast.cacheUsageDesc", {
            used: formatBytes(totalCachedBytes),
            quota: formatBytes(activeQuotaMb * 1024 * 1024),
            count: completedDownloads.length,
          })}
        >
          <button
            type="button"
            className="s-btn"
            disabled={completedDownloads.length === 0 || clearingDownloads}
            onClick={() => setConfirmClearDownloads(true)}
          >
            {t("settings.podcast.cacheClearAll")}
          </button>
        </Row>
        <Row
          label={t("settings.podcast.cacheQuota")}
          desc={t("settings.podcast.cacheQuotaDesc")}
        >
          <div className="settings-podcast-quota-wrap">
            <input
              type="number"
              min={MIN_CACHE_QUOTA_MB}
              step={64}
              className="modal-input settings-podcast-quota-input"
              aria-label={t("settings.podcast.cacheQuota")}
              value={quotaInput}
              onChange={(e) => {
                setQuotaInput(e.target.value);
                if (quotaError) setQuotaError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleSaveQuota();
                }
              }}
            />
            <button
              type="button"
              className="s-btn"
              disabled={savingQuota}
              onClick={() => void handleSaveQuota()}
            >
              {t("settings.podcast.cacheQuotaSave")}
            </button>
          </div>
        </Row>
        {quotaError && (
          <div className="settings-asr-error" role="alert">
            {quotaError}
          </div>
        )}

        <div className="settings-asr-card">
          {completedDownloads.length === 0 ? (
            <div className="settings-asr-card-desc">
              {t("settings.podcast.cacheEmpty")}
            </div>
          ) : (
            <ul className="settings-podcast-cache-list">
              {completedDownloads.map((item) => {
                const fileName =
                  item.filePath.split(/[/\\]/).pop() || item.filePath;
                const itemSize = item.totalBytes ?? item.downloadedBytes ?? 0;
                return (
                  <li
                    key={item.articleId}
                    className="settings-podcast-cache-item"
                  >
                    <div className="settings-podcast-cache-meta">
                      <span className="settings-podcast-cache-title">
                        {episodeTitles[item.articleId] ||
                          t("settings.podcast.cacheEpisodeFallback", {
                            id: item.articleId,
                          })}
                      </span>
                      <span
                        className="settings-podcast-cache-sub"
                        title={item.url}
                      >
                        {fileName} · {formatBytes(itemSize)}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="s-btn"
                      disabled={
                        deletingDownloadId === item.articleId ||
                        clearingDownloads
                      }
                      onClick={() => void handleDeleteDownload(item.articleId)}
                    >
                      {t("settings.podcast.cacheDeleteItem")}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {confirmClearDownloads && (
        <ConfirmDialog
          title={t("settings.podcast.cacheClearAllConfirmTitle")}
          message={t("settings.podcast.cacheClearAllConfirmMessage", {
            count: completedDownloads.length,
            size: formatBytes(totalCachedBytes),
          })}
          confirmLabel={t("settings.podcast.cacheClearAll")}
          onConfirm={() => {
            void handleClearAllDownloads();
          }}
          onClose={() => setConfirmClearDownloads(false)}
        />
      )}
    </>
  );
}

/* ── subscriptions ───────────────────────────────────────── */

/** The optional Folo API token, stored under the `folo_token` setting.
 *  With it, Folo shared-list imports see a list's full feed membership;
 *  without it Folo's backend embeds only the first few feeds. Saved on
 *  blur / Enter, like the other free-text fields. */
function FoloTokenGroup({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  // `null` while loading — the input stays empty and disabled until the
  // stored value lands, so a save can't race the initial read.
  const [stored, setStored] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  // The settled value, mirrored in a ref so a save queued behind another one
  // compares against the truth that previous save is about to produce, not
  // the value captured at its own blur time. Without the chain, blur → save
  // → clear input → blur again would skip the clear ("" == the stale stored
  // value) and leave the token in the DB while the input shows empty.
  const storedRef = useRef("");
  const saveChain = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    api
      .getSetting("folo_token")
      .then((v) => {
        const value = v ?? "";
        storedRef.current = value;
        setStored(value);
        setDraft(value);
      })
      .catch(() => setStored(""));
  }, []);

  const save = () => {
    if (stored === null) return;
    const next = draft.trim();
    saveChain.current = saveChain.current.then(async () => {
      // Re-checked inside the chain: an earlier save in flight may have
      // already written exactly this draft.
      if (next === storedRef.current.trim()) return;
      try {
        await api.setSetting("folo_token", next);
        storedRef.current = next;
        setStored(next);
        onToast(
          t(
            next
              ? "settings.subscriptions.foloTokenSaved"
              : "settings.subscriptions.foloTokenCleared",
          ),
        );
      } catch (e) {
        reportError(e);
      }
    });
  };

  return (
    <div className="settings-group u-mb-4">
      <h3 className="settings-group-title">
        {t("settings.subscriptions.foloTokenTitle")}
      </h3>
      <Row
        label={t("settings.subscriptions.foloTokenLabel")}
        desc={t("settings.subscriptions.foloTokenDesc")}
      >
        <input
          className="modal-input"
          type="password"
          aria-label={t("settings.subscriptions.foloTokenLabel")}
          style={{ width: 240, marginBottom: 0 }}
          {...NO_AUTOCORRECT}
          disabled={stored === null}
          value={draft}
          placeholder={t("settings.subscriptions.foloTokenPlaceholder")}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            // Enter just blurs — the blur handler performs the save, so
            // calling save() here too would fire two identical writes.
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
      </Row>
    </div>
  );
}

function SubscriptionsSection({
  feeds,
  folders,
  onToast,
  onAddFeed,
  onOpenFeedHealth,
}: {
  feeds: Feed[];
  folders: Folder[];
  onToast: (m: string) => void;
  onAddFeed: () => void;
  onOpenFeedHealth?: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const [search, setSearch] = useState("");
  const [confirmUnsubscribe, setConfirmUnsubscribe] = useState<Feed | null>(
    null,
  );
  const fileRef = useRef<HTMLInputElement>(null);
  const filtered = feeds.filter(
    (f) => !search || f.title.toLowerCase().includes(search.toLowerCase()),
  );

  // Per-feed refresh interval. "default" ⇒ null (follow the global setting),
  // "off" ⇒ the 525600-minute sentinel, otherwise the literal minute count.
  const REFRESH_OFF = 525600;
  const intervalOptions = [
    { value: "default", label: t("settings.subscriptions.refreshDefault") },
    { value: "15", label: t("settings.subscriptions.refresh15m") },
    { value: "30", label: t("settings.subscriptions.refresh30m") },
    { value: "60", label: t("settings.subscriptions.refresh1h") },
    { value: "360", label: t("settings.subscriptions.refresh6h") },
    { value: "720", label: t("settings.subscriptions.refresh12h") },
    { value: "1440", label: t("settings.subscriptions.refresh1d") },
    { value: "off", label: t("settings.subscriptions.refreshOff") },
  ];
  const intervalValue = (m: number | null) =>
    m == null ? "default" : m >= REFRESH_OFF ? "off" : String(m);
  const updateInterval = (f: Feed, v: string) => {
    const minutes =
      v === "default" ? null : v === "off" ? REFRESH_OFF : Number(v);
    api
      .setFeedRefreshInterval(f.id, minutes)
      .then(() => qc.invalidateQueries({ queryKey: ["feeds"] }))
      .catch((e) => reportError(e));
  };
  // Per-feed auto-translate: opening an article from a feed with this on
  // translates it into the configured target language straight away.
  const updateAutoTranslate = (f: Feed, enabled: boolean) => {
    api
      .setFeedAutoTranslate(f.id, enabled)
      .then(() => qc.invalidateQueries({ queryKey: ["feeds"] }))
      .catch((e) => reportError(e));
  };
  // Per-feed open mode (issue #110): how the feed's articles open in the
  // reader pane. "default" ⇒ null (reader view, honouring the global
  // auto-extract preference).
  const openModeOptions = [
    { value: "default", label: t("settings.subscriptions.openDefault") },
    { value: "reader", label: t("settings.subscriptions.openReader") },
    { value: "extracted", label: t("settings.subscriptions.openExtracted") },
    { value: "web", label: t("settings.subscriptions.openWeb") },
  ];
  const updateOpenMode = (f: Feed, v: string) => {
    const mode = v === "default" ? null : (v as "reader" | "extracted" | "web");
    api
      .setFeedOpenMode(f.id, mode)
      .then(() => qc.invalidateQueries({ queryKey: ["feeds"] }))
      .catch((e) => reportError(e));
  };
  const viewModeOptions = [
    { value: "default", label: t("settings.subscriptions.viewDefault") },
    { value: "list", label: t("settings.appearance.listStyleList") },
    { value: "card", label: t("settings.appearance.listStyleCard") },
    { value: "gallery", label: t("settings.appearance.listStyleGallery") },
  ];
  const updateViewMode = (f: Feed, v: string) => {
    const mode = v === "default" ? null : (v as "list" | "card" | "gallery");
    api
      .setFeedViewMode(f.id, mode)
      .then(() => qc.invalidateQueries({ queryKey: ["feeds"] }))
      .catch((e) => reportError(e));
  };

  const [importingOpml, setImportingOpml] = useState(false);
  const [exportingOpml, setExportingOpml] = useState(false);
  const [opmlModal, setOpmlModal] = useState<
    | { mode: "import"; fileName: string; preview: OpmlPreview }
    | { mode: "export" }
    | null
  >(null);
  const importingOpmlRef = useRef(false);
  const exportingOpmlRef = useRef(false);

  const exportOpmlDirect = async () => {
    if (exportingOpmlRef.current || importingOpmlRef.current) return;
    exportingOpmlRef.current = true;
    setExportingOpml(true);
    try {
      const xml = await api.exportOpml();
      const saved = await saveTextFile(xml, "subscriptions.opml", "OPML", [
        "opml",
        "xml",
      ]);
      if (saved) onToast(t("settings.subscriptions.opmlExported"));
    } catch (e) {
      reportError(e);
    } finally {
      exportingOpmlRef.current = false;
      setExportingOpml(false);
    }
  };

  const openExportOpml = () => {
    if (exportingOpmlRef.current || importingOpmlRef.current) return;
    const hasExportable = feeds.some((f) => isExportableFeed(f));
    if (!hasExportable) {
      void exportOpmlDirect();
      return;
    }
    setOpmlModal({ mode: "export" });
  };

  const confirmExportOpml = async (feedIds: number[]) => {
    if (exportingOpmlRef.current || importingOpmlRef.current) return;
    exportingOpmlRef.current = true;
    setExportingOpml(true);
    try {
      const xml = await exportSelectedOpmlXml(folders, feeds, feedIds);
      const saved = await saveTextFile(xml, "subscriptions.opml", "OPML", [
        "opml",
        "xml",
      ]);
      if (saved) {
        onToast(t("settings.subscriptions.opmlExported"));
        setOpmlModal(null);
      }
    } catch (e) {
      reportError(e);
    } finally {
      exportingOpmlRef.current = false;
      setExportingOpml(false);
    }
  };

  const importOpml = async (file: File) => {
    if (importingOpmlRef.current || exportingOpmlRef.current) return;
    try {
      const content = await file.text();
      const preview = await previewOpmlContent(content, feeds);
      if (preview.totalFeeds === 0) {
        importingOpmlRef.current = true;
        setImportingOpml(true);
        try {
          await importOpmlFile(file, qc, t, onToast);
        } finally {
          importingOpmlRef.current = false;
          setImportingOpml(false);
        }
        return;
      }
      setOpmlModal({ mode: "import", fileName: file.name, preview });
    } catch (e) {
      reportError(e);
    }
  };

  const confirmImportOpml = async (items: OpmlImportSelection[]) => {
    if (importingOpmlRef.current || exportingOpmlRef.current) return;
    importingOpmlRef.current = true;
    setImportingOpml(true);
    try {
      const count = await importSelectedOpmlFeeds(items, qc, t, onToast);
      if (count !== null) {
        setOpmlModal(null);
      }
    } finally {
      importingOpmlRef.current = false;
      setImportingOpml(false);
    }
  };

  const unsubscribe = (f: Feed) =>
    api
      .deleteFeed(f.id)
      .then(() => {
        // Unsubscribing touches only article-bearing caches — unlike OPML
        // import, it needs no full invalidation.
        actions.refreshAfterBulk();
        onToast(t("settings.subscriptions.unsubscribed", { title: f.title }));
      })
      .catch((e) => reportError(e));

  return (
    <>
      <input
        ref={fileRef}
        type="file"
        accept=".opml,.xml"
        aria-label={t("settings.subscriptions.importOpml")}
        className="u-hidden-input"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) importOpml(f);
          e.target.value = "";
        }}
      />
      <div className="settings-group u-mb-4">
        <div className="u-row">
          <div className="s-search-box">
            <Icon name="search" size={13} color="var(--muted)" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label={t("settings.subscriptions.searchPlaceholder")}
              placeholder={t("settings.subscriptions.searchPlaceholder")}
              {...NO_AUTOCORRECT}
              className="s-search-input"
            />
          </div>
          {onOpenFeedHealth && (
            <button type="button" className="s-btn" onClick={onOpenFeedHealth}>
              <Icon name="alert" size={12} /> {t("feedHealth.openButton")}
            </button>
          )}
          <button
            type="button"
            className="s-btn"
            disabled={importingOpml || exportingOpml}
            onClick={() => fileRef.current?.click()}
          >
            <Icon name="arrow-down" size={12} />{" "}
            {importingOpml
              ? t("settings.subscriptions.importingOpml")
              : t("settings.subscriptions.importOpml")}
          </button>
          <button
            type="button"
            className="s-btn"
            disabled={exportingOpml || importingOpml}
            onClick={() => openExportOpml()}
          >
            <Icon name="arrow-up" size={12} />{" "}
            {exportingOpml
              ? t("settings.subscriptions.exportingOpml")
              : t("settings.subscriptions.export")}
          </button>
          <button type="button" className="s-btn primary" onClick={onAddFeed}>
            <Icon name="plus" size={12} /> {t("common.add")}
          </button>
        </div>
      </div>
      <FoloTokenGroup onToast={onToast} />
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.subscriptions.feedsCount", { count: filtered.length })}
        </h3>
        <div>
          {filtered.map((f) => (
            <div key={f.id} className="s-feed-row">
              <FeedAvatar
                title={f.title}
                faviconUrl={f.faviconUrl}
                seed={f.id}
                className="feed-avatar--sm"
              />
              <div className="s-feed-info">
                <span className="name" title={f.title}>
                  {f.title}
                </span>
                <span className="url" title={feedHost(f)}>
                  {feedHost(f)}
                </span>
              </div>
              <div className="actions">
                {/* biome-ignore lint/a11y/noLabelWithoutControl: pre-existing accessibility pattern preserved during Biome adoption */}
                <label
                  className="s-feed-autotr"
                  title={t("settings.subscriptions.autoTranslateDesc")}
                >
                  <Icon name="globe" size={13} color="var(--muted)" />
                  <Toggle
                    checked={f.autoTranslate}
                    onChange={(v) => updateAutoTranslate(f, v)}
                    aria-label={t("settings.subscriptions.autoTranslate")}
                  />
                </label>
                <Select
                  value={f.openMode ?? "default"}
                  options={openModeOptions}
                  onChange={(v) => updateOpenMode(f, v)}
                  aria-label={t("settings.subscriptions.openMode")}
                />
                <Select
                  value={f.viewMode ?? "default"}
                  options={viewModeOptions}
                  onChange={(v) => updateViewMode(f, v)}
                  aria-label={t("settings.subscriptions.viewMode")}
                />
                <Select
                  value={intervalValue(f.refreshIntervalMin)}
                  options={intervalOptions}
                  onChange={(v) => updateInterval(f, v)}
                  aria-label={t("settings.subscriptions.refreshInterval")}
                />
                <button
                  type="button"
                  className="icon-btn"
                  title={t("settings.subscriptions.unsubscribe")}
                  onClick={() => setConfirmUnsubscribe(f)}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          ))}
          {filtered.length === 0 && (
            <div
              style={{
                padding: "16px 4px",
                fontSize: 13,
                color: "var(--muted)",
              }}
            >
              {t("settings.subscriptions.noMatch")}
            </div>
          )}
        </div>
      </div>
      {confirmUnsubscribe && (
        <ConfirmDialog
          title={t("settings.subscriptions.unsubscribe")}
          message={confirmUnsubscribe.title}
          confirmLabel={t("settings.subscriptions.unsubscribe")}
          onConfirm={() => void unsubscribe(confirmUnsubscribe)}
          onClose={() => setConfirmUnsubscribe(null)}
        />
      )}
      {opmlModal && (
        <OpmlTransferModal
          mode={opmlModal.mode}
          fileName={
            opmlModal.mode === "import" ? opmlModal.fileName : undefined
          }
          preview={opmlModal.mode === "import" ? opmlModal.preview : undefined}
          feeds={feeds}
          folders={folders}
          busy={importingOpml || exportingOpml}
          onClose={() => setOpmlModal(null)}
          onConfirmImport={(items) => void confirmImportOpml(items)}
          onConfirmExport={(ids) => void confirmExportOpml(ids)}
        />
      )}
    </>
  );
}

const RSSHUB_CN_MIRROR_KEY = "papr.rsshubCnMirror";

/**
 * The local RSSHub engine (route marketplace): installs the Bun runtime and
 * official `rsshub` npm package into the app data dir and executes `rsshub://`
 * subscriptions on this machine. No hosted instance is ever contacted.
 */
type EngineAction =
  | null
  | "install"
  | "update"
  | "check"
  | "browserInstall"
  | "browserUninstall"
  | "uninstall";

// Module scope, not component state: switching settings sections unmounts the
// group, and an in-flight install must not become clickable again on return.
let enginePendingAction: EngineAction = null;
const engineActionListeners = new Set<() => void>();

function setEnginePendingAction(next: EngineAction) {
  enginePendingAction = next;
  for (const fn of engineActionListeners) fn();
}

const subscribeEnginePendingAction = (fn: () => void) => {
  engineActionListeners.add(fn);
  return () => {
    engineActionListeners.delete(fn);
  };
};
const getEnginePendingAction = () => enginePendingAction;

function useEnginePendingAction(): EngineAction {
  return useSyncExternalStore(
    subscribeEnginePendingAction,
    getEnginePendingAction,
    getEnginePendingAction,
  );
}

// Same reason as above: a check that finishes after the user switches panes
// must still show its result on return. The mirror travels with the result so
// a stale check made against the other registry is ignored.
type EngineUpdateResult = {
  mirror: boolean;
  info: RsshubEngineUpdateInfo;
} | null;

let engineUpdateResult: EngineUpdateResult = null;
const engineUpdateListeners = new Set<() => void>();

function setEngineUpdateResult(next: EngineUpdateResult) {
  engineUpdateResult = next;
  for (const fn of engineUpdateListeners) fn();
}

const subscribeEngineUpdateResult = (fn: () => void) => {
  engineUpdateListeners.add(fn);
  return () => {
    engineUpdateListeners.delete(fn);
  };
};
const getEngineUpdateResult = () => engineUpdateResult;

function useEngineUpdateResult(): EngineUpdateResult {
  return useSyncExternalStore(
    subscribeEngineUpdateResult,
    getEngineUpdateResult,
    getEngineUpdateResult,
  );
}

function RsshubEngineGroup() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const status = useQuery({
    queryKey: ["rsshub-engine"],
    queryFn: api.engineStatus,
  });
  const [cnMirror, setCnMirror] = useState<boolean>(() => {
    try {
      return localStorage.getItem(RSSHUB_CN_MIRROR_KEY) === "true";
    } catch {
      return false;
    }
  });
  const updateResult = useEngineUpdateResult();
  const busyAction = useEnginePendingAction();

  const info = status.data?.info ?? null;
  const installed = status.data?.installed ?? false;
  const hasBrowser = info?.flavor === "browser";
  const busy = busyAction !== null;
  const updateInfo =
    updateResult?.mirror === cnMirror ? updateResult.info : null;

  const refresh = () => qc.invalidateQueries({ queryKey: ["rsshub-engine"] });

  const toggleCnMirror = (next: boolean) => {
    setCnMirror(next);
    setEngineUpdateResult(null);
    try {
      localStorage.setItem(RSSHUB_CN_MIRROR_KEY, String(next));
    } catch {
      // ignore storage errors
    }
  };

  const runAction = async (
    kind: NonNullable<typeof busyAction>,
    fn: () => Promise<void>,
  ) => {
    if (enginePendingAction !== null) return;
    setEnginePendingAction(kind);
    try {
      await fn();
    } catch (e) {
      reportError(e);
    } finally {
      setEnginePendingAction(null);
    }
  };

  const installOrUpdate = () => {
    // Without a settled status we do not know whether this is a first install
    // (which may resolve `latest`) or an update the user never confirmed.
    if (!status.isSuccess) return;
    void runAction(installed ? "update" : "install", async () => {
      await api.engineInstallOrUpdate(cnMirror, updateInfo?.latestVersion);
      setEngineUpdateResult(null);
      await refresh();
    });
  };

  const checkUpdate = () =>
    runAction("check", async () => {
      const res = await api.engineCheckUpdate(cnMirror);
      setEngineUpdateResult({ mirror: cnMirror, info: res });
    });

  const installBrowser = () =>
    runAction("browserInstall", async () => {
      await api.engineInstallBrowser();
      await refresh();
    });

  const uninstallBrowser = () =>
    runAction("browserUninstall", async () => {
      await api.engineUninstallBrowser();
      await refresh();
    });

  const uninstall = () =>
    runAction("uninstall", async () => {
      await api.engineUninstall();
      setEngineUpdateResult(null);
      await refresh();
    });

  const engineDesc = (() => {
    if (busyAction === "install" || busyAction === "update") {
      return t("settings.rsshub.engineInstallingHint");
    }
    if (status.isError) return t("settings.rsshub.engineStatusError");
    if (status.isPending) return t("settings.rsshub.engineStatusLoading");
    if (!installed) return t("settings.rsshub.engineNotInstalledDesc");
    const state = t(
      status.data?.running
        ? "settings.rsshub.engineRunning"
        : "settings.rsshub.engineIdle",
    );
    return hasBrowser
      ? `${state} · ${t("settings.rsshub.engineFlavorBrowser")}`
      : state;
  })();

  return (
    <div className="settings-group u-mb-4">
      <h3 className="settings-group-title">
        {t("settings.rsshub.engineTitle")}
      </h3>
      <p className="settings-group-desc">{t("settings.rsshub.engineDesc")}</p>
      <Row
        label={
          installed
            ? t("settings.rsshub.engineVersion", {
                rsshub: info?.rsshubVersion ?? "",
                bun: info?.bunVersion ?? "",
              })
            : t("settings.rsshub.engineNotInstalled")
        }
        desc={engineDesc}
      >
        <div
          style={{
            display: "flex",
            gap: 8,
            alignItems: "center",
            flexWrap: "wrap",
            justifyContent: "flex-end",
          }}
        >
          {installed ? (
            <>
              {updateInfo && !updateInfo.updateAvailable && (
                <span className="u-text-muted-sm">
                  {t("settings.rsshub.engineUpToDate")}
                </span>
              )}
              {updateInfo?.updateAvailable && (
                <button
                  type="button"
                  className="s-btn primary"
                  disabled={busy}
                  onClick={installOrUpdate}
                >
                  <Icon name="arrow-down" size={12} />
                  {t(
                    busyAction === "update"
                      ? "settings.rsshub.engineUpdating"
                      : "settings.rsshub.engineUpdateTo",
                    { version: updateInfo.latestVersion },
                  )}
                </button>
              )}
              <button
                type="button"
                className="s-btn"
                disabled={busy}
                onClick={checkUpdate}
              >
                <Icon name="refresh" size={12} />
                {t(
                  busyAction === "check"
                    ? "settings.rsshub.engineChecking"
                    : "settings.rsshub.engineCheckUpdate",
                )}
              </button>
              <button
                type="button"
                className="icon-btn"
                title={t("settings.rsshub.engineUninstall")}
                aria-label={t("settings.rsshub.engineUninstall")}
                disabled={busy}
                onClick={() => setConfirmUninstall(true)}
              >
                <Icon name="trash" size={13} />
              </button>
            </>
          ) : status.isError ? (
            <button
              type="button"
              className="s-btn"
              onClick={() => void status.refetch()}
            >
              <Icon name="refresh" size={12} />
              {t("settings.rsshub.engineStatusRetry")}
            </button>
          ) : (
            <button
              type="button"
              className="s-btn primary"
              disabled={busy || status.isPending}
              onClick={installOrUpdate}
            >
              <Icon name="arrow-down" size={12} />
              {t(
                busyAction === "install"
                  ? "settings.rsshub.engineInstalling"
                  : "settings.rsshub.engineInstall",
              )}
            </button>
          )}
        </div>
      </Row>
      <Row
        label={t("settings.rsshub.cnMirrorLabel")}
        desc={t("settings.rsshub.cnMirrorDesc")}
      >
        <Toggle checked={cnMirror} disabled={busy} onChange={toggleCnMirror} />
      </Row>
      {installed && (
        <Row
          label={t("settings.rsshub.browserLabel")}
          desc={
            busyAction === "browserInstall"
              ? t("settings.rsshub.browserInstallingHint")
              : t(
                  hasBrowser
                    ? "settings.rsshub.browserInstalledDesc"
                    : "settings.rsshub.browserMissingDesc",
                )
          }
        >
          {hasBrowser ? (
            <button
              type="button"
              className="s-btn"
              disabled={busy}
              onClick={uninstallBrowser}
            >
              {t(
                busyAction === "browserUninstall"
                  ? "settings.rsshub.browserRemoving"
                  : "settings.rsshub.browserRemove",
              )}
            </button>
          ) : (
            <button
              type="button"
              className="s-btn"
              disabled={busy}
              onClick={installBrowser}
            >
              <Icon name="arrow-down" size={12} />
              {t(
                busyAction === "browserInstall"
                  ? "settings.rsshub.browserInstalling"
                  : "settings.rsshub.browserInstall",
              )}
            </button>
          )}
        </Row>
      )}
      {confirmUninstall && (
        <ConfirmDialog
          title={t("settings.rsshub.engineUninstall")}
          message={pickLocaleCopy(i18n.language, {
            en: "Uninstall the local RSSHub engine? You can reinstall it later from Settings.",
            zh: "确定要卸载本地 RSSHub 引擎吗？之后可随时在设置中重新安装。",
            ja: "ローカル RSSHub エンジンをアンインストールしますか？後から設定で再インストールできます。",
          })}
          confirmLabel={t("settings.rsshub.engineUninstall")}
          onConfirm={() => {
            setConfirmUninstall(false);
            void uninstall();
          }}
          onClose={() => setConfirmUninstall(false)}
        />
      )}
    </div>
  );
}

const WEBXTRACT_CN_MIRROR_KEY = "papr-webxtract-cn-mirror";

type WebxtractAction = null | "install" | "update" | "check" | "uninstall";

let webxtractPendingAction: WebxtractAction = null;
const webxtractActionListeners = new Set<() => void>();

function setWebxtractPendingAction(next: WebxtractAction) {
  webxtractPendingAction = next;
  for (const fn of webxtractActionListeners) fn();
}

const subscribeWebxtractPendingAction = (fn: () => void) => {
  webxtractActionListeners.add(fn);
  return () => {
    webxtractActionListeners.delete(fn);
  };
};
const getWebxtractPendingAction = () => webxtractPendingAction;

function useWebxtractPendingAction(): WebxtractAction {
  return useSyncExternalStore(
    subscribeWebxtractPendingAction,
    getWebxtractPendingAction,
    getWebxtractPendingAction,
  );
}

type WebxtractUpdateResult = {
  mirror: boolean;
  info: WebxtractEngineUpdateInfo;
} | null;

let webxtractUpdateResult: WebxtractUpdateResult = null;
const webxtractUpdateListeners = new Set<() => void>();

function setWebxtractUpdateResult(next: WebxtractUpdateResult) {
  webxtractUpdateResult = next;
  for (const fn of webxtractUpdateListeners) fn();
}

const subscribeWebxtractUpdateResult = (fn: () => void) => {
  webxtractUpdateListeners.add(fn);
  return () => {
    webxtractUpdateListeners.delete(fn);
  };
};
const getWebxtractUpdateResult = () => webxtractUpdateResult;

function useWebxtractUpdateResult(): WebxtractUpdateResult {
  return useSyncExternalStore(
    subscribeWebxtractUpdateResult,
    getWebxtractUpdateResult,
    getWebxtractUpdateResult,
  );
}

function WebxtractEngineGroup() {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const status = useQuery({
    queryKey: ["webxtract-engine"],
    queryFn: api.webxtractEngineStatus,
  });
  const enabledSetting = usePersistedSetting<boolean>({
    settingKey: "webxtract_enabled",
    defaultValue: false,
    parse: (raw) => {
      const v = raw.trim().toLowerCase();
      return v === "true" || v === "1" || v === "yes" || v === "on";
    },
    serialize: (val) => (val ? "true" : "false"),
  });
  const [cnMirror, setCnMirror] = useState<boolean>(() => {
    try {
      return localStorage.getItem(WEBXTRACT_CN_MIRROR_KEY) === "true";
    } catch {
      return false;
    }
  });
  const updateResult = useWebxtractUpdateResult();
  const busyAction = useWebxtractPendingAction();

  const info = status.data?.info ?? null;
  const installed = status.data?.installed ?? false;
  const busy = busyAction !== null;
  const updateInfo =
    updateResult?.mirror === cnMirror ? updateResult.info : null;

  const refresh = () =>
    qc.invalidateQueries({ queryKey: ["webxtract-engine"] });

  const toggleCnMirror = (next: boolean) => {
    setCnMirror(next);
    setWebxtractUpdateResult(null);
    try {
      localStorage.setItem(WEBXTRACT_CN_MIRROR_KEY, String(next));
    } catch {
      // ignore storage errors
    }
  };

  const runAction = async (
    kind: NonNullable<typeof busyAction>,
    fn: () => Promise<void>,
  ) => {
    if (webxtractPendingAction !== null) return;
    setWebxtractPendingAction(kind);
    try {
      await fn();
    } catch (e) {
      reportError(e);
    } finally {
      setWebxtractPendingAction(null);
    }
  };

  const installOrUpdate = () => {
    if (!status.isSuccess) return;
    void runAction(installed ? "update" : "install", async () => {
      await api.webxtractEngineInstallOrUpdate(
        cnMirror,
        updateInfo?.latestVersion,
      );
      setWebxtractUpdateResult(null);
      await refresh();
    });
  };

  const checkUpdate = () =>
    runAction("check", async () => {
      const res = await api.webxtractEngineCheckUpdate(cnMirror);
      setWebxtractUpdateResult({ mirror: cnMirror, info: res });
    });

  const uninstall = () =>
    runAction("uninstall", async () => {
      await api.webxtractEngineUninstall();
      setWebxtractUpdateResult(null);
      await refresh();
    });

  const engineDesc = (() => {
    if (busyAction === "install" || busyAction === "update") {
      return t("settings.webxtract.installingHint");
    }
    if (status.isError) return t("settings.webxtract.statusError");
    if (status.isPending) return t("settings.webxtract.statusLoading");
    if (!installed) return t("settings.webxtract.notInstalledDesc");
    const state = t(
      status.data?.running
        ? "settings.webxtract.running"
        : "settings.webxtract.idle",
    );
    return info?.sharedBun
      ? `${state} · ${t("settings.webxtract.sharedBunTag")}`
      : state;
  })();

  return (
    <div className="settings-group u-mb-4">
      <h3 className="settings-group-title">{t("settings.webxtract.title")}</h3>
      <p className="settings-group-desc">{t("settings.webxtract.desc")}</p>
      <Row
        label={t("settings.webxtract.enableLabel")}
        desc={t("settings.webxtract.enableDesc")}
      >
        <Toggle
          checked={enabledSetting.value}
          disabled={enabledSetting.saving}
          onChange={(next) => void enabledSetting.commit(next)}
        />
      </Row>
      <Row
        label={
          installed
            ? t("settings.webxtract.version", {
                webxtract: info?.webxtractVersion ?? "",
                bun: info?.bunVersion ?? "",
              })
            : t("settings.webxtract.notInstalled")
        }
        desc={engineDesc}
      >
        <div
          style={{
            display: "flex",
            gap: 8,
            alignItems: "center",
            flexWrap: "wrap",
            justifyContent: "flex-end",
          }}
        >
          {installed ? (
            <>
              {updateInfo && !updateInfo.updateAvailable && (
                <span className="u-text-muted-sm">
                  {t("settings.webxtract.upToDate")}
                </span>
              )}
              {updateInfo?.updateAvailable && (
                <button
                  type="button"
                  className="s-btn primary"
                  disabled={busy}
                  onClick={installOrUpdate}
                >
                  <Icon name="arrow-down" size={12} />
                  {t(
                    busyAction === "update"
                      ? "settings.webxtract.updating"
                      : "settings.webxtract.updateTo",
                    { version: updateInfo.latestVersion },
                  )}
                </button>
              )}
              <button
                type="button"
                className="s-btn"
                disabled={busy}
                onClick={checkUpdate}
              >
                <Icon name="refresh" size={12} />
                {t(
                  busyAction === "check"
                    ? "settings.webxtract.checking"
                    : "settings.webxtract.checkUpdate",
                )}
              </button>
              <button
                type="button"
                className="icon-btn"
                title={t("settings.webxtract.uninstall")}
                aria-label={t("settings.webxtract.uninstall")}
                disabled={busy}
                onClick={() => setConfirmUninstall(true)}
              >
                <Icon name="trash" size={13} />
              </button>
            </>
          ) : status.isError ? (
            <button
              type="button"
              className="s-btn"
              onClick={() => void status.refetch()}
            >
              <Icon name="refresh" size={12} />
              {t("settings.webxtract.statusRetry")}
            </button>
          ) : (
            <button
              type="button"
              className="s-btn primary"
              disabled={busy || status.isPending}
              onClick={installOrUpdate}
            >
              <Icon name="arrow-down" size={12} />
              {t(
                busyAction === "install"
                  ? "settings.webxtract.installing"
                  : "settings.webxtract.install",
              )}
            </button>
          )}
        </div>
      </Row>
      <Row
        label={t("settings.webxtract.cnMirrorLabel")}
        desc={t("settings.webxtract.cnMirrorDesc")}
      >
        <Toggle checked={cnMirror} disabled={busy} onChange={toggleCnMirror} />
      </Row>
      {confirmUninstall && (
        <ConfirmDialog
          title={t("settings.webxtract.uninstall")}
          message={pickLocaleCopy(i18n.language, {
            en: "Uninstall the local Webxtract engine? You can reinstall it later from Settings.",
            zh: "确定要卸载本地 Webxtract 引擎吗？之后可随时在设置中重新安装。",
            ja: "ローカル Webxtract エンジンをアンインストールしますか？後から設定で再インストールできます。",
          })}
          confirmLabel={t("settings.webxtract.uninstall")}
          onConfirm={() => {
            setConfirmUninstall(false);
            void uninstall();
          }}
          onClose={() => setConfirmUninstall(false)}
        />
      )}
    </div>
  );
}

/* ── sync ────────────────────────────────────────────────── */
function formatCountdown(totalSecs: number): string {
  const clamped = Math.max(0, Math.floor(totalSecs));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function MobileWebGroup({ onToast }: { onToast: (m: string) => void }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const webStatus = useQuery({
    queryKey: ["web-server-status"],
    queryFn: api.webServerStatus,
  });
  const [portInput, setPortInput] = useState("14320");
  const [portError, setPortError] = useState<string | null>(null);
  const [selectedUrlIdx, setSelectedUrlIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [refreshingQr, setRefreshingQr] = useState(false);
  const [pairCodeRemaining, setPairCodeRemaining] = useState<number | null>(
    null,
  );
  // Server-side opt-in: the LAN token alone must not authorise exporting
  // article text to an AI provider. Off unless the owner turns it on here.
  const [dedupOnLan, setDedupOnLan] = useState(false);
  const [dedupOnLanLocked, setDedupOnLanLocked] = useState(false);

  useEffect(() => {
    api
      .getSetting("lan_dedup_enabled")
      .then((v) => setDedupOnLan(v === "1"))
      .catch((e) => {
        // The stored value may be "1": showing "off" while the server still
        // allows LAN dedup would mislead the owner. Report and lock the toggle.
        reportError(e);
        setDedupOnLanLocked(true);
      });
  }, []);

  const toggleDedupOnLan = (on: boolean) => {
    const prev = dedupOnLan;
    setDedupOnLan(on);
    api.setSetting("lan_dedup_enabled", on ? "1" : "0").catch((e) => {
      // Keep the UI honest: a failed write leaves the server on its old value.
      setDedupOnLan(prev);
      reportError(e);
    });
  };

  useEffect(() => {
    if (webStatus.data?.port) {
      setPortInput(String(webStatus.data.port));
    }
  }, [webStatus.data?.port]);

  const running = webStatus.data?.running ?? false;
  const serverExpiresIn = webStatus.data?.pairCodeExpiresInSecs ?? null;

  useEffect(() => {
    if (!running || serverExpiresIn == null || serverExpiresIn <= 0) {
      setPairCodeRemaining(null);
      return;
    }
    setPairCodeRemaining(serverExpiresIn);
  }, [running, serverExpiresIn]);

  const countdownActive =
    running && pairCodeRemaining != null && pairCodeRemaining > 0;

  useEffect(() => {
    if (!countdownActive) {
      return;
    }
    const timer = window.setInterval(() => {
      setPairCodeRemaining((prev) => {
        if (prev == null || prev <= 1) return 0;
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [countdownActive]);

  const urls = webStatus.data?.urls ?? [];
  const accessUrl = urls[selectedUrlIdx] ?? webStatus.data?.url ?? null;
  const token = webStatus.data?.token ?? null;
  const hasActivePairCode =
    running &&
    pairCodeRemaining != null &&
    pairCodeRemaining > 0 &&
    Boolean(accessUrl && accessUrl.includes("?pair="));
  // The stable link carries the long-lived token instead of the short-lived
  // pairing code, so an installed PWA never has to re-pair. The token rides in
  // the fragment: a query string would reach the server and any Referer header
  // on the first asset load, while a fragment never leaves the browser.
  const stableUrl = useMemo(() => {
    if (!accessUrl || !token) return "";
    try {
      const u = new URL(accessUrl);
      return `${u.protocol}//${u.host}/#token=${encodeURIComponent(token)}`;
    } catch {
      return "";
    }
  }, [accessUrl, token]);
  const qrDataUrl = useMemo(() => {
    if (!accessUrl) return "";
    try {
      return renderQrSvgDataUrl(accessUrl, { size: 156, strict: true });
    } catch {
      return "";
    }
  }, [accessUrl]);

  const toggleServer = async () => {
    if (!running) {
      const trimmed = portInput.trim();
      const parsed = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : NaN;
      if (!Number.isFinite(parsed) || parsed < 1024 || parsed > 65535) {
        setPortError(
          pickLocaleCopy(i18n.language, {
            en: "Port must be an integer between 1024 and 65535.",
            zh: "端口必须为 1024–65535 之间的整数。",
            ja: "ポート番号は 1024〜65535 の整数で指定してください。",
          }),
        );
        return;
      }
      setPortError(null);
      setBusy(true);
      try {
        await api.webServerStart(parsed);
      } catch (e) {
        reportError(e);
      } finally {
        await qc.invalidateQueries({ queryKey: ["web-server-status"] });
        setBusy(false);
      }
      return;
    }

    setPortError(null);
    setBusy(true);
    try {
      await api.webServerStop();
    } catch (e) {
      reportError(e);
    } finally {
      // Refresh even on failure: a start that persisted but failed to answer
      // still leaves the server running, so the UI must show the real state.
      await qc.invalidateQueries({ queryKey: ["web-server-status"] });
      setBusy(false);
    }
  };

  const refreshPairCode = async () => {
    if (!running || refreshingQr) return;
    setRefreshingQr(true);
    try {
      const next = await api.webServerRefreshPairCode();
      qc.setQueryData(["web-server-status"], next);
      setPairCodeRemaining(next.pairCodeExpiresInSecs ?? null);
      if (next.running) {
        onToast(t("settings.sync.mobileWebQrRefreshed"));
      }
    } catch (e) {
      reportError(e);
    } finally {
      setRefreshingQr(false);
    }
  };

  const copyUrl = async () => {
    if (!accessUrl) return;
    try {
      await navigator.clipboard.writeText(accessUrl);
      onToast(t("settings.sync.mobileWebCopied"));
    } catch (e) {
      reportError(e);
    }
  };

  const copyText = async (text: string, doneMsg: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      onToast(doneMsg);
    } catch (e) {
      reportError(e);
    }
  };

  return (
    <div className="settings-group">
      <h3 className="settings-group-title">
        {t("settings.sync.mobileWebTitle")}
      </h3>
      <p className="settings-group-desc u-mb-3">
        {t("settings.sync.mobileWebDesc")}
      </p>

      <div className="s-service u-mb-3">
        <div
          className="logo"
          style={{ background: running ? "var(--success)" : "var(--muted)" }}
        >
          <Icon name="globe" size={16} />
        </div>
        <div className="info">
          <div className="title">{t("settings.sync.mobileWebTitle")}</div>
          <div className="desc">
            {running
              ? accessUrl
              : `${t("settings.sync.mobileWebPort")}: ${portInput}`}
          </div>
        </div>
        <span className={`status ${running ? "on" : ""}`}>
          {running
            ? t("settings.sync.mobileWebRunning")
            : t("settings.sync.mobileWebStopped")}
        </span>
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        }}
      >
        <label
          style={{
            fontSize: 13,
            color: "var(--muted)",
            display: "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          {t("settings.sync.mobileWebPort")}
          <input
            className="modal-input"
            style={{ width: 88, margin: 0 }}
            type="number"
            min={1024}
            max={65535}
            disabled={running || busy}
            value={portInput}
            onChange={(e) => {
              setPortInput(e.target.value);
              if (portError) setPortError(null);
            }}
          />
        </label>
        <button
          type="button"
          className={`s-btn ${running ? "" : "primary"}`}
          onClick={toggleServer}
          disabled={busy}
        >
          {running
            ? t("settings.sync.mobileWebStop")
            : t("settings.sync.mobileWebStart")}
        </button>
        {running && accessUrl && (
          <button type="button" className="s-btn" onClick={copyUrl}>
            {t("settings.sync.mobileWebCopy")}
          </button>
        )}
        {running && (
          <button
            type="button"
            className="s-btn"
            onClick={refreshPairCode}
            disabled={refreshingQr || busy}
          >
            {t("settings.sync.mobileWebQrRefresh")}
          </button>
        )}
      </div>

      {portError && (
        <div role="alert" className="u-mt-2 u-text-danger-sm">
          {portError}
        </div>
      )}

      {running && accessUrl && (
        <div className="s-mobile-qr-card">
          {qrDataUrl && (
            <img
              src={qrDataUrl}
              alt="QR Code"
              width={156}
              height={156}
              className={`s-mobile-qr-img${hasActivePairCode ? "" : " is-inactive"}`}
            />
          )}
          <div className="s-mobile-qr-meta">
            <div className="u-row-wrap u-mb-2">
              <span
                data-testid="qr-expiry-status"
                className={`s-mobile-badge${hasActivePairCode ? " is-active" : ""}`}
              >
                {hasActivePairCode && pairCodeRemaining != null
                  ? t("settings.sync.mobileWebQrExpiresIn", {
                      time: formatCountdown(pairCodeRemaining),
                    })
                  : t("settings.sync.mobileWebQrExpiredOrUsed")}
              </span>
            </div>

            <div className="settings-row-desc u-mb-1">
              {t("settings.sync.mobileWebUrl")}
            </div>
            {urls.length > 1 && (
              <select
                className="modal-input u-mb-2"
                aria-label={t("settings.sync.mobileWebUrl")}
                value={selectedUrlIdx}
                onChange={(e) => setSelectedUrlIdx(Number(e.target.value))}
              >
                {urls.map((u, idx) => (
                  <option key={u} value={idx}>
                    {u}
                  </option>
                ))}
              </select>
            )}
            <div className="s-mono-value">{accessUrl}</div>
            <div className="settings-row-desc">
              {hasActivePairCode
                ? t("settings.sync.mobileWebScanHint")
                : t("settings.sync.mobileWebQrExpiredHint")}
            </div>

            {(token || stableUrl) && (
              <details className="s-details-divider">
                <summary className="s-details-summary">
                  {t("settings.sync.mobileWebManualPairing")}
                </summary>

                {token && (
                  <div className="u-mt-2">
                    <div className="settings-row-desc u-mb-1">
                      {t("settings.sync.mobileWebToken")}
                    </div>
                    <div className="u-row">
                      <input
                        className="s-text-input s-mono-inline"
                        readOnly
                        value={token}
                        aria-label={t("settings.sync.mobileWebToken")}
                        onFocus={(e) => e.currentTarget.select()}
                      />
                      <button
                        type="button"
                        className="s-btn"
                        onClick={() =>
                          copyText(
                            token,
                            t("settings.sync.mobileWebTokenCopied"),
                          )
                        }
                      >
                        {t("settings.sync.mobileWebCopy")}
                      </button>
                    </div>
                  </div>
                )}

                {stableUrl && (
                  <div className="u-mt-2">
                    <div className="settings-row-desc u-mb-1">
                      {t("settings.sync.mobileWebStableLink")}
                    </div>
                    <div className="u-row">
                      <div className="s-mono-inline">{stableUrl}</div>
                      <button
                        type="button"
                        className="s-btn"
                        onClick={() =>
                          copyText(
                            stableUrl,
                            t("settings.sync.mobileWebStableLinkCopied"),
                          )
                        }
                      >
                        {t("settings.sync.mobileWebCopy")}
                      </button>
                    </div>
                    <div className="settings-row-desc u-mt-1">
                      {t("settings.sync.mobileWebStableHint")}
                    </div>
                  </div>
                )}
              </details>
            )}
          </div>
        </div>
      )}

      <Row
        label={t("settings.sync.mobileWebDedup")}
        desc={t("settings.sync.mobileWebDedupDesc")}
      >
        <Toggle
          checked={dedupOnLan}
          onChange={toggleDedupOnLan}
          disabled={dedupOnLanLocked}
          aria-label={t("settings.sync.mobileWebDedup")}
        />
      </Row>
    </div>
  );
}

function CloudSyncGroup({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const insecureId = useId();
  const folderPathId = useId();
  const webdavUrlId = useId();
  const webdavUserId = useId();
  const webdavPassId = useId();
  const status = useQuery({
    queryKey: ["cloud-sync-status"],
    queryFn: api.cloudSyncStatus,
  });
  const detected = useQuery({
    queryKey: ["cloud-sync-detected-folders"],
    queryFn: api.cloudSyncDetectFolders,
  });

  const [mode, setMode] = useState<"folder" | "webdav">("folder");
  const [folderPath, setFolderPath] = useState("");
  const [webdavUrl, setWebdavUrl] = useState("");
  const [webdavUser, setWebdavUser] = useState("");
  const [webdavPass, setWebdavPass] = useState("");
  const [allowInsecureHttp, setAllowInsecureHttp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [editing, setEditing] = useState(false);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [testState, setTestState] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [inlineError, setInlineError] = useState<string | null>(null);

  const hydrateFromStatus = (s: api.CloudSyncStatus | undefined) => {
    if (!s) return;
    if (s.provider === "webdav") setMode("webdav");
    else if (s.provider === "folder") setMode("folder");
    setFolderPath(s.folderPath ?? "");
    setWebdavUrl(s.webdavUrl ?? "");
    setWebdavUser(s.webdavUsername ?? "");
    setWebdavPass("");
    setAllowInsecureHttp(s.allowInsecureHttp);
  };

  useEffect(() => {
    if (editing) return;
    const s = status.data;
    if (!s) return;
    if (s.provider === "webdav") setMode("webdav");
    else if (s.provider === "folder") setMode("folder");
    if (s.folderPath) setFolderPath(s.folderPath);
    if (s.webdavUrl) setWebdavUrl(s.webdavUrl);
    if (s.webdavUsername) setWebdavUser(s.webdavUsername);
    setAllowInsecureHttp(s.allowInsecureHttp);
  }, [status.data, editing]);

  const configured = status.data?.configured ?? false;
  const hasPassword = status.data?.hasPassword ?? false;
  const lastSyncAt = status.data?.lastSyncAt ?? null;
  const persistedError = status.data?.lastError ?? null;

  const buildConfig = (): api.CloudSyncConfigInput =>
    mode === "folder"
      ? {
          provider: "folder",
          folderPath: folderPath.trim(),
        }
      : {
          provider: "webdav",
          webdavUrl: webdavUrl.trim(),
          webdavUsername: webdavUser.trim(),
          webdavPassword: webdavPass || undefined,
          allowInsecureHttp,
        };

  const canSubmit =
    mode === "folder"
      ? folderPath.trim().length > 0
      : webdavUrl.trim().length > 0 &&
        webdavUser.trim().length > 0 &&
        (webdavPass.length > 0 || hasPassword);

  const pickFolder = async () => {
    try {
      const picked = await api.cloudSyncPickFolder();
      if (picked) {
        setFolderPath(picked);
        setTestState(null);
        setInlineError(null);
      }
    } catch (e) {
      setInlineError(errorText(e));
    }
  };

  const testConnection = async () => {
    if (!canSubmit) return;
    setTesting(true);
    setTestState(null);
    setInlineError(null);
    try {
      await api.cloudSyncTest(buildConfig());
      setTestState({ ok: true, message: t("settings.sync.cloudTestOk") });
    } catch (e) {
      const msg = errorText(e);
      setTestState({ ok: false, message: msg });
      setInlineError(msg);
    } finally {
      setTesting(false);
    }
  };

  const save = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setInlineError(null);
    const config = buildConfig();
    try {
      await api.cloudSyncTest(config);
      await api.cloudSyncSave(config);
      setWebdavPass("");
      setEditing(false);
      setTestState({ ok: true, message: t("settings.sync.cloudTestOk") });
      await qc.invalidateQueries({ queryKey: ["cloud-sync-status"] });
      onToast(t("settings.sync.cloudSaved"));
    } catch (e) {
      const msg = errorText(e);
      setInlineError(msg);
      setBusy(false);
      return;
    }

    setBusy(false);
    setSyncing(true);
    try {
      const report = await api.cloudSyncNow();
      await qc.invalidateQueries({ queryKey: ["cloud-sync-status"] });
      if (report.changesApplied > 0) {
        actions.refreshAfterBulk();
      }
      onToast(
        report.skippedUnchanged
          ? t("settings.sync.cloudSyncUpToDate")
          : t("settings.sync.cloudSyncDone", {
              changes: report.changesApplied,
            }),
      );
    } catch (e) {
      const msg = errorText(e);
      setInlineError(msg);
      await qc.invalidateQueries({ queryKey: ["cloud-sync-status"] });
    } finally {
      setSyncing(false);
    }
  };

  const enterEditMode = () => {
    hydrateFromStatus(status.data);
    setTestState(null);
    setInlineError(null);
    setEditing(true);
  };

  const cancelEditMode = () => {
    hydrateFromStatus(status.data);
    setTestState(null);
    setInlineError(null);
    setEditing(false);
  };

  const disconnect = async () => {
    setBusy(true);
    setInlineError(null);
    setTestState(null);
    try {
      await api.cloudSyncDisconnect();
      setWebdavPass("");
      setEditing(false);
      await qc.invalidateQueries({ queryKey: ["cloud-sync-status"] });
      onToast(t("settings.sync.cloudDisconnected"));
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const syncNow = async () => {
    setSyncing(true);
    setInlineError(null);
    try {
      const report = await api.cloudSyncNow();
      await qc.invalidateQueries({ queryKey: ["cloud-sync-status"] });
      if (report.changesApplied > 0) {
        actions.refreshAfterBulk();
      }
      onToast(
        report.skippedUnchanged
          ? t("settings.sync.cloudSyncUpToDate")
          : t("settings.sync.cloudSyncDone", {
              changes: report.changesApplied,
            }),
      );
    } catch (e) {
      const msg = errorText(e);
      setInlineError(msg);
      await qc.invalidateQueries({ queryKey: ["cloud-sync-status"] });
    } finally {
      setSyncing(false);
    }
  };

  const localizedPersistedError = persistedError
    ? persistedErrorText(persistedError)
    : null;
  const activeError = inlineError || localizedPersistedError;
  const formattedLastSync = lastSyncAt
    ? new Date(lastSyncAt).toLocaleString()
    : null;

  return (
    <div className="settings-group" data-testid="cloud-sync-group">
      <h3 className="settings-group-title">{t("settings.sync.cloudTitle")}</h3>
      {status.isError && !status.data ? (
        <div role="alert" className="settings-group-desc">
          <p
            style={{
              margin: "0 0 8px",
              color: "var(--danger)",
              lineHeight: 1.45,
            }}
          >
            {t("common.loadFailed")} {errorText(status.error)}
          </p>
          <button
            type="button"
            className="s-btn"
            disabled={status.isFetching}
            onClick={() => void status.refetch()}
          >
            {status.isFetching ? t("common.loading") : t("common.retry")}
          </button>
        </div>
      ) : configured && !editing ? (
        <>
          <div className="s-service">
            <div
              className="logo"
              style={{
                background: "var(--accent)",
              }}
            >
              {status.data?.provider === "webdav" ? "DAV" : "☁"}
            </div>
            <div className="info">
              <div className="title">
                {status.data?.provider === "webdav"
                  ? t("settings.sync.cloudModeWebdav")
                  : t("settings.sync.cloudModeFolder")}
              </div>
              <div className="desc">
                {status.data?.provider === "webdav"
                  ? status.data?.webdavUrl
                  : status.data?.folderPath}
              </div>
            </div>
            {activeError ? (
              <span
                className="status"
                style={{
                  background: "var(--danger-soft)",
                  color: "var(--danger)",
                }}
              >
                {t("settings.sync.statusUnavailable")}
              </span>
            ) : (
              <span className="status on">
                {t("settings.sync.statusConnected")}
              </span>
            )}
          </div>
          <p
            style={{
              fontSize: 12,
              color: "var(--muted)",
              marginTop: 8,
              marginBottom: 0,
            }}
          >
            {formattedLastSync
              ? t("settings.sync.cloudLastSync", { time: formattedLastSync })
              : t("settings.sync.cloudNeverSynced")}
          </p>
          {activeError && (
            <p
              role="alert"
              className="s-note-p s-note-p--tight s-note-p--danger"
            >
              {activeError}
            </p>
          )}
          <div className="u-row u-mt-3">
            <button
              type="button"
              className="s-btn primary"
              onClick={syncNow}
              disabled={busy || syncing}
            >
              <Icon name="refresh" size={12} />{" "}
              {syncing
                ? t("settings.sync.syncing")
                : t("settings.sync.syncNow")}
            </button>
            <button
              type="button"
              className="s-btn"
              onClick={enterEditMode}
              disabled={busy || syncing}
            >
              {t("settings.sync.cloudEdit")}
            </button>
            <button
              type="button"
              className="s-btn"
              onClick={() => setConfirmingDisconnect(true)}
              disabled={busy || syncing}
            >
              {t("settings.sync.disconnect")}
            </button>
          </div>
          {confirmingDisconnect && (
            <ConfirmDialog
              title={t("settings.sync.cloudDisconnectConfirmTitle")}
              message={t("settings.sync.cloudDisconnectConfirmMessage")}
              confirmLabel={t("settings.sync.disconnect")}
              onConfirm={disconnect}
              onClose={() => setConfirmingDisconnect(false)}
            />
          )}
          <p className="s-note-p">{t("settings.sync.cloudHint")}</p>
        </>
      ) : (
        <>
          <p className="settings-group-desc u-mb-3">
            {t("settings.sync.cloudDesc")}
          </p>
          <div className="u-row u-mb-3">
            <button
              type="button"
              className={`s-btn${mode === "folder" ? " primary" : ""}`}
              onClick={() => {
                setMode("folder");
                setTestState(null);
                setInlineError(null);
              }}
            >
              {t("settings.sync.cloudModeFolder")}
            </button>
            <button
              type="button"
              className={`s-btn${mode === "webdav" ? " primary" : ""}`}
              onClick={() => {
                setMode("webdav");
                setTestState(null);
                setInlineError(null);
              }}
            >
              {t("settings.sync.cloudModeWebdav")}
            </button>
          </div>

          {mode === "folder" ? (
            <div className="u-col">
              {(detected.data?.length ?? 0) > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  <span
                    style={{
                      fontSize: 12,
                      color: "var(--muted)",
                      width: "100%",
                    }}
                  >
                    {t("settings.sync.cloudDetectedLabel")}
                  </span>
                  {detected.data?.map((d) => (
                    <button
                      key={d.path}
                      type="button"
                      className={`s-btn${folderPath === d.path ? " primary" : ""}`}
                      onClick={() => {
                        setFolderPath(d.path);
                        setTestState(null);
                        setInlineError(null);
                      }}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
              )}
              <label htmlFor={folderPathId} className="u-text-muted-sm">
                {t("settings.sync.cloudModeFolder")}
              </label>
              <div className="u-row">
                <input
                  id={folderPathId}
                  className="modal-input"
                  style={{ margin: 0, flex: 1 }}
                  placeholder={t("settings.sync.cloudFolderPlaceholder")}
                  {...NO_AUTOCORRECT}
                  value={folderPath}
                  onChange={(e) => {
                    setFolderPath(e.target.value);
                    setTestState(null);
                    setInlineError(null);
                  }}
                />
                <button
                  type="button"
                  className="s-btn"
                  onClick={pickFolder}
                  disabled={busy || testing}
                >
                  {t("settings.sync.cloudChooseFolder")}
                </button>
              </div>
            </div>
          ) : (
            <div className="u-col">
              <label htmlFor={webdavUrlId} className="u-text-muted-sm">
                {t("settings.sync.mobileWebUrl")}
              </label>
              <input
                id={webdavUrlId}
                className="modal-input u-m-0"
                placeholder={t("settings.sync.cloudWebdavUrlPlaceholder")}
                {...NO_AUTOCORRECT}
                value={webdavUrl}
                onChange={(e) => {
                  setWebdavUrl(e.target.value);
                  setTestState(null);
                  setInlineError(null);
                }}
              />
              <label htmlFor={webdavUserId} className="u-text-muted-sm">
                {t("settings.sync.userPlaceholder")}
              </label>
              <input
                id={webdavUserId}
                className="modal-input u-m-0"
                placeholder={t("settings.sync.cloudWebdavUserPlaceholder")}
                {...NO_AUTOCORRECT}
                value={webdavUser}
                onChange={(e) => {
                  setWebdavUser(e.target.value);
                  setTestState(null);
                  setInlineError(null);
                }}
              />
              <label htmlFor={webdavPassId} className="u-text-muted-sm">
                {t("settings.sync.passPlaceholder")}
              </label>
              <input
                id={webdavPassId}
                className="modal-input u-m-0"
                type="password"
                placeholder={
                  hasPassword
                    ? t("settings.sync.cloudWebdavPassSavedPlaceholder")
                    : t("settings.sync.cloudWebdavPassPlaceholder")
                }
                {...NO_AUTOCORRECT}
                value={webdavPass}
                onChange={(e) => {
                  setWebdavPass(e.target.value);
                  setTestState(null);
                  setInlineError(null);
                }}
              />
              <label htmlFor={insecureId} className="s-check-label">
                <input
                  id={insecureId}
                  type="checkbox"
                  checked={allowInsecureHttp}
                  onChange={(e) => {
                    setAllowInsecureHttp(e.target.checked);
                    setTestState(null);
                    setInlineError(null);
                  }}
                />
                {t("settings.sync.cloudAllowInsecureHttp")}
              </label>
            </div>
          )}

          {testState && (
            <p
              role={testState.ok ? "status" : "alert"}
              className={
                testState.ok
                  ? "s-note-p s-note-p--tight u-text-accent-sm"
                  : "s-note-p s-note-p--tight s-note-p--danger"
              }
            >
              {testState.message}
            </p>
          )}
          {!testState && activeError && (
            <p
              role="alert"
              className="s-note-p s-note-p--tight s-note-p--danger"
            >
              {activeError}
            </p>
          )}

          <div className="u-row u-mt-3">
            <button
              type="button"
              className="s-btn"
              onClick={testConnection}
              disabled={busy || testing || !canSubmit}
            >
              {testing
                ? t("settings.sync.cloudTesting")
                : t("settings.sync.cloudTest")}
            </button>
            <button
              type="button"
              className="s-btn primary"
              onClick={save}
              disabled={busy || testing || !canSubmit}
            >
              {busy
                ? t("settings.sync.cloudSaving")
                : editing
                  ? t("common.save")
                  : t("settings.sync.cloudSave")}
            </button>
            {configured && editing && (
              <button
                type="button"
                className="s-btn"
                onClick={cancelEditMode}
                disabled={busy || testing}
              >
                {t("common.cancel")}
              </button>
            )}
          </div>
          <p className="s-note-p">{t("settings.sync.cloudHint")}</p>
        </>
      )}
    </div>
  );
}

function SyncSection({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const actions = useArticleActions();
  const status = useQuery({
    queryKey: ["freshrss-status"],
    queryFn: api.freshrssStatus,
  });
  const [provider, setProvider] = useState<api.GReaderProvider>("freshrss");
  const [url, setUrl] = useState("");
  const [user, setUser] = useState("");
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const connected = status.data?.connected ?? false;
  const connectedProvider: api.GReaderProvider =
    status.data?.provider ?? "freshrss";
  const providerLabel = (p: api.GReaderProvider) =>
    p === "miniflux" ? "Miniflux" : "FreshRSS";

  const connect = async () => {
    if (!url.trim() || !user.trim()) return;
    setBusy(true);
    try {
      await api.freshrssConnect(url.trim(), user.trim(), pass, provider);
      await qc.invalidateQueries({ queryKey: ["freshrss-status"] });
      onToast(t("settings.sync.connected"));
      setPass("");
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      await api.freshrssDisconnect();
      await qc.invalidateQueries({ queryKey: ["freshrss-status"] });
      onToast(t("settings.sync.disconnected"));
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const syncNow = async () => {
    setBusy(true);
    try {
      const n = await api.freshrssSync();
      // Sync reconciles read/starred state and may add feeds — refresh the
      // article-bearing caches, not unrelated ones (AI summaries, settings).
      actions.refreshAfterBulk();
      onToast(t("settings.sync.syncDone", { count: n }));
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <CloudSyncGroup onToast={onToast} />
      <MobileWebGroup onToast={onToast} />

      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.sync.greader")}</h3>
        {connected ? (
          <>
            <div className="s-service">
              <div
                className="logo"
                style={{
                  background:
                    connectedProvider === "miniflux" ? "#1F7AEC" : "#0062BE",
                }}
              >
                {connectedProvider === "miniflux" ? (
                  "M"
                ) : (
                  <Icon name="freshrss" size={22} />
                )}
              </div>
              <div className="info">
                <div className="title">{providerLabel(connectedProvider)}</div>
                <div className="desc">{status.data?.url}</div>
              </div>
              <span className="status on">
                {t("settings.sync.statusConnected")}
              </span>
            </div>
            <div className="u-row u-mt-3">
              <button
                type="button"
                className="s-btn primary"
                onClick={syncNow}
                disabled={busy}
              >
                <Icon name="refresh" size={12} />{" "}
                {busy ? t("settings.sync.syncing") : t("settings.sync.syncNow")}
              </button>
              <button
                type="button"
                className="s-btn"
                onClick={disconnect}
                disabled={busy}
              >
                {t("settings.sync.disconnect")}
              </button>
            </div>
            <p className="s-note-p">{t("settings.sync.syncHint")}</p>
          </>
        ) : (
          <>
            <p className="settings-group-desc u-mb-3">
              {t("settings.sync.connectHint")}
            </p>
            <div className="u-col">
              <select
                className="modal-input u-m-0"
                value={provider}
                onChange={(e) =>
                  setProvider(e.target.value as api.GReaderProvider)
                }
                aria-label={t("settings.sync.provider")}
              >
                <option value="freshrss">
                  {t("settings.sync.providerFreshrss")}
                </option>
                <option value="miniflux">
                  {t("settings.sync.providerMiniflux")}
                </option>
              </select>
              <input
                className="modal-input u-m-0"
                aria-label={t("settings.sync.serverPlaceholder")}
                placeholder={t("settings.sync.serverPlaceholder")}
                {...NO_AUTOCORRECT}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
              <input
                className="modal-input u-m-0"
                aria-label={`${t("settings.nav.sync")} · ${t("settings.sync.userPlaceholder")}`}
                placeholder={t("settings.sync.userPlaceholder")}
                {...NO_AUTOCORRECT}
                value={user}
                onChange={(e) => setUser(e.target.value)}
              />
              <input
                className="modal-input u-m-0"
                type="password"
                aria-label={
                  provider === "miniflux"
                    ? `${t("settings.nav.sync")} · ${t("settings.sync.appPassPlaceholder")}`
                    : `${t("settings.nav.sync")} · ${t("settings.sync.passPlaceholder")}`
                }
                placeholder={
                  provider === "miniflux"
                    ? t("settings.sync.appPassPlaceholder")
                    : t("settings.sync.passPlaceholder")
                }
                {...NO_AUTOCORRECT}
                value={pass}
                onChange={(e) => setPass(e.target.value)}
              />
              {provider === "miniflux" && (
                <p
                  style={{
                    fontSize: 12,
                    color: "var(--muted)",
                    margin: "2px 0 0",
                    lineHeight: 1.5,
                  }}
                >
                  {t("settings.sync.minifluxPassHint")}
                </p>
              )}
              <div>
                <button
                  type="button"
                  className="s-btn primary"
                  onClick={connect}
                  disabled={busy || !url.trim() || !user.trim()}
                >
                  {busy
                    ? t("settings.sync.connecting")
                    : t("settings.sync.connect")}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </>
  );
}

/* ── integrations ────────────────────────────────────────── */
// Save-it-somewhere services (Cubox, Readwise, …) plus user-defined webhook /
// URL-scheme integrations. Configuration persists as one JSON blob under the
// `integrations` setting; the Rust side executes each run.

/** Which credential fields each built-in kind needs, in display order. Only
 *  string fields — `enabled` is the card's toggle, never a form field. */
type BuiltinField = Exclude<
  keyof BuiltinConfig,
  "enabled" | "icon" | "fieldMapping"
>;
const BUILTIN_FIELDS: Record<
  BuiltinKey,
  { key: BuiltinField; password?: boolean; placeholder?: string }[]
> = {
  cubox: [{ key: "apiUrl" }],
  readwise: [{ key: "token", password: true }],
  instapaper: [{ key: "username" }, { key: "password", password: true }],
  outline: [
    { key: "endpoint" },
    { key: "token", password: true },
    { key: "collection" },
  ],
  readeck: [{ key: "endpoint" }, { key: "token", password: true }],
  zotero: [{ key: "userId" }, { key: "token", password: true }],
  obsidian: [{ key: "vaultPath" }],
  notion: [{ key: "token", password: true }, { key: "databaseId" }],
  siyuan: [
    { key: "endpoint", placeholder: "http://127.0.0.1:6806" },
    { key: "token", password: true },
    { key: "notebookId" },
    { key: "folderPath", placeholder: "/Papr" },
  ],
  eagle: [{ key: "endpoint", placeholder: "http://localhost:41595" }],
  ankiconnect: [
    { key: "endpoint", placeholder: "http://127.0.0.1:8765" },
    { key: "deckName", placeholder: "Papr" },
    { key: "noteType", placeholder: "Basic" },
  ],
};

/** The icons offered in the picker grid. */
const PICKER_ICONS: IconName[] = [
  "cubox",
  "readwise",
  "instapaper",
  "outline",
  "readeck",
  "zotero",
  "obsidian",
  "notion",
  "siyuan",
  "eagle",
  "ankiconnect",
  "box",
  "book",
  "book-open",
  "doc",
  "link",
  "send",
  "star",
  "bookmark",
  "tag",
  "inbox",
  "globe",
  "flask",
  "gem",
  "terminal",
  "layers",
  "sparkle",
  "chat",
  "copy",
  "list",
  "grid",
  "text",
  "rss",
  "share",
  "more",
];

/** Icon button + inline panel: pick from the library, upload an image, or
 *  reset to the integration's default. */
function IconPicker({
  icon,
  fallback,
  onChange,
}: {
  icon: string | undefined;
  fallback: IconName;
  onChange: (icon: string | undefined) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  // Bumped on every pick/reset so a slow FileReader that finishes after the
  // user chose something else cannot overwrite the newer choice.
  const pickSeq = useRef(0);

  const pickFile = (file: File | undefined) => {
    if (!file) return;
    // Check the raw size before reading — base64 inflates it by ~4/3, so a
    // file within the stated limit would otherwise fail the encoded-length
    // check after being read.
    if (file.size > MAX_ICON_BYTES) {
      toast.error(t("settings.integrations.iconTooLarge"));
      return;
    }
    const seq = ++pickSeq.current;
    const reader = new FileReader();
    reader.onload = () => {
      if (seq !== pickSeq.current) return;
      const src = typeof reader.result === "string" ? reader.result : "";
      // `accept` is only a hint — a non-image or an empty result must fail
      // loudly here, or `cleanIcon` silently drops it on the next load.
      if (!/^data:image\//i.test(src)) {
        toast.error(t("settings.integrations.iconUploadFailed"));
      } else if (src.length > MAX_ICON_LENGTH) {
        toast.error(t("settings.integrations.iconTooLarge"));
      } else {
        onChange(src);
        setOpen(false);
      }
    };
    reader.onerror = () => {
      if (seq === pickSeq.current)
        toast.error(t("settings.integrations.iconUploadFailed"));
    };
    reader.readAsDataURL(file);
  };

  return (
    <div className="integ-field integ-icon-field">
      <span>{t("settings.integrations.icon")}</span>
      <div className="integ-icon-row">
        <button
          type="button"
          className="integ-icon-trigger"
          aria-expanded={open}
          aria-label={t("settings.integrations.iconChoose")}
          title={t("settings.integrations.iconChoose")}
          onClick={() => setOpen((o) => !o)}
        >
          <IntegrationIcon icon={icon} fallback={fallback} size={18} />
        </button>
      </div>
      {open && (
        <div className="integ-icon-panel">
          {/* biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption */}
          <div
            className="integ-icon-grid"
            role="group"
            aria-label={t("settings.integrations.iconChoose")}
          >
            {PICKER_ICONS.map((name) => (
              <button
                key={name}
                type="button"
                className={icon === name ? "on" : ""}
                aria-pressed={icon === name}
                title={name}
                onClick={() => {
                  pickSeq.current++;
                  onChange(name);
                  setOpen(false);
                }}
              >
                <Icon name={name} size={16} />
              </button>
            ))}
          </div>
          <div className="integ-icon-actions">
            <button
              type="button"
              className="s-btn"
              onClick={() => fileRef.current?.click()}
            >
              <Icon name="open" size={12} />{" "}
              {t("settings.integrations.iconUpload")}
            </button>
            <button
              type="button"
              className="s-btn"
              onClick={() => {
                pickSeq.current++;
                onChange(undefined);
                setOpen(false);
              }}
            >
              {t("settings.integrations.iconReset")}
            </button>
          </div>
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/svg+xml"
            aria-label={t("settings.integrations.iconUpload")}
            hidden
            onChange={(e) => {
              pickFile(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
        </div>
      )}
    </div>
  );
}

function IntegrationsSection() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const settingsQ = useQuery({
    queryKey: ["integrations"],
    queryFn: () => api.getSetting("integrations"),
  });
  const settings = useMemo(
    () => parseIntegrations(settingsQ.data ?? null),
    [settingsQ.data],
  );
  // `null` = list view, "new" = the add form, a CustomIntegration = editing it.
  const [editing, setEditing] = useState<CustomIntegration | "new" | null>(
    null,
  );
  const [deleting, setDeleting] = useState<CustomIntegration | null>(null);

  /** Persist a new blob. The query cache is patched optimistically first, so
   *  edits that land before the refetch compose instead of clobbering. */
  const update = (next: IntegrationSettings) => {
    const blob = JSON.stringify(next);
    qc.setQueryData(["integrations"], blob);
    qc.setQueryData(["setting", "integrations"], blob);
    api
      .setSetting("integrations", blob)
      .then(() => {
        qc.invalidateQueries({ queryKey: ["integrations"] });
        qc.invalidateQueries({ queryKey: ["setting", "integrations"] });
      })
      .catch((e) => {
        reportError(e);
        qc.invalidateQueries({ queryKey: ["integrations"] });
        qc.invalidateQueries({ queryKey: ["setting", "integrations"] });
      });
  };
  /** Apply a change against the *latest* cached blob, not the render that
   *  scheduled it: an async callback (icon FileReader) can fire after the user
   *  toggled another integration or setting, and a captured `settings` would
   *  write that newer change back to its old value. */
  const patch = (f: (cur: IntegrationSettings) => IntegrationSettings) => {
    const raw = qc.getQueryData<string | null>(["integrations"]);
    // `undefined` means the settings query has not landed yet (or failed):
    // `parseIntegrations(null)` would hand back the defaults, and writing those
    // would wipe every stored integration and credential.
    if (raw === undefined) return;
    update(f(parseIntegrations(raw)));
  };
  const setBuiltin = (key: BuiltinKey, cfg: BuiltinConfig) =>
    patch((cur) => ({
      ...cur,
      builtins: { ...cur.builtins, [key]: cfg },
    }));
  /** Icon uploads land asynchronously; patch only the `icon` field on the
   *  latest config so a toggle made while the file was reading survives. */
  const setBuiltinIcon = (key: BuiltinKey, icon: string | undefined) =>
    patch((cur) => {
      const cfg = cur.builtins[key];
      const next: BuiltinConfig = { ...cfg };
      if (icon) next.icon = icon;
      else delete next.icon;
      return { ...cur, builtins: { ...cur.builtins, [key]: next } };
    });

  const saveCustom = (c: CustomIntegration) => {
    const exists = settings.customs.some((x) => x.id === c.id);
    update({
      ...settings,
      customs: exists
        ? settings.customs.map((x) => (x.id === c.id ? c : x))
        : [...settings.customs, c],
    });
    setEditing(null);
  };

  return (
    <>
      <McpClientsGroup />

      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.integrations.general")}
        </h3>
        <p className="settings-group-desc">
          {t("settings.integrations.intro")}
        </p>
        <Row
          label={t("settings.integrations.useAiSummary")}
          desc={t("settings.integrations.useAiSummaryDesc")}
        >
          <Toggle
            checked={settings.useAiSummary}
            onChange={(v) => update({ ...settings, useAiSummary: v })}
          />
        </Row>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.integrations.builtins")}
        </h3>
        {BUILTIN_KEYS.map((key) => (
          <BuiltinCard
            key={key}
            idKey={key}
            cfg={settings.builtins[key]}
            onChange={(cfg) => setBuiltin(key, cfg)}
            onIconChange={(icon) => setBuiltinIcon(key, icon)}
          />
        ))}
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.integrations.customTitle")}
        </h3>
        {editing === "new" && (
          <CustomEditor
            custom={null}
            onCancel={() => setEditing(null)}
            onSave={saveCustom}
          />
        )}
        {settings.customs.length === 0 && editing !== "new" && (
          <div className="u-empty-note">
            {t("settings.integrations.customEmpty")}
          </div>
        )}
        {settings.customs.map((c) =>
          editing !== "new" &&
          typeof editing === "object" &&
          editing?.id === c.id ? (
            <CustomEditor
              key={c.id}
              custom={c}
              onCancel={() => setEditing(null)}
              onSave={saveCustom}
            />
          ) : (
            <div className="rule-row" key={c.id}>
              <div className="integ-custom-logo">
                <IntegrationIcon icon={c.icon} fallback="send" size={16} />
              </div>
              <Toggle
                checked={c.enabled}
                onChange={(v) =>
                  update({
                    ...settings,
                    customs: settings.customs.map((x) =>
                      x.id === c.id ? { ...x, enabled: v } : x,
                    ),
                  })
                }
                aria-label={c.name}
              />
              <div
                className="rule-text"
                style={{ opacity: c.enabled ? 1 : 0.5 }}
              >
                <div className="rule-name">
                  {c.name || t("settings.integrations.untitled")}
                </div>
                <div className="rule-summary">
                  {c.kind === "webhook"
                    ? `${c.method ?? "POST"} · ${c.url ?? "—"}`
                    : c.scheme || "—"}
                </div>
              </div>
              <div className="actions">
                {/* Use common.edit (not common.rename) because this opens the full connector editor. */}
                <button
                  type="button"
                  className="icon-btn"
                  title={t("common.edit")}
                  aria-label={t("common.edit")}
                  onClick={() => setEditing(c)}
                >
                  <Icon name="settings" size={13} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title={t("common.delete")}
                  onClick={() => setDeleting(c)}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          ),
        )}
        {editing !== "new" && (
          <button
            type="button"
            className="s-btn primary u-mt-3"
            onClick={() => setEditing("new")}
          >
            <Icon name="plus" size={12} />{" "}
            {t("settings.integrations.addCustom")}
          </button>
        )}
      </div>

      {deleting && (
        <ConfirmDialog
          title={t("settings.integrations.deleteTitle")}
          message={t("settings.integrations.deleteMessage", {
            name: deleting.name || t("settings.integrations.untitled"),
          })}
          confirmLabel={t("common.delete")}
          onConfirm={() => {
            update({
              ...settings,
              customs: settings.customs.filter((x) => x.id !== deleting.id),
            });
            // A deleted editor must not resurrect its subject on save.
            setEditing((e) =>
              typeof e === "object" && e?.id === deleting.id ? null : e,
            );
            setDeleting(null);
          }}
          onClose={() => setDeleting(null)}
        />
      )}
    </>
  );
}

/** One built-in service card with its expandable credentials form. */
function BuiltinCard({
  idKey,
  cfg,
  onChange,
  onIconChange,
}: {
  idKey: BuiltinKey;
  cfg: BuiltinConfig;
  onChange: (cfg: BuiltinConfig) => void;
  onIconChange: (icon: string | undefined) => void;
}) {
  const { t, i18n } = useTranslation();
  const meta = BUILTIN_META[idKey];
  const ready = builtinReady(idKey, cfg);
  const [open, setOpen] = useState(false);
  const [checkResult, setCheckResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const hasImage = resolveIntegrationIcon(cfg.icon, meta.icon).kind === "image";

  const pickObsidianVault = async () => {
    try {
      const picked = await api.cloudSyncPickFolder();
      if (picked) {
        onChange({ ...cfg, vaultPath: picked });
        setCheckResult(null);
      }
    } catch (e) {
      reportError(e);
    }
  };

  const checkBuiltinConfig = () => {
    const issues: string[] = [];
    if (!builtinReady(idKey, cfg)) {
      issues.push(
        pickLocaleCopy(i18n.language, {
          en: "Required fields are incomplete.",
          zh: "必填项尚未填写完整。",
          ja: "必須項目が未入力です。",
        }),
      );
    }
    if (cfg.apiUrl?.trim() && !isValidHttpUrl(cfg.apiUrl)) {
      issues.push(
        pickLocaleCopy(i18n.language, {
          en: "API URL must start with http:// or https://.",
          zh: "API URL 需以 http:// 或 https:// 开头。",
          ja: "API URL は http:// または https:// で始まる必要があります。",
        }),
      );
    }
    if (cfg.endpoint?.trim() && !isValidHttpUrl(cfg.endpoint)) {
      issues.push(
        pickLocaleCopy(i18n.language, {
          en: "Server URL must start with http:// or https://.",
          zh: "服务地址需以 http:// 或 https:// 开头。",
          ja: "サーバー URL は http:// または https:// で始まる必要があります。",
        }),
      );
    }
    if (issues.length > 0) {
      setCheckResult({ ok: false, message: issues.join(" ") });
    } else {
      setCheckResult({
        ok: true,
        message: pickLocaleCopy(i18n.language, {
          en: "Configuration format looks ready.",
          zh: "配置项校验通过，已就绪。",
          ja: "設定形式は有効で準備完了です。",
        }),
      });
    }
  };
  return (
    <div className="integ-card">
      <div className="s-service">
        <div
          className="logo"
          style={{ background: hasImage ? "var(--hover)" : meta.color }}
        >
          <IntegrationIcon icon={cfg.icon} fallback={meta.icon} size={20} />
        </div>
        <div className="info">
          <div className="title">{t(meta.nameKey)}</div>
          <div className="desc">{t(meta.descKey)}</div>
        </div>
        <span className={`status ${ready ? "on" : ""}`}>
          {t(
            ready
              ? "settings.integrations.configured"
              : "settings.integrations.notConfigured",
          )}
        </span>
        <div className="s-service-actions">
          <button
            type="button"
            className="icon-btn"
            title={t("settings.integrations.configure")}
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          >
            <Icon name="settings" size={13} />
          </button>
          <Toggle
            checked={cfg.enabled}
            onChange={(v) => onChange({ ...cfg, enabled: v })}
            aria-label={t(meta.nameKey)}
          />
        </div>
      </div>
      {open && (
        <div className="integ-fields">
          {idKey === "notion" ? (
            <NotionConfigFields cfg={cfg} onChange={onChange} />
          ) : idKey === "siyuan" ? (
            <SiYuanConfigFields cfg={cfg} onChange={onChange} />
          ) : idKey === "ankiconnect" ? (
            <AnkiConnectConfigFields cfg={cfg} onChange={onChange} />
          ) : (
            <>
              {BUILTIN_FIELDS[idKey].map((f) =>
                idKey === "obsidian" && f.key === "vaultPath" ? (
                  <div className="integ-field" key={f.key}>
                    <span>{t(`settings.integrations.field.${f.key}`)}</span>
                    <div className="integ-picker-row">
                      <IntegInlineInput
                        ariaLabel={t(`settings.integrations.field.${f.key}`)}
                        placeholder={f.placeholder}
                        value={cfg[f.key]}
                        onCommit={(v) => {
                          setCheckResult(null);
                          onChange({ ...cfg, [f.key]: v || undefined });
                        }}
                      />
                      <button
                        type="button"
                        className="s-btn"
                        onClick={() => void pickObsidianVault()}
                      >
                        {t("settings.sync.cloudChooseFolder")}
                      </button>
                    </div>
                  </div>
                ) : (
                  <IntegTextField
                    key={f.key}
                    label={t(`settings.integrations.field.${f.key}`)}
                    password={f.password}
                    placeholder={f.placeholder}
                    value={cfg[f.key]}
                    onCommit={(v) => {
                      setCheckResult(null);
                      onChange({ ...cfg, [f.key]: v || undefined });
                    }}
                  />
                ),
              )}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "10px",
                  flexWrap: "wrap",
                  marginTop: "6px",
                }}
              >
                <button
                  type="button"
                  className="s-btn"
                  onClick={checkBuiltinConfig}
                >
                  {pickLocaleCopy(i18n.language, {
                    en: "Validate config",
                    zh: "校验配置",
                    ja: "設定を確認",
                  })}
                </button>
                {checkResult && (
                  <span
                    role={checkResult.ok ? "status" : "alert"}
                    style={{
                      fontSize: "12px",
                      color: checkResult.ok
                        ? "var(--success)"
                        : "var(--danger)",
                    }}
                  >
                    {checkResult.message}
                  </span>
                )}
              </div>
            </>
          )}
          {idKey !== "ankiconnect" && (
            <IconPicker
              icon={cfg.icon}
              fallback={meta.icon}
              onChange={onIconChange}
            />
          )}
          <p className="integ-hint">
            {t(`settings.integrations.${idKey}Hint`)}
          </p>
        </div>
      )}
    </div>
  );
}

function notionMappingLabelKey(field: NotionMappingField): string {
  switch (field) {
    case "title":
      return "settings.integrations.notionMapTitle";
    case "url":
      return "settings.integrations.notionMapUrl";
    case "author":
      return "settings.integrations.notionMapAuthor";
    case "publishedAt":
      return "settings.integrations.notionMapPublishedAt";
    case "summary":
      return "settings.integrations.notionMapSummary";
    case "feedTitle":
      return "settings.integrations.notionMapFeedTitle";
    case "tags":
      return "settings.integrations.notionMapTags";
  }
}

/** Suggest initial Notion field mappings from a database's property schema. */
function autoMatchNotionMapping(
  properties: api.NotionDatabaseProperty[],
  existing: NotionFieldMapping | undefined,
): NotionFieldMapping {
  const next: NotionFieldMapping = { ...(existing ?? {}) };
  const findByType = (types: string[], nameHints: string[]) => {
    const byHint = properties.find(
      (p) =>
        types.includes(p.propType) &&
        nameHints.some((h) => p.name.toLowerCase().includes(h)),
    );
    return byHint?.name;
  };
  if (!next.title) {
    next.title = properties.find((p) => p.propType === "title")?.name;
  }
  if (!next.url) {
    next.url =
      findByType(["url"], ["url", "link", "source"]) ??
      properties.find((p) => p.propType === "url")?.name;
  }
  if (!next.author) {
    next.author = findByType(["rich_text", "select"], ["author", "by", "作者"]);
  }
  if (!next.publishedAt) {
    next.publishedAt =
      findByType(["date"], ["publish", "date", "time", "发布", "日期"]) ??
      properties.find((p) => p.propType === "date")?.name;
  }
  if (!next.summary) {
    next.summary = findByType(
      ["rich_text"],
      ["summary", "excerpt", "desc", "摘要"],
    );
  }
  if (!next.feedTitle) {
    next.feedTitle = findByType(
      ["rich_text", "select"],
      ["feed", "source", "site", "来源"],
    );
  }
  if (!next.tags) {
    next.tags =
      findByType(["multi_select"], ["tag", "label", "topic", "标签"]) ??
      properties.find((p) => p.propType === "multi_select")?.name;
  }
  return next;
}

const WRITABLE_NOTION_PROP_TYPES = new Set([
  "rich_text",
  "url",
  "date",
  "select",
  "multi_select",
]);

function notionPropTypeLabelKey(propType: string): string | null {
  switch (propType) {
    case "title":
      return "settings.integrations.notionPropType.title";
    case "rich_text":
      return "settings.integrations.notionPropType.rich_text";
    case "url":
      return "settings.integrations.notionPropType.url";
    case "date":
      return "settings.integrations.notionPropType.date";
    case "select":
      return "settings.integrations.notionPropType.select";
    case "multi_select":
      return "settings.integrations.notionPropType.multi_select";
    default:
      return null;
  }
}

/** Notion credentials, database picker, and 7-field property mapping. */
function NotionConfigFields({
  cfg,
  onChange,
}: {
  cfg: BuiltinConfig;
  onChange: (cfg: BuiltinConfig) => void;
}) {
  const { t } = useTranslation();
  const [databases, setDatabases] = useState<api.NotionDatabaseInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draftToken, setDraftToken] = useState(cfg.token ?? "");
  const autoLoadedRef = useRef(false);

  useEffect(() => {
    setDraftToken(cfg.token ?? "");
  }, [cfg.token]);

  const normalizedDbId = useMemo(
    () => (cfg.databaseId ? normalizeNotionDatabaseId(cfg.databaseId) : ""),
    [cfg.databaseId],
  );

  const selectedDb = useMemo(
    () =>
      databases.find(
        (d) => normalizeNotionDatabaseId(d.id) === normalizedDbId,
      ) ?? null,
    [databases, normalizedDbId],
  );

  const loadDatabases = async (silent = false) => {
    const token = draftToken.trim();
    if (!token) {
      if (!silent) toast.error(t("error.noNotionToken"));
      return;
    }
    if (token !== (cfg.token ?? "")) {
      onChange({ ...cfg, token });
    }
    setLoading(true);
    setLoadError(null);
    try {
      const list = await api.listNotionDatabases(token);
      setDatabases(list);
      if (list.length === 0 && !silent) {
        toast.show(t("settings.integrations.notionNoDatabases"));
      }
      if (normalizedDbId) {
        const matched = list.find(
          (d) => normalizeNotionDatabaseId(d.id) === normalizedDbId,
        );
        if (matched && matched.title && matched.title !== cfg.databaseTitle) {
          onChange({
            ...cfg,
            token,
            databaseId: matched.id,
            databaseTitle: matched.title,
          });
        }
      }
    } catch (e) {
      setLoadError(errorText(e));
      if (!silent) reportError(e);
    } finally {
      setLoading(false);
    }
  };

  // Auto-load databases when opening an already-configured Notion card.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional one-shot load on mount
  useEffect(() => {
    if (autoLoadedRef.current) return;
    if (cfg.token?.trim() && cfg.databaseId?.trim()) {
      autoLoadedRef.current = true;
      void loadDatabases(true);
    }
  }, []);

  const setMappingField = (field: NotionMappingField, value: string) => {
    const trimmed = value.trim();
    const next: NotionFieldMapping = { ...(cfg.fieldMapping ?? {}) };
    if (trimmed) next[field] = trimmed;
    else delete next[field];
    const hasAny = Object.values(next).some(Boolean);
    onChange({ ...cfg, fieldMapping: hasAny ? next : undefined });
  };

  const hasUnlistedSavedDb = Boolean(
    databases.length > 0 && cfg.databaseId && !selectedDb,
  );

  return (
    <>
      <IntegTextField
        label={t("settings.integrations.field.token")}
        password
        placeholder="ntn_…"
        value={cfg.token}
        onDraftChange={setDraftToken}
        onCommit={(v) => onChange({ ...cfg, token: v || undefined })}
      />
      <div className="integ-field">
        <span>{t("settings.integrations.field.databaseId")}</span>
        {loadError && (
          <div
            role="alert"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              fontSize: "12px",
              color: "var(--danger)",
              marginBottom: "6px",
            }}
          >
            <span>{loadError}</span>
            <button
              type="button"
              className="s-btn"
              disabled={loading}
              onClick={() => void loadDatabases(false)}
            >
              {t("common.retry")}
            </button>
          </div>
        )}
        <div className="integ-picker-row">
          {databases.length > 0 ? (
            <select
              className="s-select"
              aria-label={t("settings.integrations.field.databaseId")}
              value={selectedDb ? selectedDb.id : (cfg.databaseId ?? "")}
              onChange={(e) => {
                const dbId = e.target.value || undefined;
                const picked = databases.find((d) => d.id === dbId);
                onChange({
                  ...cfg,
                  databaseId: dbId,
                  databaseTitle: picked?.title || undefined,
                  fieldMapping: picked
                    ? autoMatchNotionMapping(picked.properties, undefined)
                    : undefined,
                });
              }}
            >
              <option value="">
                {t("settings.integrations.notionSelectDatabase")}
              </option>
              {hasUnlistedSavedDb && cfg.databaseId && (
                <option value={cfg.databaseId}>
                  {cfg.databaseTitle
                    ? `${cfg.databaseTitle} (${cfg.databaseId})`
                    : cfg.databaseId}
                </option>
              )}
              {databases.map((db) => (
                <option key={db.id} value={db.id}>
                  {db.title}
                </option>
              ))}
            </select>
          ) : (
            <IntegInlineInput
              ariaLabel={t("settings.integrations.field.databaseId")}
              placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
              value={cfg.databaseId}
              onCommit={(v) => {
                const normalized = v ? normalizeNotionDatabaseId(v) : undefined;
                onChange({
                  ...cfg,
                  databaseId: normalized,
                  databaseTitle:
                    normalized && normalized === normalizedDbId
                      ? cfg.databaseTitle
                      : undefined,
                });
              }}
            />
          )}
          <button
            type="button"
            className="s-btn"
            disabled={loading || !draftToken.trim()}
            onClick={() => void loadDatabases(false)}
          >
            {loading
              ? t("settings.integrations.loadingTargets")
              : t("settings.integrations.notionLoadDatabases")}
          </button>
        </div>
        {databases.length === 0 && cfg.databaseTitle && (
          <span className="integ-target-caption">{cfg.databaseTitle}</span>
        )}
      </div>

      <div className="integ-mapping">
        <div className="integ-mapping-title">
          {t("settings.integrations.notionMappingTitle")}
        </div>
        <div className="integ-mapping-grid">
          {NOTION_MAPPING_FIELDS.map((field) => {
            const label = t(notionMappingLabelKey(field));
            const current = cfg.fieldMapping?.[field] ?? "";
            const compatibleProps = selectedDb
              ? selectedDb.properties.filter((p) =>
                  field === "title"
                    ? p.propType === "title"
                    : WRITABLE_NOTION_PROP_TYPES.has(p.propType),
                )
              : [];
            return (
              <div className="integ-mapping-row" key={field}>
                <span>{label}</span>
                {selectedDb ? (
                  <select
                    className="s-select"
                    aria-label={label}
                    value={current}
                    onChange={(e) => setMappingField(field, e.target.value)}
                  >
                    <option value="">
                      {t("settings.integrations.notionMapSkip")}
                    </option>
                    {compatibleProps.map((p) => {
                      const propKey = notionPropTypeLabelKey(p.propType);
                      return (
                        <option key={p.name} value={p.name}>
                          {p.name} ({propKey ? t(propKey) : p.propType})
                        </option>
                      );
                    })}
                  </select>
                ) : (
                  <IntegInlineInput
                    ariaLabel={label}
                    placeholder={t(
                      "settings.integrations.notionMapPlaceholder",
                    )}
                    value={current || undefined}
                    onCommit={(v) => setMappingField(field, v)}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}

/** SiYuan endpoint, token, notebook picker, and optional folder path. */
function SiYuanConfigFields({
  cfg,
  onChange,
}: {
  cfg: BuiltinConfig;
  onChange: (cfg: BuiltinConfig) => void;
}) {
  const { t } = useTranslation();
  const [notebooks, setNotebooks] = useState<api.SiYuanNotebook[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draftEndpoint, setDraftEndpoint] = useState(cfg.endpoint ?? "");
  const [draftToken, setDraftToken] = useState(cfg.token ?? "");
  const autoLoadedRef = useRef(false);

  useEffect(() => {
    setDraftEndpoint(cfg.endpoint ?? "");
  }, [cfg.endpoint]);
  useEffect(() => {
    setDraftToken(cfg.token ?? "");
  }, [cfg.token]);

  const loadNotebooks = async (silent = false) => {
    const token = draftToken.trim();
    const endpoint = draftEndpoint.trim() || undefined;
    if (!token) {
      if (!silent) toast.error(t("error.integrationNotConfigured"));
      return;
    }
    if (
      token !== (cfg.token ?? "") ||
      (endpoint ?? "") !== (cfg.endpoint ?? "")
    ) {
      onChange({ ...cfg, endpoint, token });
    }
    setLoading(true);
    setLoadError(null);
    try {
      const list = await api.listSiyuanNotebooks(endpoint, token);
      const openList = list.filter((n) => !n.closed);
      setNotebooks(openList);
      if (openList.length === 0 && !silent) {
        toast.show(t("settings.integrations.siyuanNoNotebooks"));
      }
      if (cfg.notebookId) {
        const matched = openList.find((n) => n.id === cfg.notebookId);
        if (matched && matched.name && matched.name !== cfg.notebookName) {
          onChange({
            ...cfg,
            endpoint,
            token,
            notebookName: matched.name,
          });
        }
      }
    } catch (e) {
      setLoadError(errorText(e));
      if (!silent) reportError(e);
    } finally {
      setLoading(false);
    }
  };

  // Auto-load notebooks when opening an already-configured SiYuan card.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional one-shot load on mount
  useEffect(() => {
    if (autoLoadedRef.current) return;
    if (cfg.token?.trim() && cfg.notebookId?.trim()) {
      autoLoadedRef.current = true;
      void loadNotebooks(true);
    }
  }, []);

  const hasUnlistedSavedNb = Boolean(
    notebooks.length > 0 &&
      cfg.notebookId &&
      !notebooks.some((n) => n.id === cfg.notebookId),
  );

  return (
    <>
      <IntegTextField
        label={t("settings.integrations.field.endpoint")}
        placeholder="http://127.0.0.1:6806"
        value={cfg.endpoint}
        onDraftChange={setDraftEndpoint}
        onCommit={(v) => onChange({ ...cfg, endpoint: v || undefined })}
      />
      <IntegTextField
        label={t("settings.integrations.field.token")}
        password
        value={cfg.token}
        onDraftChange={setDraftToken}
        onCommit={(v) => onChange({ ...cfg, token: v || undefined })}
      />
      <div className="integ-field">
        <span>{t("settings.integrations.field.notebookId")}</span>
        {loadError && (
          <div
            role="alert"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              fontSize: "12px",
              color: "var(--danger)",
              marginBottom: "6px",
            }}
          >
            <span>{loadError}</span>
            <button
              type="button"
              className="s-btn"
              disabled={loading}
              onClick={() => void loadNotebooks(false)}
            >
              {t("common.retry")}
            </button>
          </div>
        )}
        <div className="integ-picker-row">
          {notebooks.length > 0 ? (
            <select
              className="s-select"
              aria-label={t("settings.integrations.field.notebookId")}
              value={cfg.notebookId ?? ""}
              onChange={(e) => {
                const nbId = e.target.value || undefined;
                const picked = notebooks.find((n) => n.id === nbId);
                onChange({
                  ...cfg,
                  notebookId: nbId,
                  notebookName: picked?.name || undefined,
                });
              }}
            >
              <option value="">
                {t("settings.integrations.siyuanSelectNotebook")}
              </option>
              {hasUnlistedSavedNb && cfg.notebookId && (
                <option value={cfg.notebookId}>
                  {cfg.notebookName
                    ? `${cfg.notebookName} (${cfg.notebookId})`
                    : cfg.notebookId}
                </option>
              )}
              {notebooks.map((nb) => (
                <option key={nb.id} value={nb.id}>
                  {nb.name}
                </option>
              ))}
            </select>
          ) : (
            <IntegInlineInput
              ariaLabel={t("settings.integrations.field.notebookId")}
              placeholder="20260101000000-xxxxxxx"
              value={cfg.notebookId}
              onCommit={(v) =>
                onChange({
                  ...cfg,
                  notebookId: v || undefined,
                  notebookName:
                    v && v === cfg.notebookId ? cfg.notebookName : undefined,
                })
              }
            />
          )}
          <button
            type="button"
            className="s-btn"
            disabled={loading || !draftToken.trim()}
            onClick={() => void loadNotebooks(false)}
          >
            {loading
              ? t("settings.integrations.loadingTargets")
              : t("settings.integrations.siyuanLoadNotebooks")}
          </button>
        </div>
        {notebooks.length === 0 && cfg.notebookName && (
          <span className="integ-target-caption">{cfg.notebookName}</span>
        )}
      </div>
      <IntegTextField
        label={t("settings.integrations.field.folderPath")}
        placeholder="/Papr"
        value={cfg.folderPath}
        onCommit={(v) => onChange({ ...cfg, folderPath: v || undefined })}
      />
    </>
  );
}

/** AnkiConnect endpoint probe, deck & note type pickers, and tags. */
function AnkiConnectConfigFields({
  cfg,
  onChange,
}: {
  cfg: BuiltinConfig;
  onChange: (cfg: BuiltinConfig) => void;
}) {
  const { t } = useTranslation();
  const [draftEndpoint, setDraftEndpoint] = useState(cfg.endpoint ?? "");
  const [testing, setTesting] = useState(false);
  const [probe, setProbe] = useState<api.AnkiProbeResult | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  useEffect(() => {
    setDraftEndpoint(cfg.endpoint ?? "");
  }, [cfg.endpoint]);

  const testConnection = async () => {
    const endpoint = draftEndpoint.trim() || undefined;
    if ((endpoint ?? "") !== (cfg.endpoint ?? "")) {
      onChange({ ...cfg, endpoint });
    }
    setTesting(true);
    setProbeError(null);
    try {
      const res = await api.probeAnkiConnect(endpoint);
      setProbe(res);
    } catch (e) {
      setProbe(null);
      setProbeError(errorText(e));
      reportError(e);
    } finally {
      setTesting(false);
    }
  };

  const decks = probe?.decks ?? [];
  const models = probe?.noteTypes ?? [];
  const hasUnlistedDeck = Boolean(
    decks.length > 0 && cfg.deckName && !decks.includes(cfg.deckName),
  );
  const hasUnlistedModel = Boolean(
    models.length > 0 && cfg.noteType && !models.includes(cfg.noteType),
  );

  return (
    <>
      <div className="integ-field">
        <span>{t("settings.integrations.field.endpoint")}</span>
        <div className="integ-picker-row">
          <IntegInlineInput
            ariaLabel={t("settings.integrations.field.endpoint")}
            placeholder="http://127.0.0.1:8765"
            value={cfg.endpoint}
            onDraftChange={setDraftEndpoint}
            onCommit={(v) => onChange({ ...cfg, endpoint: v || undefined })}
          />
          <button
            type="button"
            className="s-btn"
            disabled={testing}
            onClick={() => void testConnection()}
          >
            {testing
              ? t("settings.integrations.ankiTesting")
              : t("settings.integrations.ankiTest")}
          </button>
        </div>
        {probe && (
          <span className="integ-target-caption ok" role="status">
            {t("settings.integrations.ankiConnected", {
              version: probe.version,
            })}
          </span>
        )}
        {probeError && (
          <span className="integ-target-caption err" role="status">
            {probeError}
          </span>
        )}
      </div>
      <div className="integ-field">
        <span>{t("settings.integrations.field.deckName")}</span>
        {decks.length > 0 ? (
          <select
            className="s-select"
            aria-label={t("settings.integrations.field.deckName")}
            value={cfg.deckName ?? ""}
            onChange={(e) =>
              onChange({ ...cfg, deckName: e.target.value || undefined })
            }
          >
            <option value="">
              {t("settings.integrations.ankiSelectDeck")}
            </option>
            {hasUnlistedDeck && cfg.deckName && (
              <option value={cfg.deckName}>{cfg.deckName}</option>
            )}
            {decks.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        ) : (
          <IntegInlineInput
            ariaLabel={t("settings.integrations.field.deckName")}
            placeholder="Papr Highlights"
            value={cfg.deckName}
            onCommit={(v) => onChange({ ...cfg, deckName: v || undefined })}
          />
        )}
      </div>
      <div className="integ-field">
        <span>{t("settings.integrations.field.noteType")}</span>
        {models.length > 0 ? (
          <select
            className="s-select"
            aria-label={t("settings.integrations.field.noteType")}
            value={cfg.noteType ?? ""}
            onChange={(e) =>
              onChange({ ...cfg, noteType: e.target.value || undefined })
            }
          >
            <option value="">
              {t("settings.integrations.ankiSelectNoteType")}
            </option>
            {hasUnlistedModel && cfg.noteType && (
              <option value={cfg.noteType}>{cfg.noteType}</option>
            )}
            {models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        ) : (
          <IntegInlineInput
            ariaLabel={t("settings.integrations.field.noteType")}
            placeholder="Basic"
            value={cfg.noteType}
            onCommit={(v) => onChange({ ...cfg, noteType: v || undefined })}
          />
        )}
      </div>
    </>
  );
}

/** Inline text input without a wrapping `<label>` for picker/mapping rows. */
function IntegInlineInput({
  ariaLabel,
  value,
  placeholder,
  onDraftChange,
  onCommit,
}: {
  ariaLabel: string;
  value: string | undefined;
  placeholder?: string;
  onDraftChange?: (v: string) => void;
  onCommit: (v: string) => void;
}) {
  const [draft, setDraft] = useState(value ?? "");
  useEffect(() => setDraft(value ?? ""), [value]);
  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed !== (value ?? "")) onCommit(trimmed);
  };
  return (
    <input
      className="s-text-input"
      type="text"
      aria-label={ariaLabel}
      placeholder={placeholder}
      {...NO_AUTOCORRECT}
      value={draft}
      onChange={(e) => {
        setDraft(e.target.value);
        onDraftChange?.(e.target.value);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}

/** A credential field: local draft, committed on blur / Enter. The input
 *  nests inside its `<label>` so assistive tech names the field. */
function IntegTextField({
  label,
  value,
  password,
  placeholder,
  onDraftChange,
  onCommit,
}: {
  label: string;
  value: string | undefined;
  password?: boolean;
  placeholder?: string;
  onDraftChange?: (v: string) => void;
  onCommit: (v: string) => void;
}) {
  const [draft, setDraft] = useState(value ?? "");
  useEffect(() => setDraft(value ?? ""), [value]);
  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed !== (value ?? "")) onCommit(trimmed);
  };
  return (
    <label className="integ-field">
      <span>{label}</span>
      <input
        className="s-text-input"
        type={password ? "password" : "text"}
        placeholder={placeholder}
        {...NO_AUTOCORRECT}
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          onDraftChange?.(e.target.value);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
        }}
      />
    </label>
  );
}

/* ── parsers ─────────────────────────────────────────────── */
// Built-in feed parsers (RSSHub-style routes): each recognizes a class of
// URLs and produces feed data by talking to the site directly. Configuration
// persists as one JSON blob under the `parsers` setting, read back by the
// Rust ingestion side — the same shape/trade-off as the `integrations` blob.

function ParsersSection({
  onOpenMarketplace,
  onToast,
}: {
  onOpenMarketplace: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const settingsQ = useQuery({
    queryKey: ["parsers"],
    queryFn: () => api.getSetting("parsers"),
  });
  const settings = useMemo(
    () => parseParsers(settingsQ.data ?? null),
    [settingsQ.data],
  );
  const authStatusesQ = useQuery({
    queryKey: ["platform-auth-statuses"],
    queryFn: api.listPlatformAuthStatuses,
  });
  const xhsStatus = useMemo(
    () =>
      authStatusesQ.data?.find((s) => s.platform === "xiaohongshu") ??
      api.defaultPlatformAuthStatus("xiaohongshu"),
    [authStatusesQ.data],
  );
  const ytStatus = useMemo(
    () =>
      authStatusesQ.data?.find((s) => s.platform === "youtube") ??
      api.defaultPlatformAuthStatus("youtube"),
    [authStatusesQ.data],
  );
  const [authBusy, setAuthBusy] = useState(false);

  // Keep platform auth and circuit-breaker state synced live with backend events.
  useEffect(() => {
    let alive = true;
    const unlisteners: Array<() => void> = [];
    const register = (eventName: string, refreshParsers: boolean) => {
      void listen(eventName, () => {
        if (!alive) return;
        qc.invalidateQueries({ queryKey: ["platform-auth-statuses"] });
        if (refreshParsers) {
          qc.invalidateQueries({ queryKey: ["parsers"] });
        }
      })
        .then((fn) => {
          if (alive) unlisteners.push(fn);
          else fn();
        })
        .catch(() => {});
    };
    register("platform-auth-changed", true);
    register("xiaohongshu-auth-changed", true);
    register("youtube-auth-changed", false);
    return () => {
      alive = false;
      for (const fn of unlisteners) fn();
    };
  }, [qc]);

  const [configuring, setConfiguring] = useState<ParserKey | null>(null);
  // Marketplace entry: installed route count + engine presence, so the card
  // can warn before the user goes hunting for routes they cannot run yet.
  const routes = useQuery({
    queryKey: ["rsshub-routes"],
    queryFn: api.rsshubRoutesInstalled,
  });
  const engine = useQuery({
    queryKey: ["rsshub-engine"],
    queryFn: api.engineStatus,
  });
  const routeCount = routes.data?.length ?? 0;
  const engineReady = engine.data?.installed ?? false;

  /** Persist a new blob. Reads the latest cached blob first and patches it
   *  optimistically so rapid back-to-back edits compose instead of clobbering. */
  const update = (
    key: ParserKey,
    updater: ParserConfig | ((prev: ParserConfig) => ParserConfig),
  ) => {
    const latestRaw = qc.getQueryData<string | null>(["parsers"]);
    const base = parseParsers(
      latestRaw !== undefined ? latestRaw : (settingsQ.data ?? null),
    );
    const nextCfg =
      typeof updater === "function" ? updater(base[key]) : updater;
    const next: ParsersSettings = { ...base, [key]: nextCfg };
    const blob = JSON.stringify(next);
    qc.setQueryData(["parsers"], blob);
    api
      .setSetting("parsers", blob)
      .then(() => qc.invalidateQueries({ queryKey: ["parsers"] }))
      .catch((e) => {
        reportError(e);
        qc.invalidateQueries({ queryKey: ["parsers"] });
      });
  };

  const runAuthAction = async (
    action: () => Promise<unknown>,
    refreshParsers = false,
  ) => {
    if (authBusy) return;
    setAuthBusy(true);
    try {
      await action();
      qc.invalidateQueries({ queryKey: ["platform-auth-statuses"] });
      if (refreshParsers) {
        qc.invalidateQueries({ queryKey: ["parsers"] });
      }
    } catch (e) {
      reportError(e);
    } finally {
      setAuthBusy(false);
    }
  };

  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">{t("settings.parsers.title")}</h3>
        <p className="settings-group-desc">{t("settings.parsers.intro")}</p>
        {PARSER_KEYS.map((key) => (
          <ParserCard
            key={key}
            idKey={key}
            cfg={settings[key]}
            xhsStatus={key === "xiaohongshu" ? xhsStatus : undefined}
            authBusy={authBusy}
            onXhsSignin={() => runAuthAction(() => api.openXiaohongshuSignin())}
            onXhsResetBreaker={() =>
              runAuthAction(() =>
                api.resetPlatformCircuitBreaker("xiaohongshu"),
              )
            }
            onChange={(cfg) => update(key, cfg)}
            onConfigure={() => setConfiguring(key)}
          />
        ))}
        <div className="integ-card">
          <div className="s-service">
            <div
              className="logo"
              style={{ background: "#F1471D", color: "var(--on-accent)" }}
            >
              <PlatformLogo platform="rsshub" size={17} />
            </div>
            <div className="info">
              <div className="title">{t("settings.rsshub.entryTitle")}</div>
              <div className="desc">{t("settings.rsshub.entryDesc")}</div>
            </div>
            <span className={`status ${engineReady ? "on" : ""}`}>
              {engineReady
                ? t("settings.rsshub.entryCount", { count: routeCount })
                : t("settings.rsshub.entryEngineMissing")}
            </span>
            <div className="s-service-actions">
              <button
                type="button"
                className="s-btn"
                onClick={onOpenMarketplace}
                aria-label={t("settings.rsshub.entryOpen")}
              >
                {t("settings.rsshub.entryOpen")}
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.platformAuth.title")}
        </h3>
        <p className="settings-group-desc">{t("settings.platformAuth.desc")}</p>
        <div className="integ-card">
          <div className="s-service">
            <div
              className="logo"
              style={{ background: "var(--danger)", color: "var(--on-accent)" }}
            >
              <PlatformLogo platform="youtube" size={18} />
            </div>
            <div className="info">
              <div className="title">
                {t("settings.platformAuth.youtube.title")}
              </div>
              <div className="desc">
                {t("settings.platformAuth.youtube.desc")}
              </div>
            </div>
            <span
              className={`status ${
                ytStatus.needsReauth ? "danger" : ytStatus.signedIn ? "on" : ""
              }`}
              role="status"
            >
              {ytStatus.needsReauth
                ? t("settings.platformAuth.youtube.needsReauth")
                : ytStatus.signedIn
                  ? t("settings.platformAuth.youtube.signedIn")
                  : t("settings.platformAuth.youtube.notSignedIn")}
            </span>
            <div className="s-service-actions">
              <button
                type="button"
                className={ytStatus.needsReauth ? "s-btn primary" : "s-btn"}
                disabled={authBusy}
                onClick={() => runAuthAction(() => api.openYoutubeSignin())}
              >
                {ytStatus.needsReauth
                  ? t("settings.platformAuth.youtube.reSignIn")
                  : ytStatus.signedIn
                    ? t("settings.platformAuth.youtube.switchAccount")
                    : t("settings.platformAuth.youtube.signIn")}
              </button>
              <button
                type="button"
                className="s-btn"
                title={t("settings.platformAuth.youtube.clearAuthHint")}
                disabled={
                  authBusy || (!ytStatus.signedIn && !ytStatus.needsReauth)
                }
                onClick={() =>
                  runAuthAction(async () => {
                    const next = await api.clearPlatformAuth("youtube");
                    qc.setQueryData<PlatformAuthStatus[] | undefined>(
                      ["platform-auth-statuses"],
                      (cur) => {
                        if (!cur) return [next];
                        return cur.some((s) => s.platform === "youtube")
                          ? cur.map((s) =>
                              s.platform === "youtube" ? next : s,
                            )
                          : [...cur, next];
                      },
                    );
                    onToast(t("settings.platformAuth.youtube.clearedToast"));
                  })
                }
              >
                {t("settings.platformAuth.youtube.clearAuth")}
              </button>
            </div>
          </div>
          <p className="integ-hint platform-auth-hint">
            {t("settings.platformAuth.youtube.clearAuthHint")}
          </p>
          {ytStatus.needsReauth && (
            <div className="platform-auth-inline-alert" role="alert">
              <Icon name="alert" size={14} />
              <span>
                {t("settings.platformAuth.youtube.reauthAlert")}
                {ytStatus.reason ? ` (${ytStatus.reason})` : ""}
              </span>
            </div>
          )}
        </div>
      </div>

      <RsshubEngineGroup />
      <WebxtractEngineGroup />
      {configuring && (
        <ParserSettingsModal
          key={configuring}
          parserKey={configuring}
          cfg={settings[configuring]}
          xhsStatus={configuring === "xiaohongshu" ? xhsStatus : undefined}
          authBusy={authBusy}
          onXhsSignin={() => runAuthAction(() => api.openXiaohongshuSignin())}
          onXhsSync={() =>
            runAuthAction(() => api.syncPlatformCookies("xiaohongshu"), true)
          }
          onXhsClearAuth={() =>
            runAuthAction(async () => {
              const next = await api.clearPlatformAuth("xiaohongshu");
              qc.setQueryData<PlatformAuthStatus[] | undefined>(
                ["platform-auth-statuses"],
                (cur) => {
                  if (!cur) return [next];
                  return cur.some((s) => s.platform === "xiaohongshu")
                    ? cur.map((s) => (s.platform === "xiaohongshu" ? next : s))
                    : [...cur, next];
                },
              );
              onToast(t("settings.parsers.xiaohongshu.clearedToast"));
            }, true)
          }
          onXhsResetBreaker={() =>
            runAuthAction(() => api.resetPlatformCircuitBreaker("xiaohongshu"))
          }
          onChange={(cfg) => update(configuring, cfg)}
          onClose={() => setConfiguring(null)}
        />
      )}
    </>
  );
}

/** One parser card: logo, status chip, gear (opens the credential dialog) and
 *  the enable toggle. Enabling without credentials is allowed — the status
 *  chip says so, and subscribing then fails with an actionable error. */
function ParserCard({
  idKey,
  cfg,
  xhsStatus,
  authBusy,
  onXhsSignin,
  onXhsResetBreaker,
  onChange,
  onConfigure,
}: {
  idKey: ParserKey;
  cfg: ParserConfig;
  xhsStatus?: PlatformAuthStatus;
  authBusy?: boolean;
  onXhsSignin?: () => void;
  onXhsResetBreaker?: () => void;
  onChange: (
    updater: ParserConfig | ((prev: ParserConfig) => ParserConfig),
  ) => void;
  onConfigure: () => void;
}) {
  const { t } = useTranslation();
  const meta = PARSER_META[idKey];
  const ready = parserReady(idKey, cfg);
  const isXhs = idKey === "xiaohongshu";
  const circuitOpen = Boolean(isXhs && xhsStatus?.circuitOpen);
  const signedIn = Boolean(isXhs && xhsStatus?.signedIn);
  const statusClass = circuitOpen
    ? "status danger"
    : signedIn || ready
      ? "status on"
      : "status";
  const statusLabel = circuitOpen
    ? t("settings.parsers.xiaohongshu.circuitOpenBadge")
    : signedIn
      ? t("settings.parsers.xiaohongshu.signedInBadge")
      : t(
          ready
            ? "settings.integrations.configured"
            : "settings.integrations.notConfigured",
        );

  return (
    <div className="integ-card">
      <div className="s-service">
        <div
          className="logo"
          style={{ background: meta.color, color: "var(--on-accent)" }}
        >
          <PlatformLogo platform={idKey} size={17} />
        </div>
        <div className="info">
          <div className="title">{t(meta.nameKey)}</div>
          <div className="desc">{t(meta.descKey)}</div>
        </div>
        <span className={statusClass} role={isXhs ? "status" : undefined}>
          {statusLabel}
        </span>
        <div className="s-service-actions">
          <button
            type="button"
            className="icon-btn"
            title={t("settings.integrations.configure")}
            onClick={onConfigure}
          >
            <Icon name="settings" size={13} />
          </button>
          <Toggle
            checked={cfg.enabled}
            onChange={(v) => onChange((prev) => ({ ...prev, enabled: v }))}
            aria-label={t(meta.nameKey)}
          />
        </div>
      </div>
      {circuitOpen && (
        <div className="platform-auth-inline-alert" role="alert">
          <Icon name="alert" size={14} />
          <div className="platform-auth-inline-alert-body">
            <span>
              {t("settings.parsers.xiaohongshu.circuitOpenDesc")}
              {xhsStatus?.reason ? ` (${xhsStatus.reason})` : ""}
            </span>
            {xhsStatus?.recommendAltAccount && (
              <span className="platform-auth-inline-alert-sub">
                {t("settings.parsers.xiaohongshu.altAccountNotice")}
              </span>
            )}
          </div>
          <div className="platform-auth-inline-alert-actions">
            <button
              type="button"
              className="s-btn primary"
              disabled={authBusy}
              onClick={onXhsSignin}
            >
              {t("platformAuth.actions.verifyNow")}
            </button>
            <button
              type="button"
              className="s-btn"
              disabled={authBusy}
              onClick={onXhsResetBreaker}
            >
              {t("platformAuth.actions.resetBreaker")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The parser's credential dialog: cookie fields, a real upstream "test
 *  connection" probe, and a clear button. Fields commit on blur / Enter (the
 *  same contract as the integrations fields), so closing the dialog keeps
 *  whatever was committed. */
function ParserSettingsModal({
  parserKey,
  cfg,
  xhsStatus,
  authBusy,
  onXhsSignin,
  onXhsSync,
  onXhsClearAuth,
  onXhsResetBreaker,
  onChange,
  onClose,
}: {
  parserKey: ParserKey;
  cfg: ParserConfig;
  xhsStatus?: PlatformAuthStatus;
  authBusy?: boolean;
  onXhsSignin?: () => void;
  onXhsSync?: () => void;
  onXhsClearAuth?: () => void;
  onXhsResetBreaker?: () => void;
  onChange: (
    updater: ParserConfig | ((prev: ParserConfig) => ParserConfig),
  ) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const meta = PARSER_META[parserKey];
  const isXhs = parserKey === "xiaohongshu";
  const fetchDetailsId = useId();
  const maxDetailsId = useId();

  const [testHandle, setTestHandle] = useState("");
  const [testing, setTesting] = useState(false);
  const [testOk, setTestOk] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const effectiveMaxDetails = clampXhsMaxDetails(
    cfg.maxDetailsPerRefresh ?? XHS_DEFAULT_MAX_DETAILS_PER_REFRESH,
  );
  const [maxDetailsDraft, setMaxDetailsDraft] = useState(
    String(effectiveMaxDetails),
  );
  const maxDetailsFocusedRef = useRef(false);
  useEffect(() => {
    if (!maxDetailsFocusedRef.current) {
      setMaxDetailsDraft(String(effectiveMaxDetails));
    }
  }, [effectiveMaxDetails]);

  // Escape must close the dialog regardless of which control has focus —
  // an input-level handler dies as soon as the user tabs to a button.
  // `registerOverlayEscape` skips IME composition cancels in capture phase.
  useEffect(() => registerOverlayEscape(onClose), [onClose]);

  const commitMaxDetails = (raw: string) => {
    const parsed = Number(raw);
    const clamped = clampXhsMaxDetails(
      raw.trim() === "" ? XHS_DEFAULT_MAX_DETAILS_PER_REFRESH : parsed,
    );
    setMaxDetailsDraft(String(clamped));
    onChange((prev) => ({ ...prev, maxDetailsPerRefresh: clamped }));
  };

  const runTest = async () => {
    const handle = testHandle.trim();
    if (!handle || testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testParser(parserKey, handle);
      setTestOk(true);
      setTestResult(
        t("settings.parsers.testOk", {
          count: res.articleCount,
          item: t(meta.itemKey),
        }),
      );
    } catch (e) {
      setTestOk(false);
      setTestResult(errorText(e));
    } finally {
      setTesting(false);
    }
  };

  const clear = () => {
    if (isXhs && authBusy) return;
    if (isXhs && onXhsClearAuth) {
      // Sequence exclusively through `clearPlatformAuth` so we do not race
      // a separate `setSetting("parsers", ...)` write against the same SQLite
      // blob; the backend clears the cookie and resets the circuit breaker
      // atomically, then invalidates `["parsers"]`.
      onXhsClearAuth();
    } else {
      // Wipe exactly the fields this parser shows — the others stay absent.
      onChange((prev) => {
        const wiped = { ...prev };
        for (const f of PARSER_FIELDS[parserKey]) {
          delete wiped[f.key];
        }
        return wiped;
      });
    }
    setTestOk(false);
    setTestResult(null);
  };

  return (
    <div
      className="modal-backdrop"
      data-papr-overlay="modal"
      {...useBackdropClose(onClose)}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: pre-existing accessibility pattern preserved during Biome adoption */}
      <div
        className="modal parser-settings-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="parser-dialog-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="parser-dialog-title">
          {t(meta.nameKey)} · {t("settings.parsers.configure")}
        </h2>

        {isXhs && xhsStatus && (
          <div className="xhs-auth-panel">
            <div className="xhs-auth-header">
              <span className="xhs-auth-label">
                {t("settings.parsers.xiaohongshu.authSectionTitle")}
              </span>
              <span
                className={`status ${
                  xhsStatus.circuitOpen
                    ? "danger"
                    : xhsStatus.signedIn
                      ? "on"
                      : ""
                }`}
                role="status"
              >
                {xhsStatus.circuitOpen
                  ? t("settings.parsers.xiaohongshu.circuitOpenBadge")
                  : xhsStatus.signedIn
                    ? t("settings.parsers.xiaohongshu.signedInBadge")
                    : t("settings.parsers.xiaohongshu.notSignedInBadge")}
              </span>
            </div>

            {xhsStatus.recommendAltAccount && (
              <p className="xhs-alt-notice" role="note">
                <Icon name="alert" size={14} />
                <span>
                  {t("settings.parsers.xiaohongshu.altAccountNotice")}
                </span>
              </p>
            )}

            {xhsStatus.circuitOpen && (
              <div className="xhs-circuit-alert" role="alert">
                <div className="xhs-circuit-alert-text">
                  <Icon name="alert" size={14} />
                  <span>
                    {t("settings.parsers.xiaohongshu.circuitOpenDesc")}
                    {xhsStatus.reason ? ` (${xhsStatus.reason})` : ""}
                  </span>
                </div>
                <div className="xhs-circuit-alert-actions">
                  <button
                    type="button"
                    className="s-btn primary"
                    disabled={authBusy}
                    onClick={onXhsSignin}
                  >
                    {t("platformAuth.actions.verifyNow")}
                  </button>
                  <button
                    type="button"
                    className="s-btn"
                    disabled={authBusy}
                    onClick={onXhsResetBreaker}
                  >
                    {t("platformAuth.actions.resetBreaker")}
                  </button>
                </div>
              </div>
            )}

            <div className="xhs-auth-actions">
              <button
                type="button"
                className="s-btn primary"
                disabled={authBusy}
                onClick={onXhsSignin}
              >
                {t("settings.parsers.xiaohongshu.inAppSignIn")}
              </button>
              <button
                type="button"
                className="s-btn"
                disabled={authBusy}
                onClick={onXhsSync}
              >
                {t("settings.parsers.xiaohongshu.syncCookies")}
              </button>
              <button
                type="button"
                className="s-btn"
                title={t("settings.parsers.xiaohongshu.clearAuthHint")}
                disabled={
                  authBusy ||
                  (!xhsStatus.signedIn && !xhsStatus.circuitOpen && !cfg.cookie)
                }
                onClick={clear}
              >
                {t("settings.parsers.xiaohongshu.clearAuth")}
              </button>
            </div>
            <p className="integ-hint">
              {t("settings.parsers.xiaohongshu.clearAuthHint")}
            </p>
          </div>
        )}

        {isXhs && (
          <div className="xhs-lowfreq-group">
            <div className="xhs-lowfreq-row">
              <label htmlFor={fetchDetailsId} className="xhs-lowfreq-label">
                {t("settings.parsers.xiaohongshu.fetchDetailsLabel")}
              </label>
              <Toggle
                id={fetchDetailsId}
                checked={effectiveXhsFetchDetails(cfg, xhsStatus?.signedIn)}
                onChange={(v) =>
                  onChange((prev) => ({ ...prev, fetchDetails: v }))
                }
              />
            </div>
            <div className="xhs-lowfreq-row">
              <label htmlFor={maxDetailsId} className="xhs-lowfreq-label">
                {t("settings.parsers.xiaohongshu.maxDetailsLabel")}
              </label>
              <input
                id={maxDetailsId}
                type="number"
                className="s-text-input xhs-max-details-input"
                min={XHS_MIN_DETAILS_PER_REFRESH}
                max={XHS_MAX_DETAILS_PER_REFRESH}
                step={1}
                value={maxDetailsDraft}
                onFocus={() => {
                  maxDetailsFocusedRef.current = true;
                }}
                onChange={(e) => {
                  const next = e.target.value;
                  setMaxDetailsDraft(next);
                  const n = Number(next);
                  if (next.trim() !== "" && Number.isFinite(n)) {
                    onChange((prev) => ({
                      ...prev,
                      maxDetailsPerRefresh: clampXhsMaxDetails(n),
                    }));
                  }
                }}
                onBlur={() => {
                  maxDetailsFocusedRef.current = false;
                  commitMaxDetails(maxDetailsDraft);
                }}
              />
            </div>
            <p className="integ-hint">
              {t("settings.parsers.xiaohongshu.lowFreqHint")}
            </p>
          </div>
        )}

        {PARSER_FIELDS[parserKey].map((f) => (
          <IntegTextField
            key={f.key}
            label={t(`settings.parsers.field.${f.key}`)}
            password={f.password}
            value={cfg[f.key]}
            onCommit={(v) =>
              onChange((prev) => {
                const next = { ...prev };
                if (v) next[f.key] = v;
                else delete next[f.key];
                return next;
              })
            }
          />
        ))}
        <p className="integ-hint">{t(meta.cookieHintKey)}</p>

        <div className="u-row u-mt-2">
          <input
            className="s-text-input u-flex-1"
            placeholder={t(meta.testPlaceholderKey)}
            aria-label={t(meta.testPlaceholderKey)}
            {...NO_AUTOCORRECT}
            value={testHandle}
            onChange={(e) => setTestHandle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) runTest();
            }}
          />
          <button
            type="button"
            className="s-btn"
            disabled={testing || !testHandle.trim()}
            onClick={runTest}
          >
            {t(testing ? "settings.parsers.testing" : "settings.parsers.test")}
          </button>
        </div>
        {testResult && (
          <p
            className={`integ-hint ${testOk ? "u-text-success-sm" : "u-text-danger-sm"}`}
          >
            {testResult}
          </p>
        )}

        <div className="u-row-end u-mt-4">
          <button
            type="button"
            className="s-btn"
            disabled={
              (isXhs && Boolean(authBusy)) ||
              (!PARSER_FIELDS[parserKey].some((f) => Boolean(cfg[f.key])) &&
                !(isXhs && (xhsStatus?.signedIn || xhsStatus?.circuitOpen)))
            }
            onClick={clear}
          >
            {t("settings.parsers.clear")}
          </button>
          <button type="button" className="s-btn primary" onClick={onClose}>
            {t("common.done")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Create/edit form for a custom webhook or URL-scheme integration. */
function CustomEditor({
  custom,
  onCancel,
  onSave,
}: {
  custom: CustomIntegration | null;
  onCancel: () => void;
  onSave: (c: CustomIntegration) => void;
}) {
  const { t, i18n } = useTranslation();
  const [name, setName] = useState(custom?.name ?? "");
  const [kind, setKind] = useState<CustomIntegration["kind"]>(
    custom?.kind ?? "webhook",
  );
  const [method, setMethod] = useState(custom?.method ?? "POST");
  const [url, setUrl] = useState(custom?.url ?? "");
  const [body, setBody] = useState(custom?.body ?? "");
  const [scheme, setScheme] = useState(custom?.scheme ?? "");
  const [icon, setIcon] = useState<string | undefined>(custom?.icon);
  // Header rows as an ordered list — a plain record loses insertion order.
  const [headers, setHeaders] = useState<{ k: string; v: string }[]>(
    Object.entries(custom?.headers ?? {}).map(([k, v]) => ({ k, v })),
  );
  // Defer displaying validation errors until the user interacts with a field
  // (blur/edit) or attempts to submit, so opening a blank editor doesn't flash
  // a red alert immediately.
  const [showValidation, setShowValidation] = useState(false);

  const validationReasons: string[] = [];
  if (name.trim().length === 0) {
    validationReasons.push(
      pickLocaleCopy(i18n.language, {
        en: "Name is required",
        zh: "请填写连接器名称",
        ja: "名前を入力してください",
      }),
    );
  }
  if (kind === "webhook") {
    if (url.trim().length === 0) {
      validationReasons.push(
        pickLocaleCopy(i18n.language, {
          en: "Webhook URL is required",
          zh: "请填写 Webhook URL",
          ja: "Webhook URL を入力してください",
        }),
      );
    }
    if (method.length === 0) {
      validationReasons.push(
        pickLocaleCopy(i18n.language, {
          en: "HTTP method is required",
          zh: "请选择 HTTP 方法",
          ja: "HTTP メソッドを選択してください",
        }),
      );
    }
  } else if (!schemeStaticallyValid(scheme.trim())) {
    validationReasons.push(
      pickLocaleCopy(i18n.language, {
        en: "Enter a valid URL scheme (e.g. obsidian://new?…)",
        zh: "请填写有效的 URL Scheme（如 obsidian://new?…）",
        ja: "有効な URL スキームを入力してください（例: obsidian://new?…）",
      }),
    );
  }

  const valid = validationReasons.length === 0;

  const save = () => {
    setShowValidation(true);
    if (!valid) return;
    const cleanedHeaders: Record<string, string> = {};
    for (const { k, v } of headers) {
      const key = k.trim();
      if (key) cleanedHeaders[key] = v;
    }
    onSave({
      id: custom?.id ?? newIntegrationId(),
      name: name.trim(),
      kind,
      enabled: custom?.enabled ?? true,
      icon,
      ...(kind === "webhook"
        ? {
            method,
            url: url.trim(),
            headers: cleanedHeaders,
            body: body.trim() || undefined,
          }
        : { scheme: scheme.trim() }),
    });
  };

  return (
    <div className="rule-card integ-editor">
      <input
        className="rule-input"
        aria-label={t("settings.integrations.namePlaceholder")}
        {...NO_AUTOCORRECT}
        value={name}
        onChange={(e) => {
          setShowValidation(true);
          setName(e.target.value);
        }}
        onBlur={() => setShowValidation(true)}
        placeholder={t("settings.integrations.namePlaceholder")}
      />
      <IconPicker icon={icon} fallback="send" onChange={setIcon} />
      {/* biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption */}
      <div
        className="integ-kind"
        role="group"
        aria-label={t("settings.integrations.kind")}
      >
        <button
          type="button"
          className={kind === "webhook" ? "on" : ""}
          aria-pressed={kind === "webhook"}
          onClick={() => setKind("webhook")}
        >
          <Icon name="link" size={12} />{" "}
          {t("settings.integrations.kindWebhook")}
        </button>
        <button
          type="button"
          className={kind === "urlScheme" ? "on" : ""}
          aria-pressed={kind === "urlScheme"}
          onClick={() => setKind("urlScheme")}
        >
          <Icon name="terminal" size={12} />{" "}
          {t("settings.integrations.kindUrlScheme")}
        </button>
      </div>
      {kind === "webhook" ? (
        <>
          <div className="integ-row">
            <select
              className="s-select"
              value={method}
              aria-label={t("settings.integrations.methodLabel")}
              onChange={(e) => setMethod(e.target.value)}
            >
              {WEBHOOK_METHODS.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
            <input
              className="rule-input"
              aria-label={t("settings.integrations.kindWebhook")}
              {...NO_AUTOCORRECT}
              value={url}
              onChange={(e) => {
                setShowValidation(true);
                setUrl(e.target.value);
              }}
              onBlur={() => setShowValidation(true)}
              placeholder="https://example.com/hook"
            />
          </div>
          {headers.map((h, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
            <div className="integ-row" key={i}>
              <input
                className="rule-input"
                {...NO_AUTOCORRECT}
                value={h.k}
                aria-label={t("settings.integrations.headerKey")}
                placeholder="X-Auth"
                onChange={(e) =>
                  setHeaders(
                    headers.map((x, j) =>
                      j === i ? { ...x, k: e.target.value } : x,
                    ),
                  )
                }
              />
              <input
                className="rule-input"
                {...NO_AUTOCORRECT}
                value={h.v}
                aria-label={t("settings.integrations.headerValue")}
                placeholder="…"
                onChange={(e) =>
                  setHeaders(
                    headers.map((x, j) =>
                      j === i ? { ...x, v: e.target.value } : x,
                    ),
                  )
                }
              />
              <button
                type="button"
                className="icon-btn"
                title={t("settings.integrations.removeHeader")}
                onClick={() => setHeaders(headers.filter((_, j) => j !== i))}
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="s-btn"
            style={{ alignSelf: "flex-start" }}
            onClick={() => setHeaders([...headers, { k: "", v: "" }])}
          >
            <Icon name="plus" size={12} />{" "}
            {t("settings.integrations.addHeader")}
          </button>
          <textarea
            className="rule-input integ-body"
            aria-label={t("settings.integrations.bodyLabel")}
            {...NO_AUTOCORRECT}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder={'{"title": "[title]", "url": "[url]"}'}
            rows={4}
          />
        </>
      ) : (
        <input
          className="rule-input"
          aria-label={t("settings.integrations.kindUrlScheme")}
          {...NO_AUTOCORRECT}
          value={scheme}
          onChange={(e) => {
            setShowValidation(true);
            setScheme(e.target.value);
          }}
          onBlur={() => setShowValidation(true)}
          placeholder="obsidian://new?vault=MyVault&name=[title]&content=[content_markdown]"
        />
      )}
      <div className="integ-placeholders">
        <div className="integ-placeholders-title">
          {t("settings.integrations.placeholdersTitle")}
        </div>
        <div className="integ-ph-grid">
          {PLACEHOLDERS.map((p) => (
            <div className="integ-ph" key={p.token}>
              <code>{p.token}</code>
              <span>{t(p.descKey)}</span>
            </div>
          ))}
        </div>
      </div>
      {showValidation && !valid && (
        <div
          role="alert"
          style={{
            fontSize: "12px",
            color: "var(--danger)",
            marginTop: "6px",
          }}
        >
          {validationReasons.join(" · ")}
        </div>
      )}
      <div className="rule-card-actions">
        <button type="button" className="s-btn" onClick={onCancel}>
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="s-btn primary"
          onClick={save}
          aria-disabled={!valid}
        >
          {t("common.save")}
        </button>
      </div>
    </div>
  );
}

/* ── shortcuts ───────────────────────────────────────────── */
function ShortcutsSection() {
  const { t } = useTranslation();
  const characterShortcutsMode = useUi((s) => s.prefs.characterShortcutsMode);
  const setPref = useUi((s) => s.setPref);
  const shortcutOverrides = useUi((s) => s.shortcutOverrides);
  const setShortcutOverride = useUi((s) => s.setShortcutOverride);
  const resetShortcut = useUi((s) => s.resetShortcut);
  const resetAllShortcuts = useUi((s) => s.resetAllShortcuts);
  const setRecordingShortcut = useUi((s) => s.setRecordingShortcut);

  const [recordingId, setRecordingId] = useState<ShortcutId | null>(null);
  const [conflictNotice, setConflictNotice] = useState<{
    id: ShortcutId;
    keys: string;
    conflictWith: ShortcutId[];
  } | null>(null);

  useEffect(() => {
    setRecordingShortcut(recordingId !== null);
    return () => setRecordingShortcut(false);
  }, [recordingId, setRecordingShortcut]);

  useEffect(() => {
    if (!recordingId) return;
    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e)) return;
      if (e.key === "Escape" || e.code === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setRecordingId(null);
        setConflictNotice(null);
        return;
      }
      if (
        (e.key === "Backspace" || e.key === "Delete") &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        e.preventDefault();
        e.stopPropagation();
        setShortcutOverride(recordingId, null);
        setRecordingId(null);
        setConflictNotice(null);
        return;
      }
      const recorded = recordShortcutFromEvent(e);
      if (!recorded) return;
      e.preventDefault();
      e.stopPropagation();

      const conflicts = findConflictsForBinding(
        recordingId,
        recorded,
        shortcutOverrides,
        characterShortcutsMode,
      );
      if (conflicts.length > 0) {
        setConflictNotice({
          id: recordingId,
          keys: formatShortcutKeys(recorded),
          conflictWith: conflicts,
        });
        return;
      }

      setShortcutOverride(recordingId, recorded);
      setRecordingId(null);
      setConflictNotice(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [
    recordingId,
    shortcutOverrides,
    characterShortcutsMode,
    setShortcutOverride,
  ]);

  const activeConflicts = useMemo(
    () => findShortcutConflicts(shortcutOverrides, characterShortcutsMode),
    [shortcutOverrides, characterShortcutsMode],
  );

  const shortcutOpts = {
    overrides: shortcutOverrides,
    characterShortcutsMode,
  };
  const hasOverrides = Object.keys(shortcutOverrides).length > 0;

  const modeOptions: readonly {
    value: CharacterShortcutsMode;
    label: string;
  }[] = [
    { value: "single", label: t("settings.shortcuts.charModeSingle") },
    {
      value: "alt",
      label: isMac
        ? t("settings.shortcuts.charModeOption")
        : t("settings.shortcuts.charModeAlt"),
    },
    { value: "off", label: t("settings.shortcuts.charModeOff") },
  ];

  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.shortcuts.preferencesTitle")}
        </h3>
        <Row
          label={t("settings.shortcuts.charModeLabel")}
          desc={t("settings.shortcuts.charModeDesc")}
        >
          <Select
            value={characterShortcutsMode}
            options={modeOptions}
            onChange={(v) => {
              setPref({ characterShortcutsMode: v });
              setConflictNotice(null);
            }}
          />
        </Row>
        <Row
          label={t("settings.shortcuts.customizeLabel")}
          desc={t("settings.shortcuts.customizeDesc")}
        >
          <button
            type="button"
            className="s-btn"
            disabled={!hasOverrides}
            onClick={() => {
              resetAllShortcuts();
              setRecordingId(null);
              setConflictNotice(null);
            }}
          >
            {t("settings.shortcuts.resetAll")}
          </button>
        </Row>
      </div>
      {SHORTCUT_GROUPS.map((g) => (
        <div className="settings-group" key={g.id}>
          <h3 className="settings-group-title">{t(g.titleKey)}</h3>
          <div className="s-shortcuts s-shortcuts-editable">
            {g.items.map((it) => {
              const isRecording = recordingId === it.id;
              const isCustomized = it.id in shortcutOverrides;
              const isIndividuallyDisabled = shortcutOverrides[it.id] === null;
              const effective = getEffectiveShortcutKeys(it.id, shortcutOpts);
              const rowConflictIds =
                conflictNotice?.id === it.id
                  ? conflictNotice.conflictWith
                  : (activeConflicts.get(it.id) ?? []);
              const conflictNames = rowConflictIds
                .map((cid) => t(SHORTCUT_BY_ID[cid].labelKey))
                .join(", ");

              return (
                <div className="s-shortcut-row" key={it.id}>
                  <div className="s-shortcut">
                    <span className="desc">{t(it.labelKey)}</span>
                    <div className="s-shortcut-controls">
                      {it.customizable ? (
                        <>
                          <button
                            type="button"
                            className={`s-shortcut-recorder${isRecording ? " recording" : ""}${rowConflictIds.length > 0 ? " conflict" : ""}`}
                            aria-pressed={isRecording}
                            aria-label={`${t(it.labelKey)} — ${
                              isRecording
                                ? t("settings.shortcuts.pressKeys")
                                : effective
                                  ? formatShortcutKeys(effective)
                                  : t("settings.shortcuts.disabledBadge")
                            }`}
                            onClick={() => {
                              setConflictNotice(null);
                              setRecordingId(isRecording ? null : it.id);
                            }}
                          >
                            {isRecording ? (
                              <span className="s-shortcut-recording-label">
                                {t("settings.shortcuts.pressKeys")}
                              </span>
                            ) : effective ? (
                              <span className="keys">
                                {effective.map((token, j) => (
                                  // biome-ignore lint/suspicious/noArrayIndexKey: ordered key tokens
                                  <kbd className="s-key" key={j}>
                                    {formatShortcutKey(token)}
                                  </kbd>
                                ))}
                              </span>
                            ) : (
                              <span className="s-shortcut-off">
                                {t("settings.shortcuts.disabledBadge")}
                              </span>
                            )}
                          </button>
                          <button
                            type="button"
                            className="s-shortcut-action"
                            onClick={() => {
                              setRecordingId(null);
                              setConflictNotice(null);
                              if (isIndividuallyDisabled) {
                                resetShortcut(it.id);
                              } else {
                                setShortcutOverride(it.id, null);
                              }
                            }}
                            title={
                              isIndividuallyDisabled
                                ? t("settings.shortcuts.enableAction")
                                : t("settings.shortcuts.disableAction")
                            }
                            aria-label={`${
                              isIndividuallyDisabled
                                ? t("settings.shortcuts.enableAction")
                                : t("settings.shortcuts.disableAction")
                            }: ${t(it.labelKey)}`}
                          >
                            {isIndividuallyDisabled
                              ? t("settings.shortcuts.enableAction")
                              : t("settings.shortcuts.disableAction")}
                          </button>
                          {isCustomized && (
                            <button
                              type="button"
                              className="s-shortcut-action"
                              onClick={() => {
                                setRecordingId(null);
                                setConflictNotice(null);
                                resetShortcut(it.id);
                              }}
                              title={t("settings.shortcuts.resetOne")}
                              aria-label={`${t("settings.shortcuts.resetOne")}: ${t(it.labelKey)}`}
                            >
                              {t("settings.shortcuts.resetOne")}
                            </button>
                          )}
                        </>
                      ) : (
                        <span className="keys">
                          {(effective ?? it.keys).map((token, j) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: static ordered key tokens
                            <kbd className="s-key" key={j}>
                              {formatShortcutKey(token)}
                            </kbd>
                          ))}
                        </span>
                      )}
                    </div>
                  </div>
                  {conflictNotice?.id === it.id && (
                    <p className="s-shortcut-conflict" role="alert">
                      {t("settings.shortcuts.conflictBlocked", {
                        keys: conflictNotice.keys,
                        action: conflictNames,
                      })}
                    </p>
                  )}
                  {conflictNotice?.id !== it.id &&
                    rowConflictIds.length > 0 && (
                      <p className="s-shortcut-conflict" role="alert">
                        {t("settings.shortcuts.conflictActive", {
                          action: conflictNames,
                        })}
                      </p>
                    )}
                </div>
              );
            })}
          </div>
        </div>
      ))}
    </>
  );
}

/* ── notifications ───────────────────────────────────────── */
function NotificationsSection() {
  const { t } = useTranslation();
  return (
    <>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.notifications.system")}
        </h3>
        <SettingFlag
          settingKey="notify_enabled"
          fallback
          label={t("settings.notifications.allow")}
          desc={t("settings.notifications.allowDesc")}
        />
        <SettingFlag
          settingKey="notify_badge"
          fallback
          label={t("settings.notifications.badge")}
          desc={t("settings.notifications.badgeDesc")}
        />
        <SettingFlag
          settingKey="notify_sound"
          label={t("settings.notifications.sound")}
          desc={t("settings.notifications.soundDesc")}
        />
        <SettingFlag
          settingKey="notify_briefing"
          fallback
          label={t("settings.notifications.briefing")}
          desc={t("settings.notifications.briefingDesc")}
        />
      </div>
      <div className="settings-group">
        <h3 className="settings-group-title">
          {t("settings.notifications.dnd")}
        </h3>
        <SettingFlag
          settingKey="notify_dnd_night"
          label={t("settings.notifications.dndNight")}
          desc={t("settings.notifications.dndNightDesc")}
        />
      </div>
    </>
  );
}

/* ── advanced ────────────────────────────────────────────── */
function AdvancedSection({ onToast }: { onToast: (m: string) => void }) {
  return (
    <>
      <StorageGroup onToast={onToast} />
      <NetworkGroup onToast={onToast} />
      <CustomScriptsGroup />
      <DiagnosticExportSection onToast={onToast} />
      <DangerZone onToast={onToast} />
    </>
  );
}

/** Custom Scripts panel — master enable/disable toggle for local script execution. */
function CustomScriptsGroup() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const customScriptsSetting = usePersistedSetting<boolean>({
    settingKey: "custom_scripts_enabled",
    defaultValue: false,
    parse: (raw) => raw === "true" || raw === "1",
    serialize: (v) => (v ? "true" : "false"),
    afterSave: async () => {
      await qc.invalidateQueries({ queryKey: ["custom-scripts"] });
    },
  });

  return (
    <div className="settings-group">
      <h3 className="settings-group-title">
        {t("settings.advanced.customScriptsTitle")}
      </h3>
      <Row
        label={t("settings.advanced.customScriptsEnabled")}
        desc={t("settings.advanced.customScriptsEnabledDesc")}
      >
        <Toggle
          checked={customScriptsSetting.value}
          onChange={(v) => void customScriptsSetting.commit(v)}
        />
      </Row>
    </div>
  );
}

/** Storage panel — real database size, media cache, retention cleanup, vacuum. */
function StorageGroup({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const stats = useQuery({
    queryKey: ["storage-stats"],
    queryFn: api.storageStats,
  });
  const retentionSetting = usePersistedSetting<string>({
    settingKey: "retention_days",
    defaultValue: "forever",
    parse: (raw) => raw || "forever",
    serialize: (v) => v,
  });
  const mediaMaxSizeSetting = usePersistedSetting<string>({
    settingKey: "media_cache_max_size_mb",
    defaultValue: "200",
    parse: (raw) => String(clampSetting(raw, 200, 50, 2048)),
    serialize: (v) => v,
    afterSave: async () => {
      await api.pruneMediaCache();
      await qc.invalidateQueries({ queryKey: ["storage-stats"] });
    },
  });
  const mediaMaxAgeSetting = usePersistedSetting<string>({
    settingKey: "media_cache_max_age_days",
    defaultValue: "7",
    parse: (raw) => String(clampSetting(raw, 7, 1, 90)),
    serialize: (v) => v,
    afterSave: async () => {
      await api.pruneMediaCache();
      await qc.invalidateQueries({ queryKey: ["storage-stats"] });
    },
  });
  const prefetchSetting = usePersistedSetting<boolean>({
    settingKey: "prefetch_fulltext_enabled",
    defaultValue: true,
    parse: (raw) => raw !== "0",
    serialize: (v) => (v ? "1" : "0"),
  });
  const retention = retentionSetting.value;
  const autoMarkReadSetting = usePersistedSetting<string>({
    settingKey: "auto_mark_read_days",
    defaultValue: "off",
    parse: (raw) =>
      raw === "3" || raw === "7" || raw === "14" || raw === "30" ? raw : "off",
    serialize: (v) => v,
  });
  const autoMarkReadDays = autoMarkReadSetting.value;
  const [busy, setBusy] = useState(false);

  const cleanup = async () => {
    if (retention === "forever") {
      onToast(t("settings.advanced.cleanupForever"));
      return;
    }
    setBusy(true);
    try {
      const n = await api.cleanupArticles(Number(retention));
      await qc.invalidateQueries();
      onToast(
        n > 0
          ? t("settings.advanced.cleanupDone", { count: n })
          : t("settings.advanced.cleanupNone"),
      );
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };
  const clearCache = async () => {
    setBusy(true);
    try {
      const freed = await api.clearMediaCache();
      await qc.invalidateQueries({ queryKey: ["storage-stats"] });
      onToast(
        freed > 0
          ? t("settings.advanced.mediaCacheCleared", {
              size: formatBytes(freed),
            })
          : t("settings.advanced.mediaCacheEmpty"),
      );
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };
  const vacuum = async () => {
    setBusy(true);
    try {
      await api.vacuumDb();
      await qc.invalidateQueries({ queryKey: ["storage-stats"] });
      onToast(t("settings.advanced.vacuumDone"));
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const s = stats.data;
  const mediaBytes = s?.mediaCacheBytes ?? 0;
  const mediaFiles = s?.mediaCacheFiles ?? 0;
  return (
    <div className="settings-group">
      <h3 className="settings-group-title">{t("settings.advanced.storage")}</h3>
      <Row
        label={t("settings.advanced.dbUsage")}
        desc={
          s
            ? t("settings.advanced.dbUsageDesc", {
                articles: s.articleCount,
                feeds: s.feedCount,
              })
            : t("settings.advanced.calculating")
        }
      >
        <span className="s-value">{s ? formatBytes(s.dbBytes) : "—"}</span>
      </Row>
      <Row
        label={t("settings.advanced.retention")}
        desc={t("settings.advanced.retentionDesc")}
      >
        <Select
          value={retention}
          options={[
            { value: "30", label: t("settings.advanced.retention30") },
            { value: "90", label: t("settings.advanced.retention90") },
            { value: "180", label: t("settings.advanced.retention180") },
            {
              value: "forever",
              label: t("settings.advanced.retentionForever"),
            },
          ]}
          onChange={(v) => {
            void retentionSetting.commit(v);
          }}
        />
      </Row>
      <Row
        label={t("settings.advanced.autoMarkRead")}
        desc={t("settings.advanced.autoMarkReadDesc")}
      >
        <Select
          value={autoMarkReadDays}
          options={[
            { value: "off", label: t("settings.advanced.autoMarkReadOff") },
            {
              value: "3",
              label: t("settings.advanced.autoMarkReadDays", { days: 3 }),
            },
            {
              value: "7",
              label: t("settings.advanced.autoMarkReadDays", { days: 7 }),
            },
            {
              value: "14",
              label: t("settings.advanced.autoMarkReadDays", { days: 14 }),
            },
            {
              value: "30",
              label: t("settings.advanced.autoMarkReadDays", { days: 30 }),
            },
          ]}
          onChange={(v) => {
            void autoMarkReadSetting.commit(v);
          }}
        />
      </Row>
      <Row
        label={t("settings.advanced.cleanupNow")}
        desc={t("settings.advanced.cleanupNowDesc")}
      >
        <button
          type="button"
          className="s-btn"
          onClick={cleanup}
          disabled={busy}
        >
          {t("settings.advanced.cleanup")}
        </button>
      </Row>
      <Row
        label={t("settings.advanced.vacuum")}
        desc={t("settings.advanced.vacuumDesc")}
      >
        <button
          type="button"
          className="s-btn"
          onClick={vacuum}
          disabled={busy}
        >
          {t("settings.advanced.compress")}
        </button>
      </Row>
      <Row
        label={t("settings.advanced.mediaCacheUsage")}
        desc={
          s
            ? t("settings.advanced.mediaCacheUsageDesc", {
                count: mediaFiles,
              })
            : t("settings.advanced.calculating")
        }
      >
        <span className="s-value">{s ? formatBytes(mediaBytes) : "—"}</span>
      </Row>
      <Row
        label={t("settings.advanced.mediaCacheMaxSize")}
        desc={t("settings.advanced.mediaCacheMaxSizeDesc")}
      >
        <Select
          value={mediaMaxSizeSetting.value}
          options={[
            {
              value: "50",
              label: `50${t("settings.advanced.megabytesUnit")}`,
            },
            {
              value: "100",
              label: `100${t("settings.advanced.megabytesUnit")}`,
            },
            {
              value: "200",
              label: `200${t("settings.advanced.megabytesUnit")}`,
            },
            {
              value: "500",
              label: `500${t("settings.advanced.megabytesUnit")}`,
            },
            {
              value: "1024",
              label: `1024${t("settings.advanced.megabytesUnit")}`,
            },
          ]}
          onChange={(v) => {
            void mediaMaxSizeSetting.commit(v);
          }}
        />
      </Row>
      <Row
        label={t("settings.advanced.mediaCacheMaxAge")}
        desc={t("settings.advanced.mediaCacheMaxAgeDesc")}
      >
        <Select
          value={mediaMaxAgeSetting.value}
          options={[
            { value: "3", label: t("settings.advanced.mediaCacheAge3") },
            { value: "7", label: t("settings.advanced.mediaCacheAge7") },
            { value: "14", label: t("settings.advanced.mediaCacheAge14") },
            { value: "30", label: t("settings.advanced.mediaCacheAge30") },
          ]}
          onChange={(v) => {
            void mediaMaxAgeSetting.commit(v);
          }}
        />
      </Row>
      <Row
        label={t("settings.advanced.prefetchFulltext")}
        desc={t("settings.advanced.prefetchFulltextDesc")}
      >
        <Toggle
          checked={prefetchSetting.value}
          onChange={(v) => void prefetchSetting.commit(v)}
        />
      </Row>
      <Row
        label={t("settings.advanced.clearMediaCache")}
        desc={t("settings.advanced.clearMediaCacheDesc")}
      >
        <button
          type="button"
          className="s-btn"
          onClick={clearCache}
          disabled={busy}
        >
          {t("settings.advanced.clearMediaCacheBtn")}
        </button>
      </Row>
    </div>
  );
}

/** Network panel — proxy, fetch concurrency, request timeout. */
function NetworkGroup({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  const [proxy, setProxy] = useState("system");
  const [customProxy, setCustomProxy] = useState("");
  const concurrencySetting = usePersistedSetting<number>({
    settingKey: "net_concurrency",
    defaultValue: 6,
    parse: (raw) => clampSetting(raw, 6, 1, 16),
    serialize: (v) => String(v),
  });
  const timeoutSetting = usePersistedSetting<number>({
    settingKey: "net_timeout_sec",
    defaultValue: 30,
    parse: (raw) => clampSetting(raw, 30, 5, 120),
    serialize: (v) => String(v),
    afterSave: () => api.applyNetworkSettings(),
  });

  useEffect(() => {
    api
      .getSetting("net_proxy")
      .then((p) => {
        if (p === "system" || p === "none") setProxy(p);
        else if (p) {
          setProxy("custom");
          setCustomProxy(p);
        }
      })
      .catch(() => {});
  }, []);

  const saveProxy = (mode: string, custom: string) => {
    const value = mode === "custom" ? custom : mode;
    api
      .setSetting("net_proxy", value)
      .then(() => api.applyNetworkSettings())
      .then(() => onToast(t("settings.advanced.proxyApplied")))
      .catch((e) => reportError(e));
  };

  return (
    <div className="settings-group">
      <h3 className="settings-group-title">{t("settings.advanced.network")}</h3>
      <Row label={t("settings.advanced.proxy")}>
        <Select
          value={proxy}
          options={[
            { value: "system", label: t("settings.advanced.proxySystem") },
            { value: "none", label: t("settings.advanced.proxyNone") },
            { value: "custom", label: t("settings.advanced.proxyCustom") },
          ]}
          onChange={(v) => {
            setProxy(v);
            if (v !== "custom") saveProxy(v, "");
          }}
        />
      </Row>
      {proxy === "custom" && (
        <Row
          label={t("settings.advanced.proxyAddress")}
          desc={t("settings.advanced.proxyAddressDesc")}
        >
          <input
            className="s-text-input"
            {...NO_AUTOCORRECT}
            value={customProxy}
            placeholder="http://host:port"
            onChange={(e) => setCustomProxy(e.target.value)}
            onBlur={() => saveProxy("custom", customProxy)}
          />
        </Row>
      )}
      <Row
        label={t("settings.advanced.concurrency")}
        desc={t("settings.advanced.concurrencyDesc")}
      >
        <Slider
          value={concurrencySetting.value}
          min={1}
          max={16}
          onChange={concurrencySetting.setLocal}
          onCommit={(v) => void concurrencySetting.commit(v)}
        />
      </Row>
      <Row label={t("settings.advanced.timeout")}>
        <Slider
          value={timeoutSetting.value}
          min={5}
          max={120}
          step={5}
          unit={t("settings.advanced.secondsUnit")}
          onChange={timeoutSetting.setLocal}
          onCommit={(v) => void timeoutSetting.commit(v)}
        />
      </Row>
    </div>
  );
}

/** Danger zone — reset settings, wipe all local data. Each action is gated by
 *  a themed ConfirmDialog rather than the native, unstyled window.confirm. */
function DangerZone({ onToast }: { onToast: (m: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [confirming, setConfirming] = useState<null | "reset" | "clear">(null);

  const doReset = async () => {
    try {
      await api.resetSettings();
      for (const k of Object.keys(localStorage)) {
        if (
          k.startsWith("pref.") ||
          [
            // "accent" / "darkShade" are intentionally still cleared: they
            // remove any value persisted by older builds that exposed an
            // accent picker / dark-shade picker.
            // "theme" is the pre-6-theme key; still cleared so a reset wipes it
            // for migrated installs. "palette"/"mode" are the current keys.
            "palette",
            "mode",
            "theme",
            "accent",
            "darkShade",
            "density",
            "viewMode",
            "readerFont",
            "readerCustomFont",
            "useSerif",
            "readerSize",
            "readerLeading",
            "readerWidth",
            "readerParagraphGap",
            "readerLetterSpacing",
            "readerAlign",
            "customCss",
            "customCssEnabled",
            "collapsedFolders",
          ].includes(k)
        ) {
          localStorage.removeItem(k);
        }
      }
      onToast(t("settings.advanced.resetDone"));
      setTimeout(() => location.reload(), 900);
    } catch (e) {
      reportError(e);
    }
  };
  const doClear = async () => {
    try {
      await api.clearAllData();
      await qc.invalidateQueries();
      onToast(t("settings.advanced.clearDone"));
    } catch (e) {
      reportError(e);
    }
  };

  return (
    <div className="settings-group">
      <h3 className="settings-group-title">
        {t("settings.advanced.dangerZone")}
      </h3>
      <Row
        label={t("settings.advanced.resetSettings")}
        desc={t("settings.advanced.resetSettingsDesc")}
      >
        <button
          type="button"
          className="s-btn"
          onClick={() => setConfirming("reset")}
        >
          {t("settings.advanced.reset")}
        </button>
      </Row>
      <Row
        label={t("settings.advanced.clearData")}
        desc={t("settings.advanced.clearDataDesc")}
      >
        <button
          type="button"
          className="s-btn danger"
          onClick={() => setConfirming("clear")}
        >
          {t("settings.advanced.clear")}
        </button>
      </Row>
      {confirming === "reset" && (
        <ConfirmDialog
          title={t("settings.advanced.resetSettings")}
          message={t("settings.advanced.resetConfirm")}
          confirmLabel={t("settings.advanced.reset")}
          onConfirm={doReset}
          onClose={() => setConfirming(null)}
        />
      )}
      {confirming === "clear" && (
        <ConfirmDialog
          title={t("settings.advanced.clearData")}
          message={t("settings.advanced.clearConfirm")}
          confirmLabel={t("common.delete")}
          onConfirm={doClear}
          onClose={() => setConfirming(null)}
        />
      )}
    </div>
  );
}

/* ── filters ─────────────────────────────────────────────── */
function FiltersSection({
  feeds,
  onToast,
  onOpenIntegrations,
}: {
  feeds: Feed[];
  onToast: (m: string) => void;
  onOpenIntegrations: () => void;
}) {
  const { t, i18n } = useTranslation();
  const copy = useMemo(() => getRuleListCopy(i18n.language), [i18n.language]);
  const qc = useQueryClient();
  const rules = useQuery({ queryKey: ["rules"], queryFn: api.listRules });
  const integrationsRaw = useQuery({
    queryKey: ["setting", "integrations"],
    queryFn: () => api.getSetting("integrations"),
  });
  const webhooks = useMemo(
    () =>
      parseIntegrations(integrationsRaw.data ?? null).customs.filter(
        (c) => c.kind === "webhook",
      ),
    [integrationsRaw.data],
  );
  // `null` = not editing, "new" = blank add form, `{ mode: "clone", draft }` =
  // pre-filled add form cloned from an existing rule, a `Rule` = editing it.
  const [editing, setEditing] = useState<
    Rule | "new" | { mode: "clone"; draft: ClonedRuleDraft; key: number } | null
  >(null);
  const [confirmDeleteRule, setConfirmDeleteRule] = useState<Rule | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<RuleStatusFilter>("all");
  const [actionFilter, setActionFilter] = useState<RuleActionFilter>("all");
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const [importing, setImporting] = useState(false);
  const filterPillsId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cloneSeqRef = useRef(0);

  // Any rule change — save, enable/disable toggle, delete — invalidates the
  // reader's cached open-time action sets too: open-time actions (`translate`
  // …) are re-evaluated per article open, and the reader caches them per
  // article under ["ruleActions", id].
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["rules"] });
    qc.invalidateQueries({ queryKey: ["ruleActions"] });
  };
  // Saving a rule also backfills existing articles (star / read / skip / tag),
  // so refresh the article list, sidebar counts, tags and per-feed counts the
  // backfill touched — not just the rule list. The editor shows the
  // "saved"/"applied" toast itself, since only it knows how many articles were
  // affected.
  const afterSaved = () => {
    setEditing(null);
    refresh();
    qc.invalidateQueries({ queryKey: ["articles"] });
    qc.invalidateQueries({ queryKey: ["counts"] });
    qc.invalidateQueries({ queryKey: ["feeds"] });
    qc.invalidateQueries({ queryKey: ["tags"] });
  };
  const feedName = (id: number | null) =>
    id == null
      ? t("settings.filters.allFeeds")
      : (feeds.find((f) => f.id === id)?.title ??
        t("settings.filters.allFeeds"));

  const toggle = (r: Rule) =>
    api
      .updateRule(
        r.id,
        r.name,
        !r.enabled,
        r.feedId,
        r.conditions,
        r.action,
        r.rewrites,
        r.expiresAt,
        r.actionConfig,
      )
      .then(refresh)
      .catch((e) => reportError(e));

  const remove = (r: Rule) =>
    api
      .deleteRule(r.id)
      .then(() => {
        refresh();
        onToast(t("settings.filters.deleted"));
      })
      .catch((e) => reportError(e));

  const actionLabel = (r: Rule) => {
    const base = t(`settings.filters.action.${r.action}`);
    if (r.action === "tag" && r.actionConfig?.tagName) {
      return `${base} #${r.actionConfig.tagName}`;
    }
    if (r.action === "webhook" && r.actionConfig?.webhookId) {
      const wh = webhooks.find((w) => w.id === r.actionConfig?.webhookId);
      return wh ? `${base} (${wh.name})` : base;
    }
    return base;
  };

  const expiryLabel = (expiresAt: string | null) => {
    const rem = formatRuleRemaining(expiresAt);
    if (!rem) return null;
    if (rem.kind === "expired") {
      return { text: t("settings.filters.expired"), expired: true };
    }
    if (rem.kind === "days") {
      return {
        text: t("settings.filters.expiresInDays", { count: rem.count }),
        expired: false,
      };
    }
    if (rem.kind === "hours") {
      return {
        text: t("settings.filters.expiresInHours", { count: rem.count }),
        expired: false,
      };
    }
    return { text: t("settings.filters.expiresSoon"), expired: false };
  };

  // "标题 包含 … 且 作者 等于 … 或 标题 包含 …" — AND joins a group,
  // OR joins groups, mirroring the When-document's evaluation order.
  const summary = (r: Rule) =>
    [
      actionLabel(r),
      "·",
      r.conditions
        .map((g) =>
          g
            .map(
              (c) =>
                `${t(`settings.filters.field.${c.field}`)} ${t(
                  `settings.filters.operator.${c.operator}`,
                )} “${c.value}”`,
            )
            .join(` ${t("settings.filters.and")} `),
        )
        .join(` ${t("settings.filters.or")} `),
      "·",
      feedName(r.feedId),
    ].join(" ");

  const list = rules.data ?? [];
  const feedTitlesById = useMemo(() => {
    const map = new Map<number, string>();
    for (const f of feeds) map.set(f.id, f.title);
    return map;
  }, [feeds]);
  const webhookNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const w of webhooks) map.set(w.id, w.name);
    return map;
  }, [webhooks]);

  const filterCriteria = useMemo(
    () => ({ query: searchQuery, status: statusFilter, action: actionFilter }),
    [searchQuery, statusFilter, actionFilter],
  );
  const filtersActive = hasActiveRuleFilters(filterCriteria);
  const activePillFilterCount =
    (statusFilter !== "all" ? 1 : 0) + (actionFilter !== "all" ? 1 : 0);
  const filteredList = useMemo(
    () =>
      filterRules(list, filterCriteria, {
        feedTitlesById,
        webhookNamesById,
      }),
    [list, filterCriteria, feedTitlesById, webhookNamesById],
  );

  const isCreating =
    editing === "new" ||
    (editing !== null && typeof editing === "object" && "mode" in editing);

  const resetFilters = () => {
    setSearchQuery("");
    setStatusFilter("all");
    setActionFilter("all");
  };

  const handleClone = (r: Rule) => {
    cloneSeqRef.current += 1;
    setEditing({
      mode: "clone",
      key: cloneSeqRef.current,
      draft: buildClonedRuleDraft(
        r,
        copy.cloneSuffix,
        t("settings.filters.untitled"),
      ),
    });
  };

  const handleExport = () => {
    if (list.length === 0) return;
    const json = serializeRulesBackup(list, feeds);
    const blob = new Blob([json], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = RULE_BACKUP_FILENAME;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    onToast(copy.exportSuccess(list.length));
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || importing) return;
    setImporting(true);
    try {
      const text = await file.text();
      const parsed = parseRulesBackup(text, feeds);
      if (!parsed.ok) {
        if (parsed.errorKind === "invalid_json") {
          onToast(copy.importErrorInvalidJson);
        } else if (parsed.errorKind === "invalid_format") {
          onToast(copy.importErrorInvalidFormat);
        } else if (parsed.errorKind === "unsupported_version") {
          onToast(copy.importErrorUnsupportedVersion);
        } else {
          onToast(copy.importErrorEmpty);
        }
        return;
      }
      if (parsed.valid.length === 0) {
        onToast(copy.importAllSkipped(parsed.skipped));
        return;
      }
      // Import creates each rule without triggering destructive historical
      // backfill (especially important for `skip` rules).
      let imported = 0;
      let skipped = parsed.skipped;
      for (const item of parsed.valid) {
        try {
          const ruleId = await api.createRule(
            item.name,
            item.feedId,
            item.conditions,
            item.action,
            item.rewrites,
            item.expiresAt,
            item.actionConfig,
          );
          if (!item.enabled) {
            await api.updateRule(
              ruleId,
              item.name,
              false,
              item.feedId,
              item.conditions,
              item.action,
              item.rewrites,
              item.expiresAt,
              item.actionConfig,
            );
          }
          imported += 1;
        } catch {
          skipped += 1;
        }
      }
      refresh();
      if (imported > 0) {
        onToast(copy.importSuccess(imported, skipped));
      } else {
        onToast(copy.importAllSkipped(skipped));
      }
    } catch (err) {
      reportError(err);
    } finally {
      setImporting(false);
    }
  };

  const statusPills: { value: RuleStatusFilter; label: string }[] = [
    { value: "all", label: copy.statusAll },
    { value: "enabled", label: copy.statusEnabled },
    { value: "disabled", label: copy.statusDisabled },
    { value: "expired", label: copy.statusExpired },
  ];

  const actionPills: { value: RuleActionFilter; label: string }[] = [
    { value: "all", label: copy.actionAll },
    { value: "skip", label: copy.actionSkip },
    { value: "read", label: copy.actionRead },
    { value: "star", label: copy.actionStar },
    { value: "tag", label: copy.actionTag },
    { value: "rewrite", label: copy.actionRewrite },
    { value: "auto", label: copy.actionAuto },
  ];

  return (
    <>
      <div className="settings-group u-mb-4">
        <h3 className="settings-group-title">{t("settings.filters.title")}</h3>
        <p className="settings-group-desc">{t("settings.filters.intro")}</p>
        <div className="rules-header-actions">
          {!isCreating && (
            <button
              type="button"
              className="s-btn primary"
              onClick={() => setEditing("new")}
            >
              <Icon name="plus" size={12} /> {t("settings.filters.newRule")}
            </button>
          )}
          {list.length > 0 && (
            <button type="button" className="s-btn" onClick={handleExport}>
              <Icon name="download" size={12} /> {copy.exportRules}
            </button>
          )}
          <button
            type="button"
            className="s-btn"
            disabled={importing}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="share" size={12} />{" "}
            {importing ? copy.importingRules : copy.importRules}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            className="rules-file-input"
            aria-label={copy.importFileInputAria}
            onChange={(ev) => void handleImportFile(ev)}
          />
        </div>
      </div>

      {isCreating && (
        <RuleEditor
          key={
            editing !== "new" &&
            editing !== null &&
            typeof editing === "object" &&
            "mode" in editing
              ? `clone-${editing.key}`
              : "new"
          }
          rule={null}
          initialDraft={
            editing !== "new" &&
            editing !== null &&
            typeof editing === "object" &&
            "mode" in editing
              ? editing.draft
              : null
          }
          feeds={feeds}
          onCancel={() => setEditing(null)}
          onSaved={afterSaved}
          onToast={onToast}
          onOpenIntegrations={onOpenIntegrations}
        />
      )}

      {list.length >= 1 && (
        <div className="rules-toolbar">
          <div className="rules-toolbar-top">
            <div className="rules-search-wrap">
              <span className="rules-search-icon" aria-hidden="true">
                <Icon name="search" size={13} />
              </span>
              <input
                type="search"
                className="rules-search-input"
                aria-label={copy.searchAria}
                placeholder={copy.searchPlaceholder}
                {...NO_AUTOCORRECT}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery !== "" && (
                <button
                  type="button"
                  className="rules-search-clear"
                  aria-label={copy.clearSearchAria}
                  title={copy.clearSearchAria}
                  onClick={() => setSearchQuery("")}
                >
                  <Icon name="x" size={12} />
                </button>
              )}
            </div>
            <button
              type="button"
              className={`rules-filter-toggle${filtersExpanded || activePillFilterCount > 0 ? " is-active" : ""}`}
              aria-expanded={filtersExpanded}
              aria-controls={filterPillsId}
              onClick={() => setFiltersExpanded((prev) => !prev)}
            >
              <Icon name="filter" size={12} />
              <span>{copy.toggleFilters}</span>
              {activePillFilterCount > 0 && (
                <span className="rules-filter-badge">
                  {activePillFilterCount}
                </span>
              )}
              <Icon
                name="chevron-down"
                size={11}
                className={`rules-filter-chevron${filtersExpanded ? " is-open" : ""}`}
              />
            </button>
            <div className="rules-toolbar-meta">
              <span>{copy.matchCount(filteredList.length, list.length)}</span>
              {filtersActive && (
                <button
                  type="button"
                  className="rules-reset-btn"
                  onClick={resetFilters}
                >
                  {copy.resetFilters}
                </button>
              )}
            </div>
          </div>

          {filtersExpanded && (
            <div id={filterPillsId} className="rules-pills-rows">
              {/* biome-ignore lint/a11y/useSemanticElements: compact pill filter group */}
              <div
                className="rules-pill-group"
                role="group"
                aria-label={copy.statusGroupAria}
              >
                {statusPills.map((pill) => (
                  <button
                    key={pill.value}
                    type="button"
                    className={`rules-pill ${statusFilter === pill.value ? "is-active" : ""}`}
                    aria-pressed={statusFilter === pill.value}
                    onClick={() => setStatusFilter(pill.value)}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>
              {/* biome-ignore lint/a11y/useSemanticElements: compact pill filter group */}
              <div
                className="rules-pill-group"
                role="group"
                aria-label={copy.actionGroupAria}
              >
                {actionPills.map((pill) => (
                  <button
                    key={pill.value}
                    type="button"
                    className={`rules-pill ${actionFilter === pill.value ? "is-active" : ""}`}
                    aria-pressed={actionFilter === pill.value}
                    onClick={() => setActionFilter(pill.value)}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="settings-group">
        {list.length === 0 && !isCreating && (
          <div className="u-empty-note">{t("settings.filters.empty")}</div>
        )}
        {list.length > 0 && filteredList.length === 0 && (
          <div className="u-empty-note">
            <span>{copy.filteredEmpty}</span>{" "}
            <button
              type="button"
              className="rules-reset-btn"
              onClick={resetFilters}
            >
              {copy.resetFilters}
            </button>
          </div>
        )}
        {filteredList.map((r) => {
          if (
            editing !== null &&
            editing !== "new" &&
            typeof editing === "object" &&
            !("mode" in editing) &&
            editing.id === r.id
          ) {
            return (
              <RuleEditor
                key={r.id}
                rule={r}
                feeds={feeds}
                onCancel={() => setEditing(null)}
                onSaved={afterSaved}
                onToast={onToast}
                onOpenIntegrations={onOpenIntegrations}
              />
            );
          }
          const exp = expiryLabel(r.expiresAt);
          return (
            <div className="rule-row" key={r.id}>
              <Toggle
                checked={r.enabled}
                aria-label={r.name || t("settings.filters.untitled")}
                onChange={() => toggle(r)}
              />
              <div
                className="rule-text"
                style={{ opacity: r.enabled && !exp?.expired ? 1 : 0.5 }}
              >
                <div className="rule-name">
                  <span>{r.name || t("settings.filters.untitled")}</span>
                  {exp && (
                    <span
                      className={`rule-expiry-badge ${exp.expired ? "expired" : ""}`}
                    >
                      <Icon name="clock" size={10} />
                      {exp.text}
                    </span>
                  )}
                </div>
                <div className="rule-summary">{summary(r)}</div>
              </div>
              <div className="actions">
                <button
                  type="button"
                  className="icon-btn"
                  title={copy.cloneRule}
                  aria-label={copy.cloneRule}
                  onClick={() => handleClone(r)}
                >
                  <Icon name="copy" size={13} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title={t("common.edit")}
                  aria-label={t("common.edit")}
                  onClick={() => setEditing(r)}
                >
                  <Icon name="settings" size={13} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title={t("common.delete")}
                  aria-label={t("common.delete")}
                  onClick={() => setConfirmDeleteRule(r)}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {confirmDeleteRule && (
        <ConfirmDialog
          title={t("common.delete")}
          message={confirmDeleteRule.name || t("settings.filters.untitled")}
          confirmLabel={t("common.delete")}
          onConfirm={() => void remove(confirmDeleteRule)}
          onClose={() => setConfirmDeleteRule(null)}
        />
      )}
    </>
  );
}

function RuleEditor({
  rule,
  initialDraft,
  feeds,
  onCancel,
  onSaved,
  onToast,
  onOpenIntegrations,
}: {
  rule: Rule | null;
  initialDraft?: ClonedRuleDraft | null;
  feeds: Feed[];
  onCancel: () => void;
  onSaved: () => void;
  onToast: (m: string) => void;
  onOpenIntegrations?: () => void;
}) {
  const { t } = useTranslation();
  const seed = rule ?? initialDraft ?? null;
  const [name, setName] = useState(seed?.name ?? "");
  // The When-document. A new rule starts with one empty condition; editing or
  // cloning keeps the stored groups (cloned so cancelling can't mutate cache).
  const [groups, setGroups] = useState<RuleCondition[][]>(
    seed?.conditions.length
      ? seed.conditions.map((g) => g.map((c) => ({ ...c })))
      : [[{ field: "title", operator: "contains", value: "" }]],
  );
  const [action, setAction] = useState<RuleAction>(seed?.action ?? "skip");
  const [rewrites, setRewrites] = useState<RuleRewrite[]>(
    seed?.action === "rewrite" && seed.rewrites.length
      ? seed.rewrites.map((r) => ({ ...r }))
      : [{ from: "", to: "" }],
  );
  const [scope, setScope] = useState(
    seed?.feedId == null ? "" : String(seed.feedId),
  );
  const [duration, setDuration] = useState<RuleDurationPreset | "keep">(
    rule?.expiresAt ? "keep" : "forever",
  );
  const [tagName, setTagName] = useState(seed?.actionConfig?.tagName ?? "");
  const [webhookId, setWebhookId] = useState(
    seed?.actionConfig?.webhookId ?? "",
  );
  const tagsQuery = useQuery({
    queryKey: ["tags"],
    queryFn: api.listTags,
    enabled: action === "tag",
  });
  const integrationsQuery = useQuery({
    queryKey: ["setting", "integrations"],
    queryFn: () => api.getSetting("integrations"),
    enabled: action === "webhook",
  });
  const webhookOptions = useMemo(
    () =>
      parseIntegrations(integrationsQuery.data ?? null).customs.filter(
        (c) => c.kind === "webhook",
      ),
    [integrationsQuery.data],
  );
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<RulePreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  // Set when the dry-run fails server-side (typically an uncompilable regex
  // — validation is authoritative on the backend, since JS `RegExp` and Rust
  // `regex` disagree on inline flags). Shown as its own state, not as a
  // "matches 0" that would read as a clean count.
  const [previewInvalid, setPreviewInvalid] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // When a `skip` rule would delete existing matches, hold that count here to
  // pop a confirmation before the destructive backfill runs.
  const [pendingDelete, setPendingDelete] = useState<number | null>(null);

  const newCondition = (): RuleCondition => ({
    field: "title",
    operator: "contains",
    value: "",
  });
  const patchCond = (gi: number, ci: number, patch: Partial<RuleCondition>) =>
    setGroups((gs) =>
      gs.map((g, i) =>
        i !== gi ? g : g.map((c, j) => (j !== ci ? c : { ...c, ...patch })),
      ),
    );
  const addCond = (gi: number) =>
    setGroups((gs) =>
      gs.map((g, i) => (i !== gi ? g : [...g, newCondition()])),
    );
  const removeCond = (gi: number, ci: number) =>
    setGroups((gs) => {
      const next = gs
        .map((g, i) => (i !== gi ? g : g.filter((_, j) => j !== ci)))
        .filter((g) => g.length > 0);
      // Never render an empty When-document.
      return next.length > 0 ? next : [[newCondition()]];
    });
  const addGroup = () => setGroups((gs) => [...gs, [newCondition()]]);
  const patchRewrite = (i: number, patch: Partial<RuleRewrite>) =>
    setRewrites((rs) => rs.map((r, j) => (j !== i ? r : { ...r, ...patch })));

  // The draft is sent as-typed — trimming would change what the rule means
  // (a regex pattern `"foo "` must not become `"foo"`: that starts matching
  // "foobar"). A draft is complete when every condition carries a non-blank
  // value (whitespace-only needles are rejected server-side); regex syntax
  // is validated server-side too — JS `RegExp` and Rust `regex` disagree on
  // inline flags like `(?i)`, so a client check would false-red valid
  // patterns.
  const draft: RuleCondition[][] = groups;
  const draftComplete =
    draft.flat().length > 0 && draft.flat().every((c) => c.value.trim() !== "");
  const rewritesComplete =
    action !== "rewrite" || rewrites.every((r) => r.from.trim() !== "");

  // Debounced dry-run: count matching stored articles as the draft changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pre-existing hook dependency list preserved during Biome adoption
  useEffect(() => {
    if (!draftComplete) {
      setPreview(null);
      setPreviewInvalid(false);
      setPreviewError(null);
      setPreviewing(false);
      return;
    }
    setPreviewing(true);
    const feedId = scope === "" ? null : Number(scope);
    // `cancelled` guards against a stale response: a request started before
    // the draft changed could otherwise resolve last and overwrite the
    // preview for the current draft.
    let cancelled = false;
    const handle = window.setTimeout(() => {
      api
        .previewRule(feedId, draft)
        .then((r) => {
          if (cancelled) return;
          setPreview(r);
          setPreviewInvalid(false);
          setPreviewError(null);
        })
        .catch((e) => {
          if (cancelled) return;
          setPreview(null);
          setPreviewInvalid(true);
          setPreviewError(errorText(e));
        })
        .finally(() => !cancelled && setPreviewing(false));
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(handle);
    };
    // `draft` is re-created on every keystroke — exactly when the preview
    // should re-run.
  }, [draftComplete, JSON.stringify(draft), scope]);

  // A rule backfills the existing backlog only when it's active: new rules
  // start enabled, and an existing rule keeps its current enabled state (the
  // editor has no enabled toggle — that lives in the rule list).
  const willApply = rule ? rule.enabled : true;

  // Save the rule, then backfill the existing articles it matches. Split out
  // from `save` so the `skip` confirmation can resume here after the user agrees.
  const nextExpiresAt =
    duration === "keep"
      ? (rule?.expiresAt ?? null)
      : computeExpiresAt(duration);
  const nextActionConfig: RuleActionConfig | null =
    action === "tag"
      ? { tagName: tagName.trim() }
      : action === "webhook"
        ? { webhookId }
        : null;
  const shouldBackfill =
    willApply &&
    !isRuleExpired(nextExpiresAt) &&
    action !== "notify" &&
    action !== "webhook" &&
    !RULE_OPEN_ACTIONS.includes(action as RuleOpenAction);

  const persist = async () => {
    setBusy(true);
    const feedId = scope === "" ? null : Number(scope);
    const pairs = action === "rewrite" ? rewrites : [];
    try {
      if (rule) {
        await api.updateRule(
          rule.id,
          name,
          rule.enabled,
          feedId,
          draft,
          action,
          pairs,
          nextExpiresAt,
          nextActionConfig,
        );
      } else {
        await api.createRule(
          name,
          feedId,
          draft,
          action,
          pairs,
          nextExpiresAt,
          nextActionConfig,
        );
      }
      const applied = shouldBackfill
        ? await api.applyRuleToExisting(
            feedId,
            draft,
            action,
            pairs,
            nextActionConfig,
          )
        : 0;
      onToast(
        applied > 0
          ? t("settings.filters.appliedExisting", { count: applied })
          : t("settings.filters.saved"),
      );
      onSaved();
    } catch (e) {
      reportError(e);
      setBusy(false);
    }
  };

  const save = async () => {
    if (!draftComplete) {
      onToast(t("settings.filters.needCondition"));
      return;
    }
    if (!rewritesComplete) {
      onToast(t("settings.filters.needRewrite"));
      return;
    }
    if (action === "tag" && tagName.trim() === "") {
      onToast(t("settings.filters.needTag"));
      return;
    }
    if (action === "webhook" && webhookId.trim() === "") {
      onToast(t("settings.filters.needWebhook"));
      return;
    }
    // `skip` deletes the existing articles it matches — confirm first, showing
    // the exact count fetched fresh (not the debounced preview, which may lag).
    if (shouldBackfill && action === "skip") {
      setBusy(true);
      const feedId = scope === "" ? null : Number(scope);
      try {
        const p = await api.previewRule(feedId, draft);
        if (p.count > 0) {
          setPendingDelete(p.count);
          return;
        }
      } catch (e) {
        // Never fall through to the destructive backfill when we couldn't
        // confirm how many articles it would delete.
        reportError(e);
        return;
      } finally {
        setBusy(false);
      }
    }
    await persist();
  };

  return (
    <div className="rule-card">
      <input
        className="rule-input"
        aria-label={t("settings.filters.namePlaceholder")}
        {...NO_AUTOCORRECT}
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder={t("settings.filters.namePlaceholder")}
      />
      <div className="rule-when">
        <div className="rule-when-title">{t("settings.filters.whenLabel")}</div>
        {groups.map((group, gi) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
          <div key={gi}>
            {gi > 0 && (
              <div className="rule-group-op">{t("settings.filters.or")}</div>
            )}
            <div className="rule-group">
              {group.map((c, ci) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
                <div key={`${gi}-${ci}`}>
                  {ci > 0 && (
                    <div className="rule-cond-op">
                      {t("settings.filters.and")}
                    </div>
                  )}
                  <div className="rule-cond-row">
                    <Select
                      aria-label={t("settings.filters.conditionFieldLabel")}
                      value={c.field}
                      onChange={(v) =>
                        patchCond(gi, ci, { field: v as RuleField })
                      }
                      options={RULE_FIELDS.map((f) => ({
                        value: f,
                        label: t(`settings.filters.field.${f}`),
                      }))}
                    />
                    <Select
                      aria-label={t("settings.filters.conditionOperatorLabel")}
                      value={c.operator}
                      onChange={(v) =>
                        patchCond(gi, ci, { operator: v as RuleOperator })
                      }
                      options={RULE_OPERATORS.map((o) => ({
                        value: o,
                        label: t(`settings.filters.operator.${o}`),
                      }))}
                    />
                    <input
                      className="rule-input rule-cond-value"
                      aria-label={
                        c.operator === "regex"
                          ? t("settings.filters.regexPlaceholder")
                          : t("settings.filters.valuePlaceholder")
                      }
                      {...NO_AUTOCORRECT}
                      value={c.value}
                      onChange={(e) =>
                        patchCond(gi, ci, { value: e.target.value })
                      }
                      placeholder={
                        c.operator === "regex"
                          ? t("settings.filters.regexPlaceholder")
                          : t("settings.filters.valuePlaceholder")
                      }
                    />
                    <button
                      type="button"
                      className="icon-btn"
                      title={t("common.delete")}
                      disabled={groups.length === 1 && group.length === 1}
                      onClick={() => removeCond(gi, ci)}
                    >
                      <Icon name="trash" size={13} />
                    </button>
                  </div>
                </div>
              ))}
              <button
                type="button"
                className="rule-add"
                onClick={() => addCond(gi)}
              >
                <Icon name="plus" size={11} />{" "}
                {t("settings.filters.addCondition")}
              </button>
            </div>
          </div>
        ))}
        <button type="button" className="rule-add" onClick={addGroup}>
          <Icon name="plus" size={11} /> {t("settings.filters.addGroup")}
        </button>
      </div>
      <div className="rule-fields">
        {/* biome-ignore lint/a11y/noLabelWithoutControl: pre-existing accessibility pattern preserved during Biome adoption */}
        <label>
          {t("settings.filters.thenLabel")}
          <Select
            value={action}
            onChange={(v) => setAction(v as RuleAction)}
            options={RULE_ACTIONS.map((a) => ({
              value: a,
              label: t(`settings.filters.action.${a}`),
            }))}
          />
        </label>
        {/* biome-ignore lint/a11y/noLabelWithoutControl: pre-existing accessibility pattern preserved during Biome adoption */}
        <label>
          {t("settings.filters.scopeLabel")}
          <Select
            value={scope}
            onChange={setScope}
            options={[
              { value: "", label: t("settings.filters.allFeeds") },
              ...feeds.map((f) => ({ value: String(f.id), label: f.title })),
            ]}
          />
        </label>
        {/* biome-ignore lint/a11y/noLabelWithoutControl: pre-existing accessibility pattern preserved during Biome adoption */}
        <label>
          {t("settings.filters.durationLabel")}
          <Select
            value={duration}
            onChange={(v) => setDuration(v as RuleDurationPreset | "keep")}
            options={[
              ...(rule?.expiresAt
                ? [
                    {
                      value: "keep",
                      label: t("settings.filters.duration.keep"),
                    },
                  ]
                : []),
              {
                value: "forever",
                label: t("settings.filters.duration.forever"),
              },
              { value: "1d", label: t("settings.filters.duration.1d") },
              { value: "1w", label: t("settings.filters.duration.1w") },
              { value: "1m", label: t("settings.filters.duration.1m") },
            ]}
          />
        </label>
      </div>
      {action === "tag" && (
        <div className="rule-action-config">
          <label>
            {t("settings.filters.tagLabel")}
            <input
              className="rule-input"
              list="papr-rule-tag-suggestions"
              {...NO_AUTOCORRECT}
              value={tagName}
              onChange={(e) => setTagName(e.target.value)}
              placeholder={t("settings.filters.tagPlaceholder")}
            />
          </label>
          <datalist id="papr-rule-tag-suggestions">
            {(tagsQuery.data ?? []).map((tag) => (
              <option key={tag.id} value={tag.name} />
            ))}
          </datalist>
        </div>
      )}
      {action === "webhook" && (
        <div className="rule-action-config">
          {webhookOptions.length > 0 ? (
            /* biome-ignore lint/a11y/noLabelWithoutControl: custom Select control */
            <label>
              {t("settings.filters.webhookLabel")}
              <Select
                value={webhookId}
                onChange={setWebhookId}
                options={[
                  {
                    value: "",
                    label: t("settings.filters.webhookPlaceholder"),
                  },
                  ...webhookOptions.map((w) => ({
                    value: w.id,
                    label: w.name,
                  })),
                ]}
              />
            </label>
          ) : (
            <div className="rule-webhook-empty">
              <p className="rule-rewrites-hint">
                {t("settings.filters.webhookEmptyHint")}
              </p>
              {onOpenIntegrations && (
                <button
                  type="button"
                  className="s-btn"
                  onClick={onOpenIntegrations}
                >
                  {t("settings.filters.configureWebhookInIntegrations")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {action === "notify" && (
        <p className="rule-rewrites-hint">{t("settings.filters.notifyHint")}</p>
      )}
      {RULE_OPEN_ACTIONS.includes(action as RuleOpenAction) && (
        <p className="rule-rewrites-hint">
          {t("settings.filters.openActionsHint")}
        </p>
      )}
      {action === "rewrite" && (
        <div className="rule-rewrites">
          <div className="rule-when-title">
            {t("settings.filters.rewritesTitle")}
          </div>
          {rewrites.map((r, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
            <div className="rule-rewrite-row" key={i}>
              <input
                className="rule-input"
                aria-label={t("settings.filters.rewriteFrom")}
                {...NO_AUTOCORRECT}
                value={r.from}
                onChange={(e) => patchRewrite(i, { from: e.target.value })}
                placeholder={t("settings.filters.rewriteFrom")}
              />
              <span className="rule-rewrite-arrow">→</span>
              <input
                className="rule-input"
                aria-label={t("settings.filters.rewriteTo")}
                {...NO_AUTOCORRECT}
                value={r.to}
                onChange={(e) => patchRewrite(i, { to: e.target.value })}
                placeholder={t("settings.filters.rewriteTo")}
              />
              <button
                type="button"
                className="icon-btn"
                title={t("common.delete")}
                disabled={rewrites.length === 1}
                onClick={() =>
                  setRewrites((rs) =>
                    rs.length > 1 ? rs.filter((_, j) => j !== i) : rs,
                  )
                }
              >
                <Icon name="trash" size={13} />
              </button>
            </div>
          ))}
          <button
            type="button"
            className="rule-add"
            onClick={() => setRewrites((rs) => [...rs, { from: "", to: "" }])}
          >
            <Icon name="plus" size={11} /> {t("settings.filters.addRewrite")}
          </button>
          <p className="rule-rewrites-hint">
            {t("settings.filters.rewritesHint")}
          </p>
        </div>
      )}
      {draftComplete && (
        <div className="rule-preview">
          <span className="rule-preview-count">
            {previewing
              ? t("settings.filters.preview.checking")
              : previewInvalid
                ? previewError
                  ? `${t("settings.filters.preview.invalid")}: ${previewError}`
                  : t("settings.filters.preview.invalid")
                : t("settings.filters.preview.count", {
                    count: preview?.count ?? 0,
                  })}
          </span>
          {preview && preview.samples.length > 0 && (
            <ul className="rule-preview-samples">
              {preview.samples.map((s, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: pre-existing static/ordered list key preserved during Biome adoption
                <li key={i}>{s}</li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div className="rule-card-actions">
        <button
          type="button"
          className="s-btn"
          onClick={onCancel}
          disabled={busy}
        >
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="s-btn primary"
          onClick={save}
          disabled={busy}
        >
          {t("common.save")}
        </button>
      </div>
      {pendingDelete != null && (
        <ConfirmDialog
          title={t("settings.filters.confirmSkipTitle")}
          message={t("settings.filters.confirmSkipMessage", {
            count: pendingDelete,
          })}
          confirmLabel={t("settings.filters.confirmSkipConfirm")}
          onConfirm={persist}
          onClose={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}

/* ── about ───────────────────────────────────────────────── */
function AboutSection() {
  const { t } = useTranslation();
  const version = useAppVersion();
  const [checking, setChecking] = useState(false);
  const onCheck = async () => {
    setChecking(true);
    try {
      await checkForUpdates({ silent: false });
    } finally {
      setChecking(false);
    }
  };
  return (
    <div className="s-about">
      <div className="mark">
        <Icon name="papr" size={34} color="var(--on-accent)" />
      </div>
      <h1 className="app-name">Papr</h1>
      <p className="tagline">{t("settings.about.tagline")}</p>
      <div className="version">Version{version && ` ${version}`}</div>
      <button
        type="button"
        className="s-btn about-update"
        onClick={onCheck}
        disabled={checking}
      >
        {checking ? t("update.checking") : t("update.checkButton")}
      </button>
      <p className="credits">
        {t("settings.about.creditsFonts")}
        <br />
        {t("settings.about.creditsRender")}
        <br />
        {t("settings.about.creditsThanks")}
      </p>
    </div>
  );
}
