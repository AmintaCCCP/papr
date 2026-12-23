// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import HtmlSelectorFields, {
  type HtmlSelectorField,
  type HtmlSelectorValues,
} from "./HtmlSelectorFields";

const EMPTY_VALUES: HtmlSelectorValues = {
  itemSelector: "",
  titleSelector: "",
  linkSelector: "",
  linkAttr: "",
  summarySelector: "",
  dateSelector: "",
  imageSelector: "",
};

const POPULATED_VALUES: HtmlSelectorValues = {
  itemSelector: "article.post",
  titleSelector: "h2 a",
  linkSelector: "h2 a",
  linkAttr: "href",
  summarySelector: "p.excerpt",
  dateSelector: "time",
  imageSelector: "img.cover",
};

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  cleanup();
});

describe("HtmlSelectorFields", () => {
  it("renders all 7 selector fields with labels, values, wide class on imageSelector, and invokes onChange", () => {
    const onChange = vi.fn();
    const { container, getByLabelText } = render(
      <HtmlSelectorFields values={POPULATED_VALUES} onChange={onChange} />,
    );

    const grid = container.querySelector(".html-selector-grid");
    expect(grid).toBeTruthy();

    const fieldCases: Array<{
      field: HtmlSelectorField;
      label: string;
      initial: string;
      next: string;
      wide?: boolean;
    }> = [
      {
        field: "itemSelector",
        label: "Item selector",
        initial: "article.post",
        next: "div.entry",
      },
      {
        field: "titleSelector",
        label: "Title selector",
        initial: "h2 a",
        next: "h3.title",
      },
      {
        field: "linkSelector",
        label: "Link selector",
        initial: "h2 a",
        next: "a.permalink",
      },
      {
        field: "linkAttr",
        label: "Link attribute",
        initial: "href",
        next: "data-url",
      },
      {
        field: "summarySelector",
        label: "Summary selector",
        initial: "p.excerpt",
        next: "div.summary",
      },
      {
        field: "dateSelector",
        label: "Date selector",
        initial: "time",
        next: "span.date",
      },
      {
        field: "imageSelector",
        label: "Image selector",
        initial: "img.cover",
        next: "figure img",
        wide: true,
      },
    ];

    const ids = new Set<string>();
    for (const testCase of fieldCases) {
      const input = getByLabelText(testCase.label) as HTMLInputElement;
      expect(input.value).toBe(testCase.initial);
      expect(input.id).toBeTruthy();
      ids.add(input.id);
      expect(input.className).toBe("modal-input html-mono-input");
      expect(input.getAttribute("autocomplete")).toBe("off");
      expect(input.getAttribute("autocorrect")).toBe("off");
      expect(input.getAttribute("autocapitalize")).toBe("off");
      expect(input.getAttribute("spellcheck")).toBe("false");

      const wrapper = input.closest(".html-field");
      expect(wrapper).toBeTruthy();
      expect(wrapper?.classList.contains("html-field-wide")).toBe(
        Boolean(testCase.wide),
      );

      fireEvent.change(input, { target: { value: testCase.next } });
      expect(onChange).toHaveBeenCalledWith(testCase.field, testCase.next);
    }

    expect(ids.size).toBe(7);
    expect(onChange).toHaveBeenCalledTimes(7);
  });

  it("applies idPrefix to generate deterministic id/htmlFor bindings", () => {
    const { container, getByLabelText } = render(
      <HtmlSelectorFields
        values={EMPTY_VALUES}
        onChange={vi.fn()}
        idPrefix="edit"
      />,
    );

    const expectedIds: Array<[string, string]> = [
      ["Item selector", "edit-item-sel"],
      ["Title selector", "edit-title-sel"],
      ["Link selector", "edit-link-sel"],
      ["Link attribute", "edit-link-attr"],
      ["Summary selector", "edit-summary-sel"],
      ["Date selector", "edit-date-sel"],
      ["Image selector", "edit-image-sel"],
    ];

    for (const [labelText, expectedId] of expectedIds) {
      const input = getByLabelText(labelText) as HTMLInputElement;
      expect(input.id).toBe(expectedId);
      const label = container.querySelector(`label[for="${expectedId}"]`);
      expect(label).toBeTruthy();
    }
  });

  it("disables all 7 inputs when disabled is true", () => {
    const { container } = render(
      <HtmlSelectorFields values={EMPTY_VALUES} onChange={vi.fn()} disabled />,
    );

    const inputs = Array.from(
      container.querySelectorAll<HTMLInputElement>("input"),
    );
    expect(inputs).toHaveLength(7);
    for (const input of inputs) {
      expect(input.disabled).toBe(true);
    }
  });
});
