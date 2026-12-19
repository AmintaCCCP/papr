import { useCallback, useEffect, useState } from "react";
import {
  getAvailableVoices,
  isSpeechSynthesisSupported,
  subscribeVoices,
} from "../lib/tts";

export interface SpeechVoicesState {
  supported: boolean;
  voices: SpeechSynthesisVoice[];
  ready: boolean;
  refresh: () => void;
}

/**
 * Subscribe to the platform's Web Speech API voice list. Browsers/webviews
 * often populate `speechSynthesis.getVoices()` asynchronously via
 * `voiceschanged`, so `ready` starts `true` only once voices arrive or after
 * a short settle window (allowing callers to distinguish "still loading" from
 * "no voices available on this platform").
 */
export function useSpeechVoices(): SpeechVoicesState {
  const supported = isSpeechSynthesisSupported();
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(() =>
    supported ? getAvailableVoices() : [],
  );
  const [ready, setReady] = useState<boolean>(
    () => !supported || voices.length > 0,
  );

  const refresh = useCallback(() => {
    if (!isSpeechSynthesisSupported()) {
      setVoices([]);
      setReady(true);
      return;
    }
    const next = getAvailableVoices();
    setVoices(next);
    if (next.length > 0) setReady(true);
  }, []);

  useEffect(() => {
    if (!supported) {
      setReady(true);
      return;
    }

    const initial = getAvailableVoices();
    if (initial.length > 0) {
      setVoices(initial);
      setReady(true);
    }

    const unsub = subscribeVoices(() => {
      const next = getAvailableVoices();
      setVoices(next);
      setReady(true);
    });

    // Some webviews populate voices lazily without firing `voiceschanged`, or
    // have zero voices installed. Poll once and settle `ready` so the UI never
    // hangs silently waiting for an event that will never fire.
    const timer = window.setTimeout(() => {
      const next = getAvailableVoices();
      setVoices(next);
      setReady(true);
    }, 450);

    return () => {
      unsub();
      window.clearTimeout(timer);
    };
  }, [supported]);

  return { supported, voices, ready, refresh };
}
