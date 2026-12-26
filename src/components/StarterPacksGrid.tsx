import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useArticleActions } from "../hooks/articleActions";
import { reportError } from "../toast";
import type { ResolvedStarterPack } from "../types";
import Icon from "./Icon";

export function useStarterPacksQuery() {
  const { i18n } = useTranslation();
  return useQuery({
    queryKey: ["starter-packs", i18n.language],
    queryFn: () => api.listStarterPacks(i18n.language),
    staleTime: Infinity,
  });
}

export interface StarterPacksGridProps {
  packs: readonly ResolvedStarterPack[];
  folderId: number | null;
  onToast: (msg: string) => void;
  subscribedUrls?: ReadonlySet<string>;
  headingLevel: "h3" | "h4";
  showButtonIcons?: boolean;
}

export function StarterPacksGrid({
  packs,
  folderId,
  onToast,
  subscribedUrls,
  headingLevel,
  showButtonIcons = false,
}: StarterPacksGridProps) {
  const { t } = useTranslation();
  const actions = useArticleActions();
  const [pendingPackId, setPendingPackId] = useState<string | null>(null);

  const subscribePack = useMutation({
    mutationFn: (pack: ResolvedStarterPack) =>
      api.subscribeStarterPack(pack.id, folderId),
    onMutate: (pack) => setPendingPackId(pack.id),
    onSuccess: (res, pack) => {
      actions.refreshAfterBulk();
      if (res.skipped > 0) {
        onToast(
          t("starterPacks.subscribedWithSkippedToast", {
            title: pack.title,
            added: res.added,
            skipped: res.skipped,
          }),
        );
      } else {
        onToast(
          t("starterPacks.subscribedToast", {
            title: pack.title,
            added: res.added,
          }),
        );
      }
    },
    onError: (e) => reportError(e),
    onSettled: () => setPendingPackId(null),
  });

  const Heading = headingLevel;

  return (
    <div className="starter-packs-grid">
      {packs.map((pack) => {
        const allSubscribed = Boolean(
          subscribedUrls &&
            pack.feeds.length > 0 &&
            pack.feeds.every((f) => subscribedUrls.has(f.feedUrl)),
        );
        const isPending = pendingPackId === pack.id;
        return (
          <article key={pack.id} className="starter-pack-card">
            <div className="starter-pack-head">
              <Heading className="starter-pack-title">{pack.title}</Heading>
              <span className="starter-pack-count">
                {t("starterPacks.feedCount", {
                  count: pack.feeds.length,
                })}
              </span>
            </div>
            <p className="starter-pack-desc">{pack.description}</p>
            <div className="starter-pack-feeds">
              {pack.feeds.slice(0, 4).map((f) => (
                <span key={f.feedUrl} className="starter-pack-feed-pill">
                  {f.title}
                </span>
              ))}
              {pack.feeds.length > 4 && (
                <span className="starter-pack-feed-pill is-more">
                  +{pack.feeds.length - 4}
                </span>
              )}
            </div>
            <button
              type="button"
              className={`s-btn starter-pack-btn${
                allSubscribed ? "" : " primary"
              }`}
              disabled={allSubscribed || pendingPackId !== null}
              onClick={() => subscribePack.mutate(pack)}
            >
              {allSubscribed ? (
                showButtonIcons ? (
                  <>
                    <Icon name="check" size={12} />
                    <span>{t("explore.subscribed")}</span>
                  </>
                ) : (
                  t("explore.subscribed")
                )
              ) : isPending ? (
                showButtonIcons ? (
                  <span>{t("starterPacks.subscribing")}</span>
                ) : (
                  t("starterPacks.subscribing")
                )
              ) : showButtonIcons ? (
                <>
                  <Icon name="plus" size={12} />
                  <span>{t("starterPacks.subscribePack")}</span>
                </>
              ) : (
                t("starterPacks.subscribePack")
              )}
            </button>
          </article>
        );
      })}
    </div>
  );
}
