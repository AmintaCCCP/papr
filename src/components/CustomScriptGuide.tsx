import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import Icon from "./Icon";

type TemplateLang = "python" | "node" | "shell";

const STARTER_TEMPLATES: Record<
  TemplateLang,
  { filename: string; code: string }
> = {
  python: {
    filename: "my_feed.py",
    code: `#!/usr/bin/env python3
import json
import sys

limit = 10
if "--limit" in sys.argv:
    idx = sys.argv.index("--limit")
    if idx + 1 < len(sys.argv):
        limit = max(1, int(sys.argv[idx + 1]))

items = [
    {
        "id": "item-1",
        "url": "https://example.com/posts/1",
        "title": "Hello from Papr Custom Script",
        "content_html": "<p>Generated via JSON Feed on stdout.</p>",
        "date_published": "2026-01-01T00:00:00Z",
    }
][:limit]

print(json.dumps({
    "version": "https://jsonfeed.org/version/1.1",
    "title": "My Custom Feed",
    "home_page_url": "https://example.com",
    "items": items,
}, ensure_ascii=False))`,
  },
  node: {
    filename: "my_feed.js",
    code: `#!/usr/bin/env node
const args = process.argv.slice(2);
const limitIdx = args.indexOf("--limit");
const limit =
  limitIdx !== -1 && args[limitIdx + 1]
    ? Math.max(1, Number.parseInt(args[limitIdx + 1], 10) || 10)
    : 10;

const items = [
  {
    id: "item-1",
    url: "https://example.com/posts/1",
    title: "Hello from Papr Custom Script",
    content_html: "<p>Generated via JSON Feed on stdout.</p>",
    date_published: "2026-01-01T00:00:00Z",
  },
].slice(0, limit);

console.log(JSON.stringify({
  version: "https://jsonfeed.org/version/1.1",
  title: "My Custom Feed",
  home_page_url: "https://example.com",
  items,
}));`,
  },
  shell: {
    filename: "my_feed.sh",
    code: `#!/bin/sh
cat <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>My Custom Feed</title>
    <link>https://example.com</link>
    <description>Generated from a local shell script</description>
    <item>
      <guid>item-1</guid>
      <title>Hello from Papr Custom Script</title>
      <link>https://example.com/posts/1</link>
      <description><![CDATA[<p>Generated via RSS 2.0 on stdout.</p>]]></description>
      <pubDate>Thu, 01 Jan 2026 00:00:00 GMT</pubDate>
    </item>
  </channel>
</rss>
EOF`,
  },
};

export default function CustomScriptGuide() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [lang, setLang] = useState<TemplateLang>("python");
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const panelId = useId();

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const template = STARTER_TEMPLATES[lang];

  const handleCopy = async () => {
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(template.code);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts; ignore silently.
    }
  };

  const handleSelectLang = (next: TemplateLang) => {
    setLang(next);
    setCopied(false);
  };

  return (
    <section
      className="script-guide"
      aria-label={t("addFeed.scriptGuideTitle")}
    >
      <button
        type="button"
        className="script-guide-toggle"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="script-guide-toggle-left">
          <Icon name="book-open" size={14} />
          <span className="script-guide-title">
            {t("addFeed.scriptGuideTitle")}
          </span>
          <span className="script-guide-subtitle">
            {t("addFeed.scriptGuideSubtitle")}
          </span>
        </span>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={14} />
      </button>

      {open && (
        <div id={panelId} className="script-guide-body">
          <div className="script-guide-grid">
            <div className="script-guide-card">
              <h3 className="script-guide-heading">
                {t("addFeed.scriptGuideRuntimeHeading")}
              </h3>
              <ul className="script-guide-list">
                <li>{t("addFeed.scriptGuideRuntimeInterpreters")}</li>
                <li>{t("addFeed.scriptGuideRuntimeArgs")}</li>
                <li>{t("addFeed.scriptGuideRuntimeEnv")}</li>
              </ul>
            </div>

            <div className="script-guide-card">
              <h3 className="script-guide-heading">
                {t("addFeed.scriptGuideOutputHeading")}
              </h3>
              <ul className="script-guide-list">
                <li>{t("addFeed.scriptGuideOutputFormat")}</li>
                <li>{t("addFeed.scriptGuideOutputLimits")}</li>
                <li>{t("addFeed.scriptGuideOutputSecurity")}</li>
              </ul>
            </div>
          </div>

          <div className="script-template-section">
            <div className="script-template-bar">
              <div className="script-template-bar-left">
                <span className="script-guide-heading">
                  {t("addFeed.scriptGuideExamplesHeading")}
                </span>
                <div
                  className="seg script-template-seg"
                  role="tablist"
                  aria-label={t("addFeed.scriptGuideExamplesHeading")}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={lang === "python"}
                    className={`seg-btn${lang === "python" ? " active" : ""}`}
                    onClick={() => handleSelectLang("python")}
                  >
                    {t("addFeed.scriptTemplatePython")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={lang === "node"}
                    className={`seg-btn${lang === "node" ? " active" : ""}`}
                    onClick={() => handleSelectLang("node")}
                  >
                    {t("addFeed.scriptTemplateNode")}
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={lang === "shell"}
                    className={`seg-btn${lang === "shell" ? " active" : ""}`}
                    onClick={() => handleSelectLang("shell")}
                  >
                    {t("addFeed.scriptTemplateShell")}
                  </button>
                </div>
              </div>

              <div className="script-template-bar-right">
                <code className="script-template-filename">
                  {template.filename}
                </code>
                <button
                  type="button"
                  className="s-btn script-copy-btn"
                  onClick={handleCopy}
                >
                  <Icon name={copied ? "check" : "copy"} size={12} />
                  {copied
                    ? t("addFeed.scriptCopied")
                    : t("addFeed.scriptCopyTemplate")}
                </button>
              </div>
            </div>

            <div className="script-template-code-wrap">
              <pre className="script-template-pre">
                <code>{template.code}</code>
              </pre>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
