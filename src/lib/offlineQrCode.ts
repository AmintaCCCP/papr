// Deterministic, zero-dependency offline QR Code encoder (ISO/IEC 18004).
// Supports UTF-8 Byte Mode, ECC Level M, automatic Version 1–10 selection,
// Reed-Solomon error correction with multi-block interleaving, Version 7–10
// BCH(18,6) version info, BCH(15,5) format info, and full 8-mask penalty
// optimization.

export interface QrMatrix {
  size: number;
  modules: boolean[][];
}

export interface QrSvgOptions {
  size?: number;
  quietZone?: number;
  fg?: string;
  bg?: string;
  /** When true, throw instead of truncating payloads larger than 213 UTF-8 bytes. */
  strict?: boolean;
}

export interface QrCanvasOptions {
  quietZone?: number;
  fg?: string;
  bg?: string;
}

interface VersionSpec {
  version: number;
  totalCodewords: number;
  ecPerBlock: number;
  g1Blocks: number;
  g1Data: number;
  g2Blocks: number;
  g2Data: number;
  byteCapacity: number;
}

const VERSION_SPECS_M: readonly VersionSpec[] = [
  {
    version: 1,
    totalCodewords: 26,
    ecPerBlock: 10,
    g1Blocks: 1,
    g1Data: 16,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 14,
  },
  {
    version: 2,
    totalCodewords: 44,
    ecPerBlock: 16,
    g1Blocks: 1,
    g1Data: 28,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 26,
  },
  {
    version: 3,
    totalCodewords: 70,
    ecPerBlock: 26,
    g1Blocks: 1,
    g1Data: 44,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 42,
  },
  {
    version: 4,
    totalCodewords: 100,
    ecPerBlock: 18,
    g1Blocks: 2,
    g1Data: 32,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 62,
  },
  {
    version: 5,
    totalCodewords: 134,
    ecPerBlock: 24,
    g1Blocks: 2,
    g1Data: 43,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 84,
  },
  {
    version: 6,
    totalCodewords: 172,
    ecPerBlock: 16,
    g1Blocks: 4,
    g1Data: 27,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 106,
  },
  {
    version: 7,
    totalCodewords: 196,
    ecPerBlock: 18,
    g1Blocks: 4,
    g1Data: 31,
    g2Blocks: 0,
    g2Data: 0,
    byteCapacity: 122,
  },
  {
    version: 8,
    totalCodewords: 242,
    ecPerBlock: 22,
    g1Blocks: 2,
    g1Data: 38,
    g2Blocks: 2,
    g2Data: 39,
    byteCapacity: 152,
  },
  {
    version: 9,
    totalCodewords: 292,
    ecPerBlock: 22,
    g1Blocks: 3,
    g1Data: 36,
    g2Blocks: 2,
    g2Data: 37,
    byteCapacity: 180,
  },
  {
    version: 10,
    totalCodewords: 346,
    ecPerBlock: 26,
    g1Blocks: 4,
    g1Data: 43,
    g2Blocks: 1,
    g2Data: 44,
    byteCapacity: 213,
  },
];

const ALIGNMENT_CENTERS: Record<number, readonly number[]> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

const DEFAULT_QR_FG = "#111111";
const DEFAULT_QR_BG = "#ffffff";

// GF(256) lookup tables with primitive polynomial 0x11d.
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(data.length + ecCount);
  res.set(data);
  for (let i = 0; i < data.length; i += 1) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j += 1) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

/**
 * Truncate UTF-8 text cleanly on a codepoint boundary so its encoded byte
 * length never exceeds `maxBytes`.
 */
