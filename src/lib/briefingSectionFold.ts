export interface BriefingSection {
  id: string;
  title: string;
  bodyMarkdown: string;
  previewText: string;
}

export interface ParsedBriefingSections {
  leadMarkdown: string;
  sections: BriefingSection[];
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const H2_RE = /^##(?!#)\s+(.+?)\s*#*\s*$/;

function stripMarkdownToPreview(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const parts: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const rawLine of lines) {
    const fenceMatch = rawLine.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) continue;
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const cleaned = trimmed
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/^>\s?/, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[`*_~]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) {
      parts.push(cleaned);
      if (parts.join(" ").length >= 120) break;
    }
  }

  const joined = parts.join(" · ").trim();
  if (joined.length <= 110) return joined;
  return `${joined.slice(0, 107).trimEnd()}…`;
}

/**
 * Split briefing Markdown into an optional lead block and themed `##` sections.
 * Ignores `##` lines inside fenced code blocks (backticks or tildes).
 */
export function parseBriefingSections(
  markdown: string,
): ParsedBriefingSections {
  if (!markdown?.trim()) {
    return { leadMarkdown: "", sections: [] };
  }

  const lines = markdown.split(/\r?\n/);
  const leadLines: string[] = [];
  const rawSections: Array<{ title: string; bodyLines: string[] }> = [];
  let current: { title: string; bodyLines: string[] } | null = null;

  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = line.match(FENCE_RE);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      if (current) {
        current.bodyLines.push(line);
      } else {
        leadLines.push(line);
      }
      continue;
    }

    if (!inFence) {
      const h2Match = line.match(H2_RE);
      if (h2Match) {
        if (current) {
          rawSections.push(current);
        }
        current = {
          title: h2Match[1].trim(),
          bodyLines: [],
        };
        continue;
      }
    }

    if (current) {
      current.bodyLines.push(line);
    } else {
      leadLines.push(line);
    }
  }

  if (current) {
    rawSections.push(current);
  }

  const sections: BriefingSection[] = rawSections.map((sec, idx) => {
    const bodyMarkdown = sec.bodyLines.join("\n").trim();
    return {
      id: `briefing-sec-${idx}`,
      title: sec.title,
      bodyMarkdown,
      previewText: stripMarkdownToPreview(bodyMarkdown),
    };
  });

  return {
    leadMarkdown: leadLines.join("\n").trim(),
    sections,
  };
}
