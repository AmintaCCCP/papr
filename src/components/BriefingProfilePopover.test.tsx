// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BriefingProfilePopover } from "./BriefingProfilePopover";

afterEach(() => {
  cleanup();
});

describe("BriefingProfilePopover", () => {
  it("opens popover, selects a profile, and edits/clears focus instruction", () => {
    const onProfileChange = vi.fn();
    const onFocusInstructionChange = vi.fn();
    const onCommit = vi.fn();

    const { rerender } = render(
      <BriefingProfilePopover
        profile="default"
        focusInstruction=""
        locale="zh-CN"
        onProfileChange={onProfileChange}
        onFocusInstructionChange={onFocusInstructionChange}
        onCommit={onCommit}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: "选择简报风格与关注重点",
    });
    expect(trigger.textContent).toContain("标准总览");

    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "简报风格" })).toBeTruthy();

    const techOption = screen.getByRole("button", { name: /技术深读/ });
    fireEvent.click(techOption);
    expect(onProfileChange).toHaveBeenCalledWith("tech_deep_dive");
    expect(onCommit).toHaveBeenCalledWith("tech_deep_dive", "");

    const input = screen.getByLabelText("本次重点关注") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "关注 Rust 编译器" } });
    expect(onFocusInstructionChange).toHaveBeenCalledWith("关注 Rust 编译器");

    rerender(
      <BriefingProfilePopover
        profile="tech_deep_dive"
        focusInstruction="关注 Rust 编译器"
        locale="zh-CN"
        onProfileChange={onProfileChange}
        onFocusInstructionChange={onFocusInstructionChange}
        onCommit={onCommit}
      />,
    );

    const clearBtn = screen.getByRole("button", { name: "清空" });
    fireEvent.click(clearBtn);
    expect(onFocusInstructionChange).toHaveBeenCalledWith("");
    expect(onCommit).toHaveBeenCalledWith("tech_deep_dive", "");
  });
});
