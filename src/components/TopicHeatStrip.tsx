interface Props {
  /** One count per day, oldest first; the last cell is today. */
  counts: number[];
  /** Sidebar variant: 14×2px cells instead of the overview's 10×14px. */
  mini?: boolean;
}

/** Four-step intensity ladder for a lane's recent days. Decorative: the same
 *  numbers are spelled out in the row's delta/stats text. */
export default function TopicHeatStrip({ counts, mini }: Props) {
  const now = Date.now();
  return (
    <div className={`topic-heat-strip ${mini ? "mini" : ""}`} aria-hidden="true">
      {counts.map((n, i) => {
        const date = new Date(now - (counts.length - 1 - i) * 86_400_000)
          .toISOString()
          .slice(0, 10);
        const level = n === 0 ? "" : n <= 2 ? "l1" : n <= 5 ? "l2" : "l3";
        return (
          <span key={i} className={`topic-heat-cell ${level}`} title={`${date} · ${n}`} />
        );
      })}
    </div>
  );
}
