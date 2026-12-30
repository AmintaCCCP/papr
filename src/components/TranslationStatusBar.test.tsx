// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TranslationStatusBar } from "./TranslationStatusBar";

describe("TranslationStatusBar", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders translating progress and triggers cancel", () => {
    const onCancel = vi.fn();
    render(
      <TranslationStatusBar
        phase="translating"
        done={8}
        total={24}
        language="zh-CN"
        onCancel={onCancel}
        onResume={vi.fn()}
        onRetranslate={vi.fn()}
      />,
    );

    expect(screen.getByText("翻译中 8/24")).toBeTruthy();
    const cancelBtn = screen.getByRole("button", { name: "取消翻译" });
    expect(cancelBtn.textContent).toBe("取消");
    expect((cancelBtn as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(cancelBtn);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("renders stopping indicator and disables button while cancelling", () => {
    const onCancel = vi.fn();
    render(
      <TranslationStatusBar
        phase="cancelling"
        done={8}
        total={24}
        language="zh-CN"
        onCancel={onCancel}
        onResume={vi.fn()}
        onRetranslate={vi.fn()}
      />,
    );

    const stopBtn = screen.getByRole("button", { name: "正在停止…" });
    expect((stopBtn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(stopBtn);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("renders paused progress with primary resume button and secondary retranslate button", () => {
    const onResume = vi.fn();
    const onRetranslate = vi.fn();
    render(
      <TranslationStatusBar
        phase="paused"
        done={8}
        total={24}
        remaining={16}
        language="zh-CN"
        onCancel={vi.fn()}
        onResume={onResume}
        onRetranslate={onRetranslate}
      />,
    );

    expect(screen.getByText("已暂停 8/24")).toBeTruthy();
    const resumeBtn = screen.getByRole("button", {
      name: "继续翻译剩余 16 段",
    });
    expect(resumeBtn.textContent).toBe("续译（余 16 段）");
    expect(resumeBtn.className).toContain("tr-ctrl-btn-primary");

    const retranslateBtn = screen.getByRole("button", { name: "重新翻译全文" });
    expect(retranslateBtn.textContent).toBe("重译");

    fireEvent.click(resumeBtn);
    fireEvent.click(retranslateBtn);
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onRetranslate).toHaveBeenCalledTimes(1);
  });

  it("renders direct retranslate button when completed and supports legacy bilingual label", () => {
    const onRetranslate = vi.fn();
    const { rerender } = render(
      <TranslationStatusBar
        phase="done"
        language="en"
        onCancel={vi.fn()}
        onResume={vi.fn()}
        onRetranslate={onRetranslate}
      />,
    );

    const btn = screen.getByRole("button", {
      name: "Retranslate full article",
    });
    expect(btn.textContent).toBe("Retranslate");
    fireEvent.click(btn);
    expect(onRetranslate).toHaveBeenCalledTimes(1);

    rerender(
      <TranslationStatusBar
        phase="done"
        isLegacyCachedOnly
        language="ja"
        onCancel={vi.fn()}
        onResume={vi.fn()}
        onRetranslate={onRetranslate}
      />,
    );

    const legacyBtn = screen.getByRole("button", { name: "対訳を再翻訳" });
    expect(legacyBtn.textContent).toBe("対訳を再翻訳");
  });

  it("renders English and Japanese paused labels accurately", () => {
    const { rerender } = render(
      <TranslationStatusBar
        phase="paused"
        done={4}
        total={10}
        remaining={6}
        language="en-US"
        onCancel={vi.fn()}
        onResume={vi.fn()}
        onRetranslate={vi.fn()}
      />,
    );

    expect(screen.getByText("Paused 4/10")).toBeTruthy();
    expect(screen.getByText("Resume (6 left)")).toBeTruthy();
    expect(screen.getByText("Retranslate")).toBeTruthy();

    rerender(
      <TranslationStatusBar
        phase="paused"
        done={4}
        total={10}
        remaining={6}
        language="ja-JP"
        onCancel={vi.fn()}
        onResume={vi.fn()}
        onRetranslate={vi.fn()}
      />,
    );

    expect(screen.getByText("一時停止 4/10")).toBeTruthy();
    expect(screen.getByText("続きを翻訳（残り 6 件）")).toBeTruthy();
    expect(screen.getByText("再翻訳")).toBeTruthy();
  });
});
