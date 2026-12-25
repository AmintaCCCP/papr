import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useSystemFonts } from "../hooks/useSystemFonts";
import { registerOverlayEscape } from "../lib/overlay";

const MANUAL_INPUT_DEBOUNCE_MS = 300;

interface Props {
  value: string;
  onChange: (value: string) => void;
  variant: "popover" | "settings";
}

/** Desktop custom reading font control combining a compact combobox trigger
 *  for manual input (including comma-separated fallback chains) with an
 *  on-demand collapsible dropdown of locally installed system fonts.
 *  Gracefully degrades to manual input when font enumeration is unavailable. */
export default function CustomFontPicker({ value, onChange, variant }: Props) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(value);
  const [isFocused, setIsFocused] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const listboxId = useId();
  const { fonts, available, isLoading } = useSystemFonts(isOpen);

  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const suppressNextFocusOpenRef = useRef(false);
  const draftRef = useRef(value);
  const dirtyRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onChangeRef = useRef(onChange);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  const cancelPendingCommit = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const commitDraft = useCallback(() => {
    cancelPendingCommit();
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    onChangeRef.current(draftRef.current);
  }, [cancelPendingCommit]);

  const closeDropdown = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    setActiveIndex(-1);
    setSearch("");
    if (
      restoreFocus &&
      inputRef.current &&
      document.activeElement !== inputRef.current
    ) {
      suppressNextFocusOpenRef.current = true;
      inputRef.current.focus();
    }
  }, []);

  const selectFont = useCallback(
    (font: string, shouldClose = true) => {
      cancelPendingCommit();
      dirtyRef.current = false;
      draftRef.current = font;
      setDraft(font);
      onChangeRef.current(font);
      if (shouldClose) {
        setSearch("");
        closeDropdown(true);
      }
    },
    [cancelPendingCommit, closeDropdown],
  );

  // Sync draft from committed value whenever the manual input is not focused
  // and has no pending uncommitted edit, so debounced trimming never erases
  // trailing spaces mid-word while blur normalizes stripped/extra characters.
  useEffect(() => {
    if (!isFocused && !dirtyRef.current) {
      draftRef.current = value;
      setDraft(value);
    }
  }, [value, isFocused]);

  // Flush pending dirty draft on unmount so closing a popover mid-edit does
  // not discard the typed font.
  useEffect(() => {
    return () => {
      commitDraft();
    };
  }, [commitDraft]);

  // Register on the LIFO overlay Escape stack and close on outside click while
  // the font dropdown is open, so Escape collapses only the font list without
  // dismissing the parent `Aa` popover or Settings dialog.
  useEffect(() => {
    if (!isOpen) return;
    const unregisterEscape = registerOverlayEscape(() => {
      closeDropdown(true);
    });
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (rootRef.current?.contains(target)) return;
      commitDraft();
      closeDropdown(false);
    };
    document.addEventListener("mousedown", onPointerDown, true);
    return () => {
      unregisterEscape();
      document.removeEventListener("mousedown", onPointerDown, true);
    };
  }, [isOpen, closeDropdown, commitDraft]);

  const normalizedValue = value.trim().toLowerCase();

  const filteredFonts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return fonts;
    return fonts.filter((f) => f.toLowerCase().includes(q));
  }, [fonts, search]);
  const activeOption =
    activeIndex >= 0 && activeIndex < filteredFonts.length ? activeIndex : -1;

  useEffect(() => {
    if (!isOpen || activeOption < 0) return;
    const el = optionRefs.current[activeOption];
    if (typeof el?.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [isOpen, activeOption]);

  const handleListKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (filteredFonts.length === 0) return false;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        setActiveIndex((i) => {
          const base =
            i >= 0 && i < filteredFonts.length
              ? i
              : delta > 0
                ? -1
                : filteredFonts.length;
          return (base + delta + filteredFonts.length) % filteredFonts.length;
        });
        return true;
      }
      if (e.key === "Enter" && activeOption >= 0) {
        e.preventDefault();
        selectFont(filteredFonts[activeOption]);
        return true;
      }
      return false;
    },
    [filteredFonts, activeOption, selectFont],
  );

  const handleListboxKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (filteredFonts.length === 0) return;
      const focusedIndex = optionRefs.current.findIndex(
        (el, idx) =>
          idx < filteredFonts.length && el === document.activeElement,
      );
      const current =
        activeOption >= 0 ? activeOption : Math.max(0, focusedIndex);
      let nextIndex: number | null = null;
      if (e.key === "ArrowDown") {
        nextIndex = (current + 1) % filteredFonts.length;
      } else if (e.key === "ArrowUp") {
        nextIndex = (current - 1 + filteredFonts.length) % filteredFonts.length;
      } else if (e.key === "Home") {
        nextIndex = 0;
      } else if (e.key === "End") {
        nextIndex = filteredFonts.length - 1;
      }
      if (nextIndex === null) return;
      e.preventDefault();
      setActiveIndex(nextIndex);
      optionRefs.current[nextIndex]?.focus();
    },
    [filteredFonts.length, activeOption],
  );

  const inputClassName =
    variant === "popover"
      ? "reader-typo-custom-input custom-font-combobox-input"
      : "s-input custom-font-manual-input custom-font-combobox-input";

  const hasDropdownListbox = isOpen && available && filteredFonts.length > 0;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: focusout from the combobox or listbox closes the dropdown
    <div
      ref={rootRef}
      className={`custom-font-picker custom-font-picker--${variant}${isOpen ? " is-open" : ""}`}
      onBlur={(e) => {
        const next = e.relatedTarget as Node | null;
        if (!next || !rootRef.current?.contains(next)) {
          closeDropdown(false);
        }
      }}
    >
      <div className="custom-font-control">
        <div className="custom-font-combobox">
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={isOpen}
            aria-controls={hasDropdownListbox ? listboxId : undefined}
            aria-autocomplete="list"
            aria-activedescendant={
              hasDropdownListbox && activeOption >= 0
                ? `${listboxId}-option-${activeOption}`
                : undefined
            }
            className={inputClassName}
            aria-label={t("settings.reading.customFontLabel")}
            placeholder={t("settings.reading.customFontPlaceholder")}
            value={draft}
            onClick={() => {
              if (!isOpen) setIsOpen(true);
            }}
            onFocus={() => {
              setIsFocused(true);
              if (suppressNextFocusOpenRef.current) {
                suppressNextFocusOpenRef.current = false;
              } else {
                setIsOpen(true);
              }
            }}
            onBlur={() => {
              setIsFocused(false);
              commitDraft();
            }}
            onChange={(e) => {
              const next = e.target.value;
              draftRef.current = next;
              dirtyRef.current = true;
              setDraft(next);
              setActiveIndex(-1);
              cancelPendingCommit();
              timerRef.current = setTimeout(() => {
                timerRef.current = null;
                dirtyRef.current = false;
                onChangeRef.current(draftRef.current);
              }, MANUAL_INPUT_DEBOUNCE_MS);
            }}
            onKeyDown={(e) => {
              if (!isOpen && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                e.preventDefault();
                setIsOpen(true);
                return;
              }
              if (isOpen && handleListKeyDown(e)) {
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                commitDraft();
                if (isOpen) closeDropdown(false);
              }
            }}
          />
          {draft.trim().length > 0 && (
            <button
              type="button"
              className="custom-font-clear"
              aria-label={t("settings.reading.customFontClear")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => selectFont("", false)}
            >
              <span aria-hidden="true">×</span>
            </button>
          )}
          <button
            type="button"
            className="custom-font-toggle"
            aria-expanded={isOpen}
            aria-controls={hasDropdownListbox ? listboxId : undefined}
            aria-label={
              isOpen
                ? t("settings.reading.customFontToggleClose")
                : t("settings.reading.customFontToggleOpen")
            }
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              if (isOpen) {
                closeDropdown(false);
              } else {
                setIsOpen(true);
              }
            }}
          >
            <svg
              className="custom-font-chevron"
              width="12"
              height="12"
              viewBox="0 0 12 12"
              fill="none"
              aria-hidden="true"
            >
              <path
                d="M2.5 4.25L6 7.75L9.5 4.25"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        </div>

        {isOpen && (
          <div className="custom-font-dropdown">
            {isLoading ? (
              <div className="custom-font-status" role="status">
                {t("settings.reading.customFontLoading")}
              </div>
            ) : available && fonts.length > 0 ? (
              <div className="custom-font-browser">
                <div className="custom-font-search-row">
                  <input
                    type="search"
                    role="combobox"
                    aria-autocomplete="list"
                    aria-expanded={filteredFonts.length > 0}
                    aria-controls={hasDropdownListbox ? listboxId : undefined}
                    aria-activedescendant={
                      hasDropdownListbox && activeOption >= 0
                        ? `${listboxId}-option-${activeOption}`
                        : undefined
                    }
                    className="custom-font-search"
                    aria-label={t(
                      "settings.reading.customFontSearchPlaceholder",
                    )}
                    placeholder={t(
                      "settings.reading.customFontSearchPlaceholder",
                    )}
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value);
                      setActiveIndex(-1);
                    }}
                    onKeyDown={(e) => {
                      handleListKeyDown(e);
                    }}
                  />
                  <span className="custom-font-count">
                    {t("settings.reading.customFontCount", {
                      count: filteredFonts.length,
                    })}
                  </span>
                </div>
                {filteredFonts.length === 0 ? (
                  <div className="custom-font-status">
                    {t("settings.reading.customFontEmpty")}
                  </div>
                ) : (
                  <div
                    id={listboxId}
                    className="custom-font-list"
                    role="listbox"
                    aria-label={t("settings.reading.customFontLabel")}
                    onKeyDown={handleListboxKeyDown}
                  >
                    {filteredFonts.map((font, index) => {
                      const selected = font.toLowerCase() === normalizedValue;
                      const active = activeOption === index;
                      return (
                        <button
                          key={font}
                          ref={(el) => {
                            optionRefs.current[index] = el;
                          }}
                          id={`${listboxId}-option-${index}`}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          tabIndex={
                            activeOption >= 0
                              ? active
                                ? 0
                                : -1
                              : index === 0
                                ? 0
                                : -1
                          }
                          onMouseDown={(e) => e.preventDefault()}
                          onFocus={() => setActiveIndex(index)}
                          onMouseEnter={() => setActiveIndex(index)}
                          className={`custom-font-option${selected ? " on" : ""}${active ? " active" : ""}`}
                          style={{ fontFamily: `"${font}", var(--ui)` }}
                          onClick={() => selectFont(font)}
                        >
                          <span className="custom-font-option-name">
                            {font}
                          </span>
                          {selected && (
                            <span
                              className="custom-font-option-check"
                              aria-hidden="true"
                            >
                              ✓
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <div className="custom-font-status">
                {t("settings.reading.customFontUnavailable")}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
