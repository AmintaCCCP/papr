import {
  cloneElement,
  Fragment,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useState,
} from "react";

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
  // Name the row's control with the row label so screen readers don't just
  // announce a bare "checkbox" / "slider" / "combobox". The control
  // components forward the injected aria-label to their element. Skip
  // Fragments (cannot receive props) and buttons (which already carry their
  // own visible text label), and preserve any explicit aria-label on a child.
  const control =
    isValidElement(children) &&
    children.type !== Fragment &&
    children.type !== "button"
      ? cloneElement(children as ReactElement<{ "aria-label"?: string }>, {
          "aria-label":
            (children.props as { "aria-label"?: string })["aria-label"] ??
            label,
        })
      : children;
  return (
    <div className={className ? `settings-row ${className}` : "settings-row"}>
      <div className="settings-row-text">
        <div className="settings-row-label">{label}</div>
        {desc && <div className="settings-row-desc">{desc}</div>}
      </div>
      <div
        className={
          controlClassName
            ? `settings-row-control ${controlClassName}`
            : "settings-row-control"
        }
      >
        {control}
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
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  id?: string;
  className?: string;
  "aria-label"?: string;
}) {
  return (
    <input
      type="checkbox"
      className={className}
      id={id}
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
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
}: {
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  disabled?: boolean;
  id?: string;
  "aria-label"?: string;
}) {
  return (
    <select
      className="s-select"
      id={id}
      value={value}
      disabled={disabled}
      aria-label={ariaLabel}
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
}: {
  value: T | undefined;
  options: readonly { value: T; label: string }[];
  onChange: (v: T) => void;
  "aria-label"?: string;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: pre-existing accessibility pattern preserved during Biome adoption
    <div className="s-seg" role="group" aria-label={ariaLabel}>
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
  "aria-label": ariaLabel,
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
  "aria-label"?: string;
}) {
  const [draft, setDraft] = useState(value);
  // Follow external changes (async settings load, reset) when not mid-drag.
  useEffect(() => setDraft(value), [value]);
  const displayed = onChange ? value : draft;
  return (
    <>
      <input
        type="range"
        className="s-slider"
        min={min}
        max={max}
        step={step}
        value={displayed}
        disabled={disabled}
        aria-label={ariaLabel}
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
