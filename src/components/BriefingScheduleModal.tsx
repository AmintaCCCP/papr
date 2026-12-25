import { useEffect, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useBackdropClose } from "../hooks/useBackdropClose";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { registerOverlayEscape } from "../lib/overlay";
import { SETTINGS_OPEN_EVENT } from "../lib/settingsNav";
import BriefingSchedulesPanel from "./BriefingSchedulesPanel";
import Icon from "./Icon";

export interface BriefingScheduleModalProps {
  defaultDays?: number;
  defaultScopeKey?: string;
  onClose: () => void;
}

export default function BriefingScheduleModal({
  defaultDays = 1,
  defaultScopeKey = "unread",
  onClose,
}: BriefingScheduleModalProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef);
  const backdropProps = useBackdropClose(onClose);

  useEffect(() => registerOverlayEscape(onClose), [onClose]);

  useEffect(() => {
    const handleSettingsOpen = () => onClose();
    window.addEventListener(SETTINGS_OPEN_EVENT, handleSettingsOpen);
    return () => {
      window.removeEventListener(SETTINGS_OPEN_EVENT, handleSettingsOpen);
    };
  }, [onClose]);

  return (
    <div
      className="settings-backdrop"
      data-papr-overlay="modal"
      {...backdropProps}
    >
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: mirrors QuotePosterModal and FeedHealthDialog modal pattern */}
      <div
        className="settings-window briefing-schedule-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="briefing-schedule-modal-head">
          <div className="briefing-schedule-modal-heading">
            <h2 id={titleId} className="briefing-schedule-modal-title">
              {t("briefing.schedule.title")}
            </h2>
            <p className="briefing-schedule-modal-sub">
              {t("briefing.schedule.subtitle")}
            </p>
          </div>
          <button
            type="button"
            className="icon-btn-sm briefing-schedule-modal-close"
            onClick={onClose}
            aria-label={t("common.close")}
            title={t("common.close")}
          >
            <Icon name="x" size={14} />
          </button>
        </div>

        <div className="briefing-schedule-modal-body">
          <BriefingSchedulesPanel
            defaultDays={defaultDays}
            defaultScopeKey={defaultScopeKey}
            hideHeader
          />
        </div>
      </div>
    </div>
  );
}