function encodeUtf8Bounded(text: string, maxBytes: number): Uint8Array {
  const encoder = new TextEncoder();
  const full = encoder.encode(text);
  if (full.length <= maxBytes) return full;

  let end = maxBytes;
  // Back off any trailing UTF-8 continuation bytes (10xxxxxx) or incomplete lead byte.
  while (end > 0 && (full[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return full.slice(0, end);
}

function pickVersionSpec(byteLen: number): VersionSpec {
  for (const spec of VERSION_SPECS_M) {
    if (byteLen <= spec.byteCapacity) return spec;
  }
  return VERSION_SPECS_M[VERSION_SPECS_M.length - 1];
}

function encodeCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const totalDataBytes =
    spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >> i) & 1);
    }
  };

  // Mode indicator: Byte mode (0100).
  pushBits(0b0100, 4);
  // Character count indicator: 8 bits for Versions 1–9, 16 bits for Version 10.
  const countBits = spec.version >= 10 ? 16 : 8;
  pushBits(bytes.length, countBits);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const maxBits = totalDataBytes * 8;
  pushBits(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let j = 0; j < 8; j += 1) {
      val = (val << 1) | bits[i + j];
    }
    codewords.push(val);
  }

  let padIdx = 0;
  while (codewords.length < totalDataBytes) {
    codewords.push(padIdx % 2 === 0 ? 0xec : 0x11);
    padIdx += 1;
  }

  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let b = 0; b < spec.g1Blocks; b += 1) {
    const slice = new Uint8Array(codewords.slice(offset, offset + spec.g1Data));
    offset += spec.g1Data;
    dataBlocks.push(slice);
    ecBlocks.push(rsEncode(slice, spec.ecPerBlock));
  }
  for (let b = 0; b < spec.g2Blocks; b += 1) {
    const slice = new Uint8Array(codewords.slice(offset, offset + spec.g2Data));
    offset += spec.g2Data;
    dataBlocks.push(slice);
    ecBlocks.push(rsEncode(slice, spec.ecPerBlock));
  }

  const out: number[] = [];
  const maxDataLen = Math.max(spec.g1Data, spec.g2Data);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out.push(blk[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const blk of ecBlocks) {
      out.push(blk[i]);
    }
  }
  return new Uint8Array(out);
}

