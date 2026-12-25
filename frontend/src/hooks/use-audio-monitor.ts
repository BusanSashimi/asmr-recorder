import { useEffect, useState } from "react";
import { hasMediaApi } from "@/lib/utils";

/**
 * Live microphone monitor: opens the default mic and exposes AnalyserNodes that
 * the UI can read (on its own rAF) to draw level meters and a waveform.
 *
 * The recorder clones this stream instead of opening the mic again. On macOS
 * every getUserMedia call makes WebKit create and, about 3s later, discard a
 * voice-processing unit; each step restarts the audio devices and freezes every
 * AudioContext clock for ~0.5s, which used to cut ~1s out of each recording.
 * Constraints (no DSP, stereo, 48k) mirror AUDIO_SAMPLE_RATE /
 * AUDIO_NUM_CHANNELS in recording-canvas.tsx, which opens its own mic only when
 * the monitor has none.
 */
const MONITOR_SAMPLE_RATE = 48000;
const MONITOR_CHANNELS = 2;

export interface AudioMonitorState {
  /** True once the mic stream + analysers are live. */
  active: boolean;
  /** Non-null if the mic could not be opened. */
  error: string | null;
  /** The open mic stream, for the recorder to clone. Always null for system audio. */
  stream: MediaStream | null;
  /** Per-channel time-domain analysers (left / right) for the level meter. */
  analyserL: AnalyserNode | null;
  analyserR: AnalyserNode | null;
  /** Down-mixed analyser for the waveform display. */
  analyserMix: AnalyserNode | null;
}

const IDLE: AudioMonitorState = {
  active: false,
  error: null,
  stream: null,
  analyserL: null,
  analyserR: null,
  analyserMix: null,
};

export function useAudioMonitor(enabled: boolean, deviceId?: string): AudioMonitorState {
  const [state, setState] = useState<AudioMonitorState>(IDLE);

  useEffect(() => {
    if (!enabled) {
      setState(IDLE);
      return;
    }
    if (!hasMediaApi("getUserMedia")) {
      setState({ ...IDLE, error: "Microphone unavailable in this environment" });
      return;
    }

    let cancelled = false;
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    let removeGestureResume: (() => void) | null = null;

    const teardown = () => {
      removeGestureResume?.();
      removeGestureResume = null;
      stream?.getTracks().forEach((t) => t.stop());
      stream = null;
      ctx?.close().catch(() => {});
      ctx = null;
    };

    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: MONITOR_CHANNELS,
            sampleRate: MONITOR_SAMPLE_RATE,
          },
        });
        if (cancelled) return teardown();

        ctx = new AudioContext({ sampleRate: MONITOR_SAMPLE_RATE });
        if (ctx.sampleRate !== MONITOR_SAMPLE_RATE) {
          console.warn(
            `[AudioMonitor] AudioContext rate clamped to ${ctx.sampleRate}Hz (requested ${MONITOR_SAMPLE_RATE}).`,
          );
        }
        const source = ctx.createMediaStreamSource(stream);

        // WebKit doesn't reliably honor channelCount:2 and most built-in mics
        // are mono, so read back what we actually got (mirrors recording-canvas).
        const settings = stream.getAudioTracks()[0]?.getSettings();
        const channelCount = settings?.channelCount;

        const analyserL = ctx.createAnalyser();
        const analyserR = ctx.createAnalyser();
        for (const a of [analyserL, analyserR]) {
          a.fftSize = 1024;
          a.smoothingTimeConstant = 0;
        }

        if (channelCount === 2) {
          // True stereo: split L/R into separate meters.
          const splitter = ctx.createChannelSplitter(2);
          source.connect(splitter);
          splitter.connect(analyserL, 0);
          splitter.connect(analyserR, 1);
        } else {
          // Mono (or unreported): a mono source through a ChannelSplitter leaves
          // the right output silent, which would show a dead R meter and falsely
          // imply a missing channel. Mirror the real signal to both meters.
          source.connect(analyserL);
          source.connect(analyserR);
          console.warn(
            `[AudioMonitor] Stereo not confirmed (channelCount=${channelCount}); mirroring mono level to both meters.`,
          );
        }

        // Down-mixed analyser for the spectrum. Smoothing steadies the bars;
        // the dB window is tuned for quiet ASMR so bars aren't all near-zero.
        const analyserMix = ctx.createAnalyser();
        analyserMix.fftSize = 2048;
        analyserMix.smoothingTimeConstant = 0.8;
        analyserMix.minDecibels = -90;
        analyserMix.maxDecibels = -30;
        source.connect(analyserMix);

        // Pull the graph without making the mic audible (no feedback). A leaf
        // analyser isn't guaranteed to be processed in every engine, so route
        // the source through a muted gain node to the destination.
        const silent = ctx.createGain();
        silent.gain.value = 0;
        source.connect(silent);
        silent.connect(ctx.destination);

        // AudioContext may start suspended without a user gesture (the monitor
        // can mount on load). Resume now, and once on the next interaction.
        ctx.resume().catch(() => {});
        if (ctx.state === "suspended") {
          const resume = () => ctx?.resume().catch(() => {});
          window.addEventListener("pointerdown", resume, { once: true });
          window.addEventListener("keydown", resume, { once: true });
          removeGestureResume = () => {
            window.removeEventListener("pointerdown", resume);
            window.removeEventListener("keydown", resume);
          };
        }

        if (cancelled) return teardown();
        setState({ active: true, error: null, stream, analyserL, analyserR, analyserMix });
      } catch (e) {
        if (!cancelled) setState({ ...IDLE, error: String(e) });
        teardown();
      }
    })();

    return () => {
      cancelled = true;
      setState(IDLE);
      teardown();
    };
  }, [enabled, deviceId]);

  return state;
}
