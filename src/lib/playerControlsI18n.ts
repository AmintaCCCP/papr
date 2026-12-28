export interface PlayerControlsCopy {
  mute: string;
  unmute: string;
  volumeSlider: string;
  speedTitle: string;
  speedDecrease: string;
  speedIncrease: string;
  speedSlider: string;
  speedReset: string;
}

export function getPlayerControlsCopy(
  language: string | undefined,
): PlayerControlsCopy {
  const lang = (language ?? "en").toLowerCase();
  if (lang.startsWith("zh")) {
    return {
      mute: "静音",
      unmute: "取消静音",
      volumeSlider: "音量",
      speedTitle: "播放倍速",
      speedDecrease: "降低 0.05 倍速",
      speedIncrease: "提高 0.05 倍速",
      speedSlider: "精细调节播放倍速",
      speedReset: "重置 1×",
    };
  }
  if (lang.startsWith("ja")) {
    return {
      mute: "ミュート",
      unmute: "ミュート解除",
      volumeSlider: "音量",
      speedTitle: "再生速度",
      speedDecrease: "0.05倍速下げる",
      speedIncrease: "0.05倍速上げる",
      speedSlider: "再生速度を微調整",
      speedReset: "1×にリセット",
    };
  }
  return {
    mute: "Mute",
    unmute: "Unmute",
    volumeSlider: "Volume",
    speedTitle: "Playback speed",
    speedDecrease: "Decrease speed by 0.05x",
    speedIncrease: "Increase speed by 0.05x",
    speedSlider: "Fine-tune playback speed",
    speedReset: "Reset 1×",
  };
}
