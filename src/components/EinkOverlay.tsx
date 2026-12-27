import { useEinkMode } from "../einkMode";

/**
 * Global non-interactive optical & microcapsule paper grain overlay for E-Ink
 * reading mode. Renders nothing when E-Ink mode is off so there is zero DOM
 * overhead in standard reading modes.
 */
export default function EinkOverlay() {
  const enabled = useEinkMode((s) => s.enabled);
  const ambient = useEinkMode((s) => s.ambient);

  if (!enabled) return null;

  return (
    <div
      className="eink-overlay"
      data-testid="eink-overlay"
      data-eink-ambient={ambient}
      aria-hidden="true"
    >
      <div className="eink-overlay-layer eink-layer-grain">
        <svg
          className="eink-grain-svg"
          xmlns="http://www.w3.org/2000/svg"
          width="100%"
          height="100%"
          aria-hidden="true"
          focusable="false"
        >
          <filter id="papr-eink-microcapsule-grain">
            <feTurbulence
              type="fractalNoise"
              baseFrequency="0.72"
              numOctaves="4"
              stitchTiles="stitch"
            />
            <feColorMatrix type="saturate" values="0" />
            <feComponentTransfer>
              <feFuncR type="linear" slope="1.75" intercept="-0.38" />
              <feFuncG type="linear" slope="1.75" intercept="-0.38" />
              <feFuncB type="linear" slope="1.75" intercept="-0.38" />
            </feComponentTransfer>
          </filter>
          <rect
            width="100%"
            height="100%"
            filter="url(#papr-eink-microcapsule-grain)"
          />
        </svg>
      </div>
      <div
        className="eink-overlay-layer eink-layer-ambient"
        data-ambient={ambient}
      />
      <div className="eink-overlay-layer eink-layer-boost" />
      <div className="eink-overlay-layer eink-layer-dim" />
      <div className="eink-overlay-layer eink-layer-cool" />
      <div className="eink-overlay-layer eink-layer-warm" />
    </div>
  );
}
