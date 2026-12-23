import { useId } from "react";
import { useTranslation } from "react-i18next";
import { NO_AUTOCORRECT } from "../lib/inputProps";

export interface HtmlSelectorValues {
  itemSelector: string;
  titleSelector: string;
  linkSelector: string;
  linkAttr: string;
  summarySelector: string;
  dateSelector: string;
  imageSelector: string;
}

export type HtmlSelectorField = keyof HtmlSelectorValues;

export interface HtmlSelectorFieldsProps {
  values: HtmlSelectorValues;
  onChange: (field: HtmlSelectorField, value: string) => void;
  disabled?: boolean;
  idPrefix?: string;
}

interface SelectorFieldConfig {
  key: HtmlSelectorField;
  idSuffix: string;
  labelKey: string;
  placeholderKey: string;
  wide?: boolean;
}

const SELECTOR_FIELDS: readonly SelectorFieldConfig[] = [
  {
    key: "itemSelector",
    idSuffix: "item-sel",
    labelKey: "addFeed.htmlItemSelectorLabel",
    placeholderKey: "addFeed.htmlItemSelectorPlaceholder",
  },
  {
    key: "titleSelector",
    idSuffix: "title-sel",
    labelKey: "addFeed.htmlTitleSelectorLabel",
    placeholderKey: "addFeed.htmlTitleSelectorPlaceholder",
  },
  {
    key: "linkSelector",
    idSuffix: "link-sel",
    labelKey: "addFeed.htmlLinkSelectorLabel",
    placeholderKey: "addFeed.htmlLinkSelectorPlaceholder",
  },
  {
    key: "linkAttr",
    idSuffix: "link-attr",
    labelKey: "addFeed.htmlLinkAttrLabel",
    placeholderKey: "addFeed.htmlLinkAttrPlaceholder",
  },
  {
    key: "summarySelector",
    idSuffix: "summary-sel",
    labelKey: "addFeed.htmlSummarySelectorLabel",
    placeholderKey: "addFeed.htmlSummarySelectorPlaceholder",
  },
  {
    key: "dateSelector",
    idSuffix: "date-sel",
    labelKey: "addFeed.htmlDateSelectorLabel",
    placeholderKey: "addFeed.htmlDateSelectorPlaceholder",
  },
  {
    key: "imageSelector",
    idSuffix: "image-sel",
    labelKey: "addFeed.htmlImageSelectorLabel",
    placeholderKey: "addFeed.htmlImageSelectorPlaceholder",
    wide: true,
  },
];

export default function HtmlSelectorFields({
  values,
  onChange,
  disabled,
  idPrefix,
}: HtmlSelectorFieldsProps) {
  const { t } = useTranslation();
  const autoPrefix = useId();
  const prefix = idPrefix || autoPrefix;

  return (
    <div className="html-selector-grid">
      {SELECTOR_FIELDS.map((field) => {
        const inputId = `${prefix}-${field.idSuffix}`;
        return (
          <div
            key={field.key}
            className={`html-field${field.wide ? " html-field-wide" : ""}`}
          >
            <label className="html-field-label" htmlFor={inputId}>
              {t(field.labelKey)}
            </label>
            <input
              id={inputId}
              className="modal-input html-mono-input"
              type="text"
              disabled={disabled}
              placeholder={t(field.placeholderKey)}
              {...NO_AUTOCORRECT}
              value={values[field.key]}
              onChange={(e) => onChange(field.key, e.target.value)}
            />
          </div>
        );
      })}
    </div>
  );
}
