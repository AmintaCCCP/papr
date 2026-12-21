// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { usePlayer } from "./player";

describe("usePlayer store (audio + tts)", () => {
  beforeEach(() => {
    localStorage.clear();
    usePlayer.getState().close();
    usePlayer.getState().setRate(1);
    usePlayer.getState().setVoiceUri("");
    usePlayer.getState().setAutoScroll(true);
  });

  it("toggles play/pause for the same TTS article and resets when switching tracks", () => {
    const ttsTrack = {
      kind: "tts" as const,
      articleId: 10,
      title: "Article Ten",
      feedTitle: "Editorial",
      sentences: ["One.", "Two.", "Three."],
      bodyVersion: "<p>One. Two. Three.</p>",
    };

    usePlayer.getState().play(ttsTrack);
    expect(usePlayer.getState().track?.kind).toBe("tts");
    expect(usePlayer.getState().playing).toBe(true);
    expect(usePlayer.getState().sentenceIndex).toBe(0);

    // Same TTS article + bodyVersion toggles playing state.
    usePlayer.getState().play(ttsTrack);
    expect(usePlayer.getState().playing).toBe(false);

    // Jumping to a sentence resumes playback at that index.
    usePlayer.getState().jumpToSentence(2);
    expect(usePlayer.getState().sentenceIndex).toBe(2);
    expect(usePlayer.getState().playing).toBe(true);

    // Stepping clamps within [0, sentences.length - 1].
    usePlayer.getState().stepSentence(5);
    expect(usePlayer.getState().sentenceIndex).toBe(2);
    usePlayer.getState().stepSentence(-1);
    expect(usePlayer.getState().sentenceIndex).toBe(1);

    // Switching to an audio enclosure replaces the TTS track cleanly.
    usePlayer.getState().play({
      kind: "audio",
      articleId: 11,
      title: "Episode 11",
      feedTitle: "Podcast",
      src: "https://example.com/ep11.mp3",
    });
    expect(usePlayer.getState().track?.kind).toBe("audio");
    expect(usePlayer.getState().playing).toBe(true);
    expect(usePlayer.getState().sentenceIndex).toBe(0);
  });

  it("persists shared rate, voiceUri, and autoScroll preferences to localStorage", () => {
    usePlayer.getState().setRate(1.5);
    usePlayer.getState().setVoiceUri("en-us-alex");
    usePlayer.getState().setAutoScroll(false);

    expect(localStorage.getItem("player.rate")).toBe("1.5");
    expect(localStorage.getItem("player.ttsVoiceUri")).toBe("en-us-alex");
    expect(localStorage.getItem("player.ttsAutoScroll")).toBe("false");
    expect(usePlayer.getState().rate).toBe(1.5);
    expect(usePlayer.getState().voiceUri).toBe("en-us-alex");
    expect(usePlayer.getState().autoScroll).toBe(false);
  });

  it("supports briefing TTS tracks and distinguishes them from article TTS tracks", () => {
    const briefingTrack = {
      kind: "tts" as const,
      briefingId: 42,
      title: "Morning Briefing",
      feedTitle: "AI Briefing",
      sentences: ["First takeaway.", "Second takeaway."],
      bodyVersion: "briefing:42:35",
    };

    usePlayer.getState().play(briefingTrack);
    const active = usePlayer.getState().track;
    expect(active?.kind).toBe("tts");
    expect(usePlayer.getState().playing).toBe(true);
    if (active?.kind === "tts") {
      expect(active.briefingId).toBe(42);
      expect(active.articleId).toBeUndefined();
    }

    // Re-playing the same briefing track toggles play/pause.
    usePlayer.getState().play(briefingTrack);
    expect(usePlayer.getState().playing).toBe(false);

    // Switching to another briefing replaces the track and resets sentenceIndex.
    usePlayer.getState().jumpToSentence(1);
    expect(usePlayer.getState().sentenceIndex).toBe(1);
    usePlayer.getState().play({
      ...briefingTrack,
      briefingId: 43,
      bodyVersion: "briefing:43:35",
    });
    expect(usePlayer.getState().playing).toBe(true);
    expect(usePlayer.getState().sentenceIndex).toBe(0);
    const nextTrack = usePlayer.getState().track;
    if (nextTrack?.kind === "tts") {
      expect(nextTrack.briefingId).toBe(43);
    }
  });

  it("updates chapters on the active audio track via setTrackChapters", () => {
    usePlayer.getState().play({
      kind: "audio",
      articleId: 77,
      title: "Episode 77",
      feedTitle: "Podcast",
      src: "https://example.com/ep77.mp3",
    });
    const chapters = [
      { startSec: 0, title: "Intro" },
      { startSec: 180, title: "Main Topic" },
    ];
    usePlayer.getState().setTrackChapters(77, chapters);
    const track = usePlayer.getState().track;
    expect(track?.kind).toBe("audio");
    if (track?.kind === "audio") {
      expect(track.chapters).toEqual(chapters);
    }
    // Non-matching articleId does not overwrite chapters.
    usePlayer
      .getState()
      .setTrackChapters(999, [{ startSec: 0, title: "Other" }]);
    const after = usePlayer.getState().track;
    if (after?.kind === "audio") {
      expect(after.chapters).toEqual(chapters);
    }
  });
});