/** Compute 15-bit BCH(15,5) format information for ECC Level M (00) + mask (0..7). */
function computeFormatBitsM(mask: number): number {
  const data = (0b00 << 3) | (mask & 0b111);
  let rem = data << 10;
  for (let bit = 14; bit >= 10; bit -= 1) {
    if ((rem >> bit) & 1) {
      rem ^= 0x537 << (bit - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

/** Compute 18-bit BCH(18,6) version information for Versions 7–10. */
function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let bit = 17; bit >= 12; bit -= 1) {
    if ((rem >> bit) & 1) {
      rem ^= 0x1f25 << (bit - 12);
    }
  }
  return (version << 12) | rem;
}

function maskCondition(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function writeFormatInfo(
  modules: boolean[][],
  size: number,
  formatBits: number,
): void {
  for (let i = 0; i < 15; i += 1) {
    const bit = ((formatBits >> (14 - i)) & 1) === 1;
    // Copy 1: around top-left finder
    if (i < 6) modules[8][i] = bit;
    else if (i === 6) modules[8][7] = bit;
    else if (i === 7) modules[8][8] = bit;
    else if (i === 8) modules[7][8] = bit;
    else modules[14 - i][8] = bit;

    // Copy 2: bottom-left (i = 0..6) and top-right (i = 7..14)
    if (i < 7) modules[size - 1 - i][8] = bit;
    else modules[8][size - 15 + i] = bit;
  }
}

function writeVersionInfo(
  modules: boolean[][],
  reserved: boolean[][],
  size: number,
  version: number,
): void {
  if (version < 7) return;
  const bits = computeVersionBits(version);
  for (let i = 0; i < 18; i += 1) {
    const bit = ((bits >> i) & 1) === 1;
    const row = Math.floor(i / 3);
    const col = i % 3;
    // Bottom-left 3x6 block
    modules[size - 11 + col][row] = bit;
    reserved[size - 11 + col][row] = true;
    // Top-right 6x3 block
    modules[row][size - 11 + col] = bit;
    reserved[row][size - 11 + col] = true;
  }
}

function matchesFinderLikePattern(
  line: readonly boolean[],
  start: number,
): boolean {
  // 1:1:3:1:1 followed by 4 light modules, or 4 light modules followed by 1:1:3:1:1
  const a =
    line[start] &&
    !line[start + 1] &&
    line[start + 2] &&
    line[start + 3] &&
    line[start + 4] &&
    !line[start + 5] &&
    line[start + 6] &&
    !line[start + 7] &&
    !line[start + 8] &&
    !line[start + 9] &&
    !line[start + 10];
  if (a) return true;
  return (
    !line[start] &&
    !line[start + 1] &&
    !line[start + 2] &&
    !line[start + 3] &&
    line[start + 4] &&
    !line[start + 5] &&
    line[start + 6] &&
    line[start + 7] &&
    line[start + 8] &&
    !line[start + 9] &&
    line[start + 10]
  );
}

function computeMaskPenalty(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: 5 or more consecutive same-color modules in any row or column.
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of the same color.
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r][c];
      if (
        v === modules[r][c + 1] &&
        v === modules[r + 1][c] &&
        v === modules[r + 1][c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns in rows and columns.
  for (let r = 0; r < size; r += 1) {
    const row = modules[r];
    for (let c = 0; c <= size - 11; c += 1) {
      if (matchesFinderLikePattern(row, c)) penalty += 40;
    }
  }
  const colBuf: boolean[] = new Array(size);
  for (let c = 0; c < size; c += 1) {
    for (let r = 0; r < size; r += 1) colBuf[r] = modules[r][c];
    for (let r = 0; r <= size - 11; r += 1) {
      if (matchesFinderLikePattern(colBuf, r)) penalty += 40;
    }
  }

  // Rule 4: Dark/light ratio balance around 50%.
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) darkCount += 1;
    }
  }
  const total = size * size;
  const darkPercent = (darkCount * 100) / total;
  penalty += Math.floor(Math.abs(darkPercent - 50) / 5) * 10;

  return penalty;
}

/**
 * Generate a deterministic QR Code matrix (Byte mode, ECC Level M, auto
 * Version 1–10) for the given text. Empty strings safely encode as a valid
 * Version 1 matrix; overly long inputs are UTF-8 boundary truncated to fit
 * Version 10 capacity (213 bytes).
 */
export function generateQrMatrix(text: string): QrMatrix {
  const maxCapacity = VERSION_SPECS_M[VERSION_SPECS_M.length - 1].byteCapacity;
  const bytes = encodeUtf8Bounded(text ?? "", maxCapacity);
  const spec = pickVersionSpec(bytes.length);
  const size = spec.version * 4 + 17;

  const baseModules: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );
  const reserved: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );

  const setFixed = (r: number, c: number, val: boolean) => {
    baseModules[r][c] = val;
    reserved[r][c] = true;
  };

  const placeFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const on =
          dr >= 0 &&
          dr <= 6 &&
          dc >= 0 &&
          dc <= 6 &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFixed(r, c, on);
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Alignment patterns BEFORE timing patterns so Version 7–10 edge alignment
  // patterns centered on row/col 6 are not skipped as already reserved.
  const centers = ALIGNMENT_CENTERS[spec.version];
  for (const r0 of centers) {
    for (const c0 of centers) {
      if (reserved[r0][c0]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const on = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFixed(r0 + dr, c0 + dc, on);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const val = i % 2 === 0;
    if (!reserved[6][i]) setFixed(6, i, val);
    if (!reserved[i][6]) setFixed(i, 6, val);
  }

  // Dark module and reserved format information strips
  setFixed(size - 8, 8, true);
  for (let i = 0; i < 9; i += 1) {
    if (!reserved[8][i]) reserved[8][i] = true;
    if (!reserved[i][8]) reserved[i][8] = true;
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][size - 1 - i] = true;
    reserved[size - 1 - i][8] = true;
  }

  // Version information (Versions 7–10)
  writeVersionInfo(baseModules, reserved, size, spec.version);

  // Place unmasked data bits in zigzag order
  const data = encodeCodewords(bytes, spec);
  let bitIdx = 0;
  let dir = -1;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let i = 0; i < size; i += 1) {
      const r = dir === -1 ? size - 1 - i : i;
      for (const dc of [0, -1]) {
        const c = col + dc;
        if (reserved[r][c]) continue;
        const byteI = bitIdx >> 3;
        const bit =
          byteI < data.length ? (data[byteI] >> (7 - (bitIdx & 7))) & 1 : 0;
        bitIdx += 1;
        baseModules[r][c] = bit === 1;
      }
    }
    dir = -dir;
  }

  // Evaluate all 8 mask patterns and pick the lowest-penalty candidate
  let bestModules: boolean[][] | null = null;
  let bestPenalty = Number.POSITIVE_INFINITY;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) =>
        reserved[r][c] ? val : maskCondition(mask, r, c) ? !val : val,
      ),
    );
    writeFormatInfo(candidate, size, computeFormatBitsM(mask));
    const penalty = computeMaskPenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestModules = candidate;
    }
  }

  return {
    size,
    modules: bestModules ?? baseModules,
  };
}

function escapeXmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * Render an offline QR Code as a crisp, self-contained `<svg>` string with
 * zero border-radius and integer module coordinates.
 */
export function renderQrSvg(text: string, options: QrSvgOptions = {}): string {
  const {
    size = 128,
    quietZone = 4,
    fg = DEFAULT_QR_FG,
    bg = DEFAULT_QR_BG,
    strict = false,
  } = options;
  const maxCapacity = VERSION_SPECS_M[VERSION_SPECS_M.length - 1].byteCapacity;
  if (strict && new TextEncoder().encode(text ?? "").length > maxCapacity) {
    throw new Error(`QR payload too long (max ${maxCapacity} UTF-8 bytes)`);
  }
  const qz = Math.max(0, Math.floor(quietZone));
  const { size: matrixSize, modules } = generateQrMatrix(text);
  const total = matrixSize + qz * 2;
  const safeSize = Math.max(1, Math.round(size));

  let path = "";
  for (let r = 0; r < matrixSize; r += 1) {
    for (let c = 0; c < matrixSize; c += 1) {
      if (modules[r][c]) {
        path += `M${c + qz},${r + qz}h1v1h-1z`;
      }
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${safeSize}" height="${safeSize}" ` +
    `viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR Code">` +
    `<rect width="${total}" height="${total}" fill="${escapeXmlAttr(bg)}"/>` +
    `<path d="${path}" fill="${escapeXmlAttr(fg)}"/>` +
    `</svg>`
  );
}

/**
 * Render an offline QR Code as a `data:image/svg+xml;charset=utf-8,...` Data URL
 * suitable for `<img src={...}>`.
 */
export function renderQrSvgDataUrl(
  text: string,
  options?: QrSvgOptions,
): string {
  const svg = renderQrSvg(text, options);
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/**
 * Draw an offline QR Code directly onto a 2D Canvas context at `(x, y)` with
 * crisp pixel-snapped edges and zero rounded corners.
 */
export function drawQrToCanvas(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  drawSize: number,
  options: QrCanvasOptions = {},
): void {
  const { quietZone = 4, fg = DEFAULT_QR_FG, bg = DEFAULT_QR_BG } = options;
  const qz = Math.max(0, Math.floor(quietZone));
  const { size: matrixSize, modules } = generateQrMatrix(text);
  const total = matrixSize + qz * 2;
  const cell = drawSize / total;

  ctx.save();
  ctx.fillStyle = bg;
  ctx.fillRect(
    Math.round(x),
    Math.round(y),
    Math.round(drawSize),
    Math.round(drawSize),
  );

  ctx.fillStyle = fg;
  for (let r = 0; r < matrixSize; r += 1) {
    for (let c = 0; c < matrixSize; c += 1) {
      if (!modules[r][c]) continue;
      const x0 = Math.round(x + (c + qz) * cell);
      const y0 = Math.round(y + (r + qz) * cell);
      const x1 = Math.round(x + (c + qz + 1) * cell);
      const y1 = Math.round(y + (r + qz + 1) * cell);
      ctx.fillRect(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
    }
  }
  ctx.restore();
}
