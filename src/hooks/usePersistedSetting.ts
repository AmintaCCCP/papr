import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api";
import { reportError } from "../toast";

export interface UsePersistedSettingOptions<T> {
  settingKey: string;
  defaultValue: T;
  parse: (raw: string) => T;
  serialize: (val: T) => string;
  /** Optional async follow-up (e.g. `api.applyNetworkSettings`) that must
   *  succeed for the setting commit to be considered persisted. */
  afterSave?: (val: T) => Promise<unknown> | void;
  /** Invoked when a new value is applied, and again with the prior value if
   *  persistence fails and rolls back. */
  onChanged?: (val: T) => void;
}

export interface PersistedSettingState<T> {
  value: T;
  saving: boolean;
  /** Live UI update without persisting (e.g. during slider drag). */
  setLocal: (next: T) => void;
  /** Optimistically apply and persist `next`, rolling back on failure. */
  commit: (next: T) => Promise<boolean>;
}

/**
 * Manages a backend-persisted setting with optimistic updates, rollback on
 * persistence failure, and error reporting via `reportError`.
 */
export function usePersistedSetting<T>({
  settingKey,
  defaultValue,
  parse,
  serialize,
  afterSave,
  onChanged,
}: UsePersistedSettingOptions<T>): PersistedSettingState<T> {
  const [value, setValue] = useState<T>(defaultValue);
  const [saving, setSaving] = useState(false);

  const committedRef = useRef<T>(defaultValue);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);

  // Keep latest callbacks in refs so `commit` and initial load stay stable
  // without forcing callers to memoize inline functions.
  const parseRef = useRef(parse);
  parseRef.current = parse;
  const serializeRef = useRef(serialize);
  serializeRef.current = serialize;
  const afterSaveRef = useRef(afterSave);
  afterSaveRef.current = afterSave;
  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;

  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    const loadSeq = seqRef.current;
    api
      .getSetting(settingKey)
      .then((raw) => {
        if (!active || seqRef.current !== loadSeq) return;
        if (raw != null && raw !== "") {
          const parsed = parseRef.current(raw);
          committedRef.current = parsed;
          setValue(parsed);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      mountedRef.current = false;
    };
  }, [settingKey]);

  const setLocal = useCallback((next: T) => {
    setValue(next);
  }, []);

  const commit = useCallback(
    async (next: T): Promise<boolean> => {
      const seq = ++seqRef.current;
      const prev = committedRef.current;
      committedRef.current = next;
      setValue(next);
      onChangedRef.current?.(next);
      setSaving(true);
      try {
        await api.setSetting(settingKey, serializeRef.current(next));
        await afterSaveRef.current?.(next);
        return true;
      } catch (e) {
        if (seqRef.current === seq) {
          committedRef.current = prev;
          if (mountedRef.current) setValue(prev);
          onChangedRef.current?.(prev);
        }
        reportError(e);
        return false;
      } finally {
        if (mountedRef.current && seqRef.current === seq) {
          setSaving(false);
        }
      }
    },
    [settingKey],
  );

  return { value, saving, setLocal, commit };
}
