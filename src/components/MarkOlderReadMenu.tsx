import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import {
  collectOlderUnreadIds,
  countOlderUnreadByThreshold,
  OLDER_THRESHOLD_DAYS,
  type OlderThresholdDays,
  type OlderUnreadCounts,
} from "../lib/articleListAgeGroup";
import { getArticleListAgeGroupCopy } from "../lib/articleListAgeGroupI18n";
import { pushMarkReadUndoToast } from "../lib/bulkUndo";
import { reportError } from "../toast";
import type { ArticleQuery, TriageFilter } from "../types";
import Icon from "./Icon";
import "./MarkOlderReadMenu.css";

export interface MarkOlderReadMenuProps {
  query: ArticleQuery;
  triageFilter: TriageFilter;
  disabled?: boolean;
  onRequestMarkAll: () => void;
  onAfterMarkRead: () => void;
  onToast: (msg: string) => void;
}

export default function MarkOlderReadMenu({
  query,
  triageFilter,
  disabled = false,
  onRequestMarkAll,
  onAfterMarkRead,
  onToast,
}: MarkOlderReadMenuProps) {
  const { i18n } = useTranslation();
  const copy = getArticleListAgeGroupCopy(i18n.language);

  const [open, setOpen] = useState(false);
  const [counts, setCounts] = useState<OlderUnreadCounts | null>(null);
  const [loadingCounts, setLoadingCounts] = useState(false);
  const [busy, setBusy] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const closeMenu = useCallback((restoreFocus: boolean) => {
    abortRef.current?.abort();
    abortRef.current = null;
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  // Load live unread counts for 1d / 3d / 7d / all whenever the menu opens.
  useEffect(() => {
    if (!open) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setLoadingCounts(true);
    setCounts(null);

    void countOlderUnreadByThreshold(
      (limit, offset) =>
        api.listArticles(query, true, null, false, limit, offset, triageFilter),
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        setCounts(res);
      })
      .catch(() => {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        setCounts(null);
      })
      .finally(() => {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        setLoadingCounts(false);
      });

    return () => {
      controller.abort();
    };
  }, [open, query, triageFilter]);

  // Close on outside click or Escape.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        closeMenu(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeMenu(true);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, closeMenu]);

  // Move focus to first enabled menuitem when menu opens.
  useEffect(() => {
    if (!open) return;
    const items = menuRef.current?.querySelectorAll<HTMLButtonElement>(
      'button[role="menuitem"]:not(:disabled)',
    );
    items?.[0]?.focus();
  }, [open]);

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled)',
      ) ?? [],
    );
    if (items.length === 0) return;
    const currentIdx = items.indexOf(
      document.activeElement as HTMLButtonElement,
    );

    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
      items[next]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev =
        currentIdx <= 0 ? items.length - 1 : (currentIdx - 1) % items.length;
      items[prev]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    } else if (e.key === "Tab") {
      closeMenu(false);
    }
  };

  const handleSelectOlder = async (days: OlderThresholdDays) => {
    if (busy || disabled) return;
    closeMenu(true);
    setBusy(true);
    try {
      const ids = await collectOlderUnreadIds(
        (limit, offset) =>
          api.listArticles(
            query,
            true,
            null,
            false,
            limit,
            offset,
            triageFilter,
          ),
        days,
      );
      if (ids.length === 0) {
        onToast(copy.nothingOlderToast);
        return;
      }
      const changedIds = await api.markArticlesReadIds(ids, true);
      onAfterMarkRead();
      if (changedIds.length > 0) {
        pushMarkReadUndoToast({
          text: copy.markedOlderToast(changedIds.length),
          changedIds,
          onAfterRestore: onAfterMarkRead,
        });
      } else {
        onToast(copy.nothingOlderToast);
      }
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const formatCount = (n: number | undefined): string => {
    if (loadingCounts) return "…";
    if (n == null) return "";
    return counts?.truncated ? `${n}+` : String(n);
  };

  return (
    <div ref={containerRef} className="mark-older-split">
      <button
        ref={triggerRef}
        type="button"
        className={`mark-older-trigger-btn${open ? " open" : ""}`}
        disabled={disabled || busy}
        aria-label={copy.menuTriggerLabel}
        title={copy.menuTriggerLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (open) closeMenu(false);
          else setOpen(true);
        }}
        onKeyDown={(e) => {
          if ((e.key === "ArrowDown" || e.key === "Enter") && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Icon name="chevron-down" size={11} />
      </button>

      {open && (
        <div
          ref={menuRef}
          className="mark-older-menu"
          role="menu"
          aria-label={copy.menuLabel}
          onKeyDown={handleMenuKeyDown}
        >
          {OLDER_THRESHOLD_DAYS.map((days) => {
            const count = counts?.[days];
            const isZero = !loadingCounts && counts != null && count === 0;
            return (
              <button
                key={days}
                type="button"
                role="menuitem"
                className="mark-older-menu-item"
                disabled={busy || isZero}
                onClick={() => void handleSelectOlder(days)}
              >
                <span>{copy.olderOption(days)}</span>
                <span className="mark-older-menu-count">
                  {formatCount(count)}
                </span>
              </button>
            );
          })}
          <hr className="mark-older-menu-sep" />
          <button
            type="button"
            role="menuitem"
            className="mark-older-menu-item is-all"
            disabled={
              busy || (!loadingCounts && counts != null && counts.all === 0)
            }
            onClick={() => {
              closeMenu(true);
              onRequestMarkAll();
            }}
          >
            <span>{copy.markAllRead}</span>
            <span className="mark-older-menu-count">
              {formatCount(counts?.all)}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
