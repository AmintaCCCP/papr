import { useTranslation } from "react-i18next";
import {
  findActiveChapterIndex,
  formatTimestamp,
  type PodcastChapter,
} from "../lib/podcast";
import { usePlayer } from "../player";

interface Props {
  chapters: readonly PodcastChapter[];
  isThisEpisodePlaying: boolean;
  onSelectChapter: (startSec: number) => void;
}

/**
 * Lazily mounted podcast chapters menu. Subscribes to `usePlayer` via a derived
 * active-chapter index selector so `Reader` never subscribes to `currentTime`
 * and this popover only re-renders when playback crosses a chapter boundary.
 */
export default function ReaderChaptersPopover({
  chapters,
  isThisEpisodePlaying,
  onSelectChapter,
}: Props) {
  const { t } = useTranslation();
  const activeChapterIdx = usePlayer((s) =>
    isThisEpisodePlaying ? findActiveChapterIndex(chapters, s.currentTime) : -1,
  );

  return (
    <div
      className="podcast-chapters-popover"
      role="menu"
      aria-label={t("reader.podcastChaptersLabel")}
      data-papr-overlay="popover"
    >
      <div className="podcast-chapters-header">
        {t("reader.podcastChaptersLabel")}
      </div>
      <ul className="podcast-chapters-list">
        {chapters.map((ch, idx) => {
          const isCurrent = idx === activeChapterIdx;
          return (
            <li key={ch.startSec}>
              <button
                type="button"
                role="menuitem"
                className={`podcast-chapter-item${isCurrent ? " is-active" : ""}`}
                onClick={() => onSelectChapter(ch.startSec)}
              >
                <span className="podcast-chapter-ts">
                  {formatTimestamp(ch.startSec)}
                </span>
                <span className="podcast-chapter-title">{ch.title}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
