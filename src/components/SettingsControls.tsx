import {
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useContext,
  useEffect,
  useId,
  useState,
} from "react";

export interface SettingsRowContextValue {
  labelId: string;
  descId?: string;
  controlId: string;
}

const SettingsRowContext = createContext<SettingsRowContextValue | null>(null);

export function useSettingsRow(): SettingsRowContextValue | null {
  return useContext(SettingsRowContext);
}

export function Row({
  label,
  desc,
  className,
  controlClassName,
  children,
}: {
  label: string;
  desc?: string;
  className?: string;
  controlClassName?: string;
  children: ReactNode;
}) {
  const baseId = useId();
  const labelId = `${baseId}-label`;
  const descId = desc ? `${baseId}-desc` : undefined;
  const controlId = `${baseId}-ctrl`;

  // Name the row's control with the row label so screen readers don't just
  // announce a bare "checkbox" / "slider" / "combobox". Built-in primitives
  // (Toggle, Select, Slider, Segmented) consume SettingsRowContext directly
  // so they remain wired even when nested inside a wrapper element; direct
  // native children also receive aria-label/id via cloneElement as fallback.
  const control =
    isValidElement(children) &&
    children.type !== Fragment &&
    children.type !== "button"
      ? cloneElement(
          children as ReactElement<{
            "aria-label"?: string;
            "aria-labelledby"?: string;
            "aria-describedby"?: string;
          }>,
          {
            "aria-label":
              (children.props as { "aria-label"?: string })["aria-label"] ??
              ((children.props as { "aria-labelledby"?: string })[
                "aria-labelledby"
              ]
                ? undefined
                : label),
            ...(descId &&
            !(children.props as { "aria-describedby"?: string })[
              "aria-describedby"
            ]
              ? { "aria-describedby": descId }
              : {}),
          },
        )
      : children;

  return (
    <div className={className ? `settings-row ${className}` : "settings-row"}>
      <div className="settings-row-text">
        <label className="settings-row-label" id={labelId} htmlFor={controlId}>
          {label}
        </label>
        {desc && (
          <div className="settings-row-desc" id={descId}>
            {desc}
          </div>
        )}
      </div>
      <div
        className={
          controlClassName
            ? `settings-row-control ${controlClassName}`
            : "settings-row-control"
        }
      >
        <SettingsRowContext.Provider value={{ labelId, descId, controlId }}>
          {control}
        </SettingsRowContext.Provider>
      </div>
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled,
  id,
  className = "s-toggle",
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": ariaDescribedBy,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  const rowCtx = useSettingsRow();
  const resolvedId = id ?? rowCtx?.controlId;
  const resolvedLabelledBy =
    ariaLabelledBy ?? (!ariaLabel ? rowCtx?.labelId : undefined);
  const resolvedDescribedBy = ariaDescribedBy ?? rowCtx?.descId;
  return (
    <input
      type="checkbox"
      className={className}
      id={resolvedId}
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-labelledby={resolvedLabelledBy}
      aria-describedby={resolvedDescribedBy}
      onChange={(e) => onChange(e.target.checked)}
    />
  );
}

export function Select<T extends string>({
  value,
  options,
  onChange,
  disabled,
  id,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": ariaDescribedBy,
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  disabled?: boolean;
  id?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  const rowCtx = useSettingsRow();
  const resolvedId = id ?? rowCtx?.controlId;
  const resolvedLabelledBy =
    ariaLabelledBy ?? (!ariaLabel ? rowCtx?.labelId : undefined);
  const resolvedDescribedBy = ariaDescribedBy ?? rowCtx?.descId;
  return (
    <select
      className="s-select"
      id={resolvedId}
      value={value}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-labelledby={resolvedLabelledBy}
      aria-describedby={resolvedDescribedBy}
      onChange={(e) => onChange(e.target.value as T)}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": ariaDescribedBy,
}: {
  value: T | undefined;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  const rowCtx = useSettingsRow();
  const resolvedLabelledBy =
    ariaLabelledBy ?? (!ariaLabel ? rowCtx?.labelId : undefined);
  const resolvedDescribedBy = ariaDescribedBy ?? rowCtx?.descId;
  return (
    // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
    <div
      className="s-seg"
      role="group"
      aria-label={ariaLabel}
      aria-labelledby={resolvedLabelledBy}
      aria-describedby={resolvedDescribedBy}
    >
      {options.map((o) => (
        <button
          type="button"
          key={o.value}
          className={value === o.value ? "on" : ""}
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** The keys that actually move an `<input type="range">`. `onKeyUp` fires for
 *  every key release while the slider is focused — Tab (which merely lands or
 *  leaves focus), Shift, the modifier keys — so committing on a bare keyup
 *  would run `onCommit` for a key that never changed the value. For the
 *  network-timeout slider that side effect is a full HTTP-client rebuild, so a
 *  user simply Tab-navigating through Settings would trigger one. Restrict the
 *  commit to releases of a value-changing key. */
const SLIDER_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

export function Slider({
  value,
  min,
  max,
  step = 1,
  unit = "",
  disabled,
  showValue = true,
  onChange,
  onCommit,
  id,
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": ariaDescribedBy,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  disabled?: boolean;
  showValue?: boolean;
  /** Fires on every drag tick — for cheap, live updates (e.g. reader preview). */
  onChange?: (v: number) => void;
  /** Fires once the drag/keypress settles — for costly side effects (a backend
   *  write, an HTTP-client rebuild) that must not run ~20× across one drag. */
  onCommit?: (v: number) => void;
  id?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  "aria-describedby"?: string;
}) {
  const rowCtx = useSettingsRow();
  const resolvedId = id ?? rowCtx?.controlId;
  const resolvedLabelledBy =
    ariaLabelledBy ?? (!ariaLabel ? rowCtx?.labelId : undefined);
  const resolvedDescribedBy = ariaDescribedBy ?? rowCtx?.descId;
  const [draft, setDraft] = useState(value);
  // Follow external changes (async settings load, reset) when not mid-drag.
  useEffect(() => setDraft(value), [value]);
  const displayed = onChange ? value : draft;
  return (
    <>
      <input
        type="range"
        className="s-slider"
        id={resolvedId}
        min={min}
        max={max}
        step={step}
        value={displayed}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-labelledby={resolvedLabelledBy}
        aria-describedby={resolvedDescribedBy}
        aria-valuetext={`${displayed}${unit}`}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (!onChange) setDraft(v);
          onChange?.(v);
        }}
        onPointerUp={(e) =>
          onCommit?.(Number((e.target as HTMLInputElement).value))
        }
        onKeyUp={(e) => {
          // Only a key that can move the slider commits — a bare keyup from
          // Tab / Shift / a modifier never changed the value.
          if (SLIDER_KEYS.has(e.key)) {
            onCommit?.(Number((e.target as HTMLInputElement).value));
          }
        }}
      />
      {showValue && (
        <span className="s-value">
          {displayed}
          {unit}
        </span>
      )}
    </>
  );
}
