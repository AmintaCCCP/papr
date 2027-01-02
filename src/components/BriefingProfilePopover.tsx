import { useEffect, useId, useRef, useState } from "react";
import {
  BRIEFING_PROFILE_IDS,
  type BriefingProfileId,
  countFocusChars,
  MAX_FOCUS_INSTRUCTION_CHARS,
} from "../lib/briefingProfiles";
import { getBriefingProfilesCopy } from "../lib/briefingProfilesI18n";
import Icon from "./Icon";
import "./BriefingProfilePopover.css";

export interface BriefingProfilePopoverProps {
  profile: BriefingProfileId;
  focusInstruction: string;
  locale: string;
  disabled?: boolean;
  onProfileChange: (profile: BriefingProfileId) => void;
  onFocusInstructionChange: (value: string) => void;
  onCommit?: (profile: BriefingProfileId, focusInstruction: string) => void;
}

export function BriefingProfilePopover({
  profile,
  focusInstruction,
  locale,
  disabled = false,
  onProfileChange,
  onFocusInstructionChange,
  onCommit,
}: BriefingProfilePopoverProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const focusInputId = useId();
  const popoverId = useId();
  const copy = getBriefingProfilesCopy(locale);

  const trimmedFocus = focusInstruction.trim();
  const charCount = countFocusChars(focusInstruction);
  const activeMeta = copy.profiles[profile] ?? copy.profiles.default;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const handleSelectProfile = (next: BriefingProfileId) => {
    onProfileChange(next);
    onCommit?.(next, focusInstruction);
  };

  const handleClearFocus = () => {
    onFocusInstructionChange("");
    onCommit?.(profile, "");
  };

  return (
    <div className="briefing-profile-wrap" ref={rootRef}>
      <button
        type="button"
        className={`s-btn briefing-profile-trigger${open ? " active" : ""}${
          profile !== "default" || trimmedFocus ? " has-custom" : ""
        }`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        aria-label={copy.triggerAriaLabel}
        title={
          trimmedFocus
            ? `${activeMeta.label} · ${trimmedFocus}`
            : activeMeta.label
        }
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="layers" size={13} />
        <span className="briefing-profile-trigger-label">
          {activeMeta.shortLabel}
        </span>
        {trimmedFocus && (
          <span
            className="briefing-profile-focus-dot"
            title={copy.focusActiveDotTitle}
            aria-hidden="true"
          />
        )}
        <Icon name="chevron-down" size={11} />
      </button>

      {open && (
        <div
          id={popoverId}
          className="briefing-profile-popover"
          role="dialog"
          aria-label={copy.popoverTitle}
        >
          <div className="briefing-profile-popover-head">
            <span className="briefing-profile-popover-title">
              {copy.popoverTitle}
            </span>
          </div>

          <div className="briefing-profile-options">
            {BRIEFING_PROFILE_IDS.map((id) => {
              const item = copy.profiles[id];
              const selected = profile === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={selected}
                  className={`briefing-profile-option${
                    selected ? " active" : ""
                  }`}
                  onClick={() => handleSelectProfile(id)}
                >
                  <div className="briefing-profile-option-head">
                    <span className="briefing-profile-option-name">
                      {item.label}
                    </span>
                    {selected && (
                      <span
                        className="briefing-profile-option-check"
                        aria-hidden="true"
                      >
                        <Icon name="check" size={13} />
                      </span>
                    )}
                  </div>
                  <span className="briefing-profile-option-desc">
                    {item.description}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="briefing-profile-focus-section">
            <div className="briefing-profile-focus-head">
              <label
                className="briefing-profile-focus-label"
                htmlFor={focusInputId}
              >
                {copy.focusLabel}
              </label>
              <span className="briefing-profile-focus-count">
                {charCount}/{MAX_FOCUS_INSTRUCTION_CHARS}
              </span>
            </div>
            <div className="briefing-profile-focus-input-row">
              <input
                id={focusInputId}
                type="text"
                className="s-text-input briefing-profile-focus-input"
                value={focusInstruction}
                maxLength={MAX_FOCUS_INSTRUCTION_CHARS}
                placeholder={copy.focusPlaceholder}
                onChange={(e) =>
                  onFocusInstructionChange(
                    e.target.value.slice(0, MAX_FOCUS_INSTRUCTION_CHARS),
                  )
                }
                onBlur={() => onCommit?.(profile, focusInstruction)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onCommit?.(profile, focusInstruction);
                    setOpen(false);
                  }
                }}
              />
              {focusInstruction.length > 0 && (
                <button
                  type="button"
                  className="briefing-profile-focus-clear"
                  aria-label={copy.focusClear}
                  title={copy.focusClear}
                  onClick={handleClearFocus}
                >
                  <Icon name="x" size={12} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
