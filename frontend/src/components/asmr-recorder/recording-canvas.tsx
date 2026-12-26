import { startFrameTicks } from "@/lib/frame-ticker";
import { createMicrophoneSource, openMicrophone } from "@/lib/microphone";
import { audioPacketSeconds, recordingTimestampUs } from "@/lib/recording-clock";
import { recordingFileStream, type Attempt } from "@/lib/recording-file";
import { ENCODE_WORKLET_CODE } from "@/lib/encode-worklet";
import {
  useEffect,
  useRef,
  useCallback,
  forwardRef,
  useImperativeHandle,
} from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type {
  Output,
  EncodedVideoPacketSource,
  EncodedAudioPacketSource,
} from "mediabunny";
import { hasMediaApi } from "@/lib/utils";
import { microphoneIssue, systemAudioIssue } from "@/lib/audio-issue";
import { errorMessage } from "@/lib/error-message";
import {
  startNativeSystemAudioStream,
  stopNativeSystemAudioStream,
} from "@/lib/native-system-audio";
import type {
  ScreenRegion,
  PipPosition,
  LayoutType,
  VideoQuality,
} from "@/types/recording";
import { VIDEO_QUALITY_BITRATES } from "@/types/recording";
import { computeSlots } from "@/lib/layouts";
import { encodeQueueLimit, H264_CODEC } from "@/lib/encoder-tuning";

interface SectionSource {
  type: "video" | "canvas" | null;
  element: HTMLVideoElement | HTMLCanvasElement | null;
  region?: ScreenRegion | null;
}

interface RecordingCanvasProps {
  /** Output width in pixels */
  outputWidth: number;
  /** Output height in pixels */
  outputHeight: number;
  /** Target frame rate */
  frameRate: number;
  /** Whether recording is currently active */
  isRecording: boolean;
  /** Callback when a frame fails to send */
  onFrameError?: (error: string) => void;
  /** Section sources (video or canvas elements for each section) */
  sectionSources: [SectionSource, SectionSource, SectionSource, SectionSource];
  /** Optional getter function to get fresh sources on each frame (preferred) */
  getSectionSources?: () => [
    SectionSource,
    SectionSource,
    SectionSource,
    SectionSource,
  ];
  /** Whether to capture microphone audio */
  captureMic: boolean;
  /** Device ID of the mic to use (undefined = OS default) */
  micDeviceId?: string;
  /** Mic stream already open for the level meter; cloned instead of reopening the mic */
  micMonitorStream: MediaStream | null;
  /** Whether to capture system audio */
  captureSystemAudio: boolean;
  /** Bundle ID to restrict system audio to one app (undefined = whole-system mix) */
  systemAudioApp?: string;
  /** Mic gain multiplier (1.0 = unity) */
  micGain: number;
  /** High-pass filter on mic input (~80 Hz) */
  micHighpass: boolean;
  /** Mute the mic source without touching the gain slider */
  micMuted: boolean;
  /** System audio gain multiplier (1.0 = unity) */
  systemAudioGain: number;
  /** Mute the system audio source without touching the gain slider */
  systemAudioMuted: boolean;
  /** Composition layout */
  layout: LayoutType;
  /** PiP overlay corner (only used when layout === "pip") */
  pipPosition: PipPosition;
  /** PiP overlay size as fraction of output width (only used when layout === "pip") */
  pipSize: number;
  /** Video quality preset — controls encoder bitrate */
  videoQuality: VideoQuality;
  /** Called after acquireAudioMix with the per-source AnalyserNodes (null on stop) */
  onAnalysersChanged?: (
    mic: AnalyserNode | null,
    sys: AnalyserNode | null,
  ) => void;
}

export interface RecordingCanvasRef {
  /** Get the composite canvas element */
  getCanvas: () => HTMLCanvasElement | null;
  /** Force a frame capture (for debugging) */
  captureFrame: () => void;
}

// Scale factor for recording canvas
const RECORDING_SCALE = 1 / 1;

// Keyframe every second. Seeking decodes from the previous keyframe, so this
// roughly halves random-seek time in the editor compared with 3s, and lossless
// trim cuts land within 1s of the drag point.
const KEYFRAME_INTERVAL_SECONDS = 1;
// Size of the pieces the MP4 is written to disk in: one every half second or so.
const FILE_CHUNK_BYTES = 1024 * 1024;
// How long a take goes on while the disk refuses its data. What cannot be written waits in
// memory, so after this the take ends and Retry Save takes over.
const WRITE_STALL_LIMIT_MS = 60_000;
// When the sound cannot be encoded although its sources were opened.
const SOUND_SETUP_FAILED = "Sound could not be set up for recording.";
// Backpressure: when the WebCodecs encoder has more than this many frames still
// queued, skip the current composite+encode tick. The limit is computed once per
// recording session via encodeQueueLimit() and stored in encodeQueueLimitRef so
// it scales with the recording resolution and fps.

// Audio encoding constants
// ASMR audio is the priority: capture in stereo (binaural cues) at a high AAC
// bitrate. 256 kbps is negligible next to the quality-based video budget.
const AUDIO_SAMPLE_RATE = 48000;
const AUDIO_NUM_CHANNELS = 2;
const AUDIO_BITRATE = 256_000;
const AAC_CODEC = "mp4a.40.2";

// Inline AudioWorklet input-recorder processor. Consumes the audio mix
// and posts per-channel Float32Arrays to the main thread for encoding. Registered
// via Blob URL to avoid bundler/CSP issues (same approach as native-system-audio.ts).
const ENCODE_WORKLET_NAME = "encode-source";

/**
 * End the take from inside the recorder. The recording context stops it the way the Stop button
 * does, so what was recorded is finished and saved; `cause` keeps the reason, which the user is
 * told with the result. Only the first failure of a take does this.
 */
function interruptTake(cause: { current: string | null }, message: string) {
  if (cause.current !== null) return;
  cause.current = message;
  window.dispatchEvent(new Event("recordingInterrupted"));
}

/** What to say when a take leaves nothing to save: why it ended by itself, if it did. */
function nothingRecorded(cause: string | null, otherwise: string) {
  return cause ? `${cause} Nothing was recorded.` : otherwise;
}

// Returns a centered source crop rect so the source fills the dest without
// distortion (analogous to CSS object-fit:cover). Returns null when source
// dimensions are unknown (caller falls back to the stretch form).
function computeCoverCrop(
  srcW: number,
  srcH: number,
  destW: number,
  destH: number,
): { sx: number; sy: number; sw: number; sh: number } | null {
  if (srcW <= 0 || srcH <= 0 || destW <= 0 || destH <= 0) return null;
  const srcAR = srcW / srcH;
  const destAR = destW / destH;
  if (srcAR > destAR) {
    // source is wider than dest: crop the sides
    const sw = srcH * destAR;
    return { sx: (srcW - sw) / 2, sy: 0, sw, sh: srcH };
  } else {
    // source is taller than dest: crop top/bottom
    const sh = srcW / destAR;
    return { sx: 0, sy: (srcH - sh) / 2, sw: srcW, sh };
  }
}

/**
 * Extract the bare AudioSpecificConfig (ASC) from an AAC decoderConfig
 * description.
 *
 * WKWebView/Safari's AudioEncoder emits `decoderConfig.description` as a full
 * MPEG-4 ES_Descriptor, but the muxer (mediabunny, like mp4-muxer before it)
 * wraps whatever it receives in its own DecoderSpecificInfo (esds). Handing it
 * the ES_Descriptor therefore produces a doubly-nested esds whose top-level
 * audioObjectType reads as 0 — no decoder (ffmpeg, CoreAudio/QuickTime) can open
 * the track. We descend the descriptor tree to the DecoderSpecificInfo (tag 0x05)
 * payload so the muxer wraps it once.
 *
 * Chrome already provides the bare ASC (which starts with the audioObjectType
 * bits, not a descriptor tag), so we return null and leave its metadata as-is.
 */
const extractAudioSpecificConfig = (
  description: ArrayBufferView | ArrayBufferLike,
): Uint8Array | null => {
  const bytes = ArrayBuffer.isView(description)
    ? new Uint8Array(
        description.buffer,
        description.byteOffset,
        description.byteLength,
      )
    : new Uint8Array(description);

  // Only wrapped descriptors need fixing; a bare ASC starts with a value < 0x03.
  const first = bytes[0];
  if (first !== 0x03 && first !== 0x04 && first !== 0x05) return null;

  // Read an MPEG-4 "expandable" size (7 bits per byte, high bit = continue).
  const readLen = (buf: Uint8Array, at: number): [number, number] => {
    let size = 0;
    let i = at;
    for (let k = 0; k < 4; k++) {
      const b = buf[i++];
      size = (size << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    return [size, i];
  };

  // Find the DecoderSpecificInfo (tag 0x05) payload, descending through
  // ES_Descriptor (0x03) and DecoderConfigDescriptor (0x04).
  const findDsi = (buf: Uint8Array): Uint8Array | null => {
    let i = 0;
    while (i < buf.length) {
      const tag = buf[i++];
      const [size, contentStart] = readLen(buf, i);
      const end = Math.min(contentStart + size, buf.length);
      if (tag === 0x05) return buf.subarray(contentStart, end);
      if (tag === 0x03) {
        // ES_Descriptor: ES_ID(2) + flags(1) + optional fields, then children.
        let p = contentStart + 2;
        const flags = buf[p++];
        if (flags & 0x80) p += 2; // streamDependenceFlag
        if (flags & 0x40) p += 1 + buf[p]; // URL_Flag (length-prefixed string)
        if (flags & 0x20) p += 2; // OCRstreamFlag
        return findDsi(buf.subarray(p, end));
      }
      if (tag === 0x04) {
        // DecoderConfigDescriptor: 13 fixed bytes, then children.
        return findDsi(buf.subarray(contentStart + 13, end));
      }
      i = end; // unknown descriptor — skip
    }
    return null;
  };

  const asc = findDsi(bytes);
  return asc && asc.length > 0 && asc.length < bytes.length ? asc : null;
};

/**
 * RecordingCanvas - Composites section sources using the active layout and records to MP4.
 *
 * Uses WebCodecs API + mediabunny for hardware-accelerated H.264 MP4 output.
 * Falls back to MediaRecorder (WebM) if WebCodecs is unavailable.
 */
export const RecordingCanvas = forwardRef<
  RecordingCanvasRef,
  RecordingCanvasProps
>(function RecordingCanvas(
  {
    outputWidth,
    outputHeight,
    frameRate,
    isRecording,
    onFrameError,
    sectionSources,
    getSectionSources,
    captureMic,
    micDeviceId,
    micMonitorStream,
    captureSystemAudio,
    systemAudioApp,
    micGain,
    micHighpass,
    micMuted,
    systemAudioGain,
    systemAudioMuted,
    layout,
    pipPosition,
    pipSize,
    videoQuality,
    onAnalysersChanged,
  },
  ref,
) {
  const recordingWidth = Math.floor(outputWidth * RECORDING_SCALE);
  const recordingHeight = Math.floor(outputHeight * RECORDING_SCALE);
  const videoBitrate = VIDEO_QUALITY_BITRATES[videoQuality];

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const ctxRef = useRef<CanvasRenderingContext2D | null>(null);
  const stopFrameTicksRef = useRef<(() => void) | null>(null);
  const droppedFrameCountRef = useRef<number>(0);
  const encodeQueueLimitRef = useRef(4); // updated at record start via encodeQueueLimit()
  const recordingStartTimeRef = useRef<number>(0);
  const frameCountRef = useRef<number>(0);
  const lastFrameTimeRef = useRef<number>(0);
  const watchdogIntervalRef = useRef<number | null>(null);
  const sectionSourcesRef =
    useRef<[SectionSource, SectionSource, SectionSource, SectionSource]>(
      sectionSources,
    );
  const getSectionSourcesRef = useRef(getSectionSources);
  const recordingWidthRef = useRef(recordingWidth);
  const recordingHeightRef = useRef(recordingHeight);
  const frameRateRef = useRef(frameRate);
  const onFrameErrorRef = useRef(onFrameError);

  // WebCodecs refs (primary path - produces MP4)
  const videoEncoderRef = useRef<VideoEncoder | null>(null);
  const muxerRef = useRef<{
    output: Output;
    videoSource: EncodedVideoPacketSource;
    audioSource: EncodedAudioPacketSource | null;
    videoTail: Promise<void>;
    audioTail: Promise<void>;
    firstVideo: boolean;
    firstAudio: boolean;
  } | null>(null);
  const useWebCodecsRef = useRef<boolean>(false);
  const muxedChunkCountRef = useRef<number>(0);

  // MediaRecorder refs (fallback - produces WebM)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);

  // Audio recording refs
  const audioEncoderRef = useRef<AudioEncoder | null>(null);
  const captureReadyRef = useRef(false);
  // Why the take ended by itself, if it did (see interruptTake).
  const interruptionRef = useRef<string | null>(null);
  // Why sound that was asked for cannot be recorded, found while a take starts. The start then
  // ends: without this the take would be missing that sound with no sign of it.
  const soundFailureRef = useRef<string | null>(null);
  const audioClockStartRef = useRef(0);
  const firstAudioInputUsRef = useRef<number | null>(null);
  const lastVideoTimestampRef = useRef(-1);
  const timingRef = useRef<Record<string, number | string>>({});
  const audioStreamRef = useRef<MediaStream | null>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const audioProcessingCleanupRef = useRef<(() => void) | null>(null);
  const nativeSystemAudioCleanupRef = useRef<(() => void) | null>(null);
  const micGainNodeRef = useRef<GainNode | null>(null);
  const micHighpassNodeRef = useRef<BiquadFilterNode | null>(null);
  const systemAudioGainNodeRef = useRef<GainNode | null>(null);
  // Leaf AnalyserNodes for record-time per-source metering (passive — no effect on mix)
  const micRecAnalyserRef = useRef<AnalyserNode | null>(null);
  const sysRecAnalyserRef = useRef<AnalyserNode | null>(null);
  const onAnalysersChangedRef = useRef(onAnalysersChanged);
  // Audio bitrate instrumentation — tracks effective kbps to verify CBR behavior.
  const audioBytesAccRef = useRef(0);
  const audioLogWindowStartRef = useRef(-1); // chunk.timestamp of window start (-1 = unset)
  const captureMicRef = useRef(captureMic);
  const micDeviceIdRef = useRef(micDeviceId);
  const micMonitorStreamRef = useRef(micMonitorStream);
  const captureSystemAudioRef = useRef(captureSystemAudio);
  const systemAudioAppRef = useRef(systemAudioApp);
  const micGainRef = useRef(micGain);
  const micHighpassRef = useRef(micHighpass);
  const micMutedRef = useRef(micMuted);
  const systemAudioGainRef = useRef(systemAudioGain);
  const systemAudioMutedRef = useRef(systemAudioMuted);
  const layoutRef = useRef(layout);
  const pipPositionRef = useRef(pipPosition);
  const pipSizeRef = useRef(pipSize);

  // Update refs when props change
  useEffect(() => {
    sectionSourcesRef.current = sectionSources;
    getSectionSourcesRef.current = getSectionSources;
    recordingWidthRef.current = recordingWidth;
    recordingHeightRef.current = recordingHeight;
    frameRateRef.current = frameRate;
    onFrameErrorRef.current = onFrameError;
    onAnalysersChangedRef.current = onAnalysersChanged;
    captureMicRef.current = captureMic;
    micDeviceIdRef.current = micDeviceId;
    micMonitorStreamRef.current = micMonitorStream;
    captureSystemAudioRef.current = captureSystemAudio;
    systemAudioAppRef.current = systemAudioApp;
    micGainRef.current = micGain;
    micHighpassRef.current = micHighpass;
    micMutedRef.current = micMuted;
    systemAudioGainRef.current = systemAudioGain;
    systemAudioMutedRef.current = systemAudioMuted;
    layoutRef.current = layout;
    pipPositionRef.current = pipPosition;
    pipSizeRef.current = pipSize;
    // Live-update gain nodes if recording is already active (smooth ramp, no clicks).
    // Mute overrides the gain slider: effective gain is 0 when muted, slider value otherwise.
    const t = audioContextRef.current?.currentTime ?? 0;
    micGainNodeRef.current?.gain.setTargetAtTime(
      micMuted ? 0 : micGain,
      t,
      0.02,
    );
    systemAudioGainNodeRef.current?.gain.setTargetAtTime(
      systemAudioMuted ? 0 : systemAudioGain,
      t,
      0.02,
    );
    // Toggle the high-pass filter by switching type — "allpass" passes everything unchanged.
    if (micHighpassNodeRef.current) {
      micHighpassNodeRef.current.type = micHighpass ? "highpass" : "allpass";
    }
  }, [
    sectionSources,
    getSectionSources,
    recordingWidth,
    recordingHeight,
    frameRate,
    onFrameError,
    onAnalysersChanged,
    captureMic,
    micDeviceId,
    micMonitorStream,
    captureSystemAudio,
    systemAudioApp,
    micGain,
    micHighpass,
    micMuted,
    systemAudioGain,
    systemAudioMuted,
    layout,
    pipPosition,
    pipSize,
  ]);

  // Expose methods via ref
  useImperativeHandle(ref, () => ({
    getCanvas: () => canvasRef.current,
    captureFrame: () => updateFrame(),
  }));

  /**
   * Draw a single section onto the composite canvas
   */
  const drawSection = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      source: SectionSource,
      destX: number,
      destY: number,
      destWidth: number,
      destHeight: number,
      fit: "fill" | "cover" = "fill",
    ) => {
      if (!source.element || source.type === null) {
        ctx.fillStyle = "#1a1a1a";
        ctx.fillRect(destX, destY, destWidth, destHeight);
        return;
      }

      try {
        if (source.type === "video") {
          const video = source.element as HTMLVideoElement;
          if (video.readyState >= video.HAVE_CURRENT_DATA) {
            if (source.region) {
              // Cropped screen capture: draw only the selected region straight
              // from the live source video using the 9-arg source-rect form, so
              // the recording reads the source directly instead of an
              // rAF-driven intermediate canvas (which freezes when the window
              // is occluded and adds a redundant copy).
              const { x, y, width, height } = source.region;
              if (fit === "cover") {
                const crop = computeCoverCrop(
                  width,
                  height,
                  destWidth,
                  destHeight,
                );
                if (crop) {
                  ctx.drawImage(
                    video,
                    x + crop.sx,
                    y + crop.sy,
                    crop.sw,
                    crop.sh,
                    destX,
                    destY,
                    destWidth,
                    destHeight,
                  );
                } else {
                  ctx.drawImage(
                    video,
                    x,
                    y,
                    width,
                    height,
                    destX,
                    destY,
                    destWidth,
                    destHeight,
                  );
                }
              } else {
                ctx.drawImage(
                  video,
                  x,
                  y,
                  width,
                  height,
                  destX,
                  destY,
                  destWidth,
                  destHeight,
                );
              }
            } else {
              if (fit === "cover") {
                const crop = computeCoverCrop(
                  video.videoWidth,
                  video.videoHeight,
                  destWidth,
                  destHeight,
                );
                if (crop) {
                  ctx.drawImage(
                    video,
                    crop.sx,
                    crop.sy,
                    crop.sw,
                    crop.sh,
                    destX,
                    destY,
                    destWidth,
                    destHeight,
                  );
                } else {
                  ctx.drawImage(video, destX, destY, destWidth, destHeight);
                }
              } else {
                ctx.drawImage(video, destX, destY, destWidth, destHeight);
              }
            }
          } else {
            if (frameCountRef.current < 5 || frameCountRef.current % 50 === 0) {
              console.warn(
                `[RecordingCanvas] Video not ready at frame ${frameCountRef.current}: readyState=${video.readyState}, paused=${video.paused}, ended=${video.ended}, srcObject=${!!video.srcObject}`,
              );
            }
            ctx.fillStyle = "#1a1a1a";
            ctx.fillRect(destX, destY, destWidth, destHeight);
          }
        } else if (source.type === "canvas") {
          const canvas = source.element as HTMLCanvasElement;
          if (canvas.width > 0 && canvas.height > 0) {
            if (fit === "cover") {
              const crop = computeCoverCrop(
                canvas.width,
                canvas.height,
                destWidth,
                destHeight,
              );
              if (crop) {
                ctx.drawImage(
                  canvas,
                  crop.sx,
                  crop.sy,
                  crop.sw,
                  crop.sh,
                  destX,
                  destY,
                  destWidth,
                  destHeight,
                );
              } else {
                ctx.drawImage(canvas, destX, destY, destWidth, destHeight);
              }
            } else {
              ctx.drawImage(canvas, destX, destY, destWidth, destHeight);
            }
          } else {
            if (frameCountRef.current < 5) {
              console.warn(
                `[RecordingCanvas] Canvas invalid: ${canvas.width}x${canvas.height}`,
              );
            }
            ctx.fillStyle = "#1a1a1a";
            ctx.fillRect(destX, destY, destWidth, destHeight);
          }
        }
      } catch (error) {
        if (frameCountRef.current < 5 || frameCountRef.current % 50 === 0) {
          console.error(
            `[RecordingCanvas] Error drawing section at frame ${frameCountRef.current}:`,
            error,
          );
        }
        ctx.fillStyle = "#1a1a1a";
        ctx.fillRect(destX, destY, destWidth, destHeight);
      }
    },
    [],
  );

  /**
   * Composite all sections onto the canvas
   */
  const compositeFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      if (frameCountRef.current < 3)
        console.warn("[RecordingCanvas] Canvas ref not available");
      return;
    }

    // Create the 2D context once and cache it. We never read pixels back from
    // this canvas (its only consumers are new VideoFrame(canvas) and
    // canvas.captureStream), so we deliberately omit willReadFrequently — in
    // WebKit that flag forces permanent software rasterization. alpha:false
    // keeps the always-opaque composite GPU-backed.
    let ctx = ctxRef.current;
    if (!ctx) {
      ctx = canvas.getContext("2d", { alpha: false });
      ctxRef.current = ctx;
    }
    if (!ctx) {
      if (frameCountRef.current < 3)
        console.warn("[RecordingCanvas] Canvas context not available");
      return;
    }

    const currentSources = getSectionSourcesRef.current
      ? getSectionSourcesRef.current()
      : sectionSourcesRef.current;

    if (frameCountRef.current === 0) {
      const sourcesInfo = currentSources
        .map((s, i) => {
          if (s.type === "video" && s.element) {
            const video = s.element as HTMLVideoElement;
            return `[${i}] VIDEO: ready=${video.readyState}, paused=${video.paused}, hasStream=${!!video.srcObject}`;
          } else if (s.type === "canvas" && s.element) {
            const canvas = s.element as HTMLCanvasElement;
            return `[${i}] CANVAS: ${canvas.width}x${canvas.height}`;
          } else {
            return `[${i}] EMPTY`;
          }
        })
        .join(", ");
      console.log(`[RecordingCanvas] Section sources: ${sourcesInfo}`);
    }

    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, outputWidth, outputHeight);

    // Draw slots in slot order (first = behind, last = on top for z-ordering)
    const slots = computeSlots(layoutRef.current, {
      pipPosition: pipPositionRef.current,
      pipSize: pipSizeRef.current,
    });
    for (const slot of slots) {
      drawSection(
        ctx,
        currentSources[slot.section],
        slot.x * outputWidth,
        slot.y * outputHeight,
        slot.w * outputWidth,
        slot.h * outputHeight,
        slot.fit,
      );
    }

    // Subtle center cross only for the 2×2 layout
    if (layoutRef.current === "grid-2x2") {
      const sw = outputWidth / 2;
      const sh = outputHeight / 2;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.1)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(sw, 0);
      ctx.lineTo(sw, outputHeight);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, sh);
      ctx.lineTo(outputWidth, sh);
      ctx.stroke();
    }
  }, [outputWidth, outputHeight, drawSection]);

  /**
   * Save recording data to the Tauri backend
   */
  const pendingSaveRef = useRef<ArrayBuffer | null>(null);
  const savingRef = useRef(false);
  const saveRecording = useCallback(async (data: ArrayBuffer) => {
    if (savingRef.current) return;
    savingRef.current = true;
    window.dispatchEvent(new Event("recordingSaving"));
    pendingSaveRef.current = data;
    try {
      // Send bytes as the raw IPC body (Tauri v2) instead of base64, so long
      // recordings don't hit the JS max-string-length limit.
      const savedPath = await invoke<string>("save_media_recording", data, {
        headers: { "x-recording-timing": JSON.stringify(timingRef.current) },
      });

      console.log(`[Recording] Video saved: ${savedPath}`);
      window.dispatchEvent(
        new CustomEvent("recordingSaved", {
          detail: { path: savedPath, interruption: interruptionRef.current },
        }),
      );
      pendingSaveRef.current = null;
      return savedPath;
    } catch (error) {
      console.error("[Recording] Error saving video:", error);
      onFrameErrorRef.current?.(String(error));
      window.dispatchEvent(
        new CustomEvent("recordingSaveFailed", {
          detail: { message: String(error), retryable: true },
        }),
      );
      throw error;
    } finally {
      savingRef.current = false;
    }
  }, []);
  useEffect(() => {
    const retry = () => {
      if (pendingSaveRef.current)
        void saveRecording(pendingSaveRef.current).catch(() => {});
    };
    window.addEventListener("retryRecordingSave", retry);
    return () => window.removeEventListener("retryRecordingSave", retry);
  }, [saveRecording]);

  /**
   * Repeat an MP4 disk step until it works. While recording it retries by itself
   * and the take waits in memory; after Stop the user decides with Retry Save.
   */
  const untilWritten = useCallback<Attempt>(async (step) => {
    // Shown while the take cannot be written, and taken away when it can again.
    const warn = (message: string | null) =>
      window.dispatchEvent(
        new CustomEvent("recordingWriteStalled", { detail: message }),
      );
    let failingSince: number | null = null;
    for (;;) {
      try {
        const result = await step();
        if (failingSince !== null) warn(null);
        return result;
      } catch (error) {
        console.error("[Recording] Error writing video:", error);
        if (captureReadyRef.current) {
          if (failingSince === null) {
            failingSince = performance.now();
            warn(
              `The take cannot be written to disk and stops if that continues for ${WRITE_STALL_LIMIT_MS / 1000} seconds. ${errorMessage(error)}`,
            );
          } else if (performance.now() - failingSince >= WRITE_STALL_LIMIT_MS) {
            interruptTake(
              interruptionRef,
              "The take could not be written to disk.",
            );
          }
          await new Promise((resolve) => setTimeout(resolve, 1000));
          continue;
        }
        if (failingSince !== null) warn(null);
        failingSince = null;
        onFrameErrorRef.current?.(String(error));
        await new Promise((resolve) => {
          window.addEventListener("retryRecordingSave", resolve, { once: true });
          window.dispatchEvent(
            new CustomEvent("recordingSaveFailed", {
              detail: { message: String(error), retryable: true },
            }),
          );
        });
        window.dispatchEvent(new Event("recordingSaving"));
      }
    }
  }, []);

  /**
   * Mix mic and/or system audio into one stereo node of the recording context.
   * Returns null if no audio could be acquired.
   */
  const acquireAudioMix = useCallback(
    async (
      wantMic: boolean,
      wantSystemAudio: boolean,
    ): Promise<AudioNode | null> => {
      const audioStreams: MediaStream[] = [];

      if (wantMic && !hasMediaApi("getUserMedia")) {
        console.warn(
          "[Audio] Microphone unavailable: navigator.mediaDevices.getUserMedia is missing in this webview.",
        );
        soundFailureRef.current ??=
          "The microphone is not available in this window.";
      } else if (wantMic) {
        try {
          // ASMR: disable the browser DSP that destroys quiet textures.
          // Caveats verified against WebKit/macOS: echoCancellation:false drives
          // the processing chain (and effectively noiseSuppression), but
          // autoGainControl is NOT honored as a standalone constraint and
          // channelCount is unreliable — so we read back getSettings() below and
          // warn about anything the platform silently kept on.
          // Clone the level meter's mic when it is open: reopening the mic
          // pauses the audio clock mid-recording (see use-audio-monitor.ts).
          const monitorTrack = micMonitorStreamRef.current?.getAudioTracks()[0];
          const micStream =
            monitorTrack?.readyState === "live"
              ? new MediaStream([monitorTrack.clone()])
              : await openMicrophone({
                  ...(micDeviceIdRef.current
                    ? { deviceId: { exact: micDeviceIdRef.current } }
                    : {}),
                  echoCancellation: false,
                  noiseSuppression: false,
                  autoGainControl: false,
                  channelCount: AUDIO_NUM_CHANNELS,
                  sampleRate: AUDIO_SAMPLE_RATE,
                });
          audioStreams.push(micStream);

          const settings = micStream.getAudioTracks()[0]?.getSettings();
          console.log("[Audio] Microphone stream acquired:", settings);
          if (
            settings &&
            (settings.echoCancellation ||
              settings.noiseSuppression ||
              settings.autoGainControl)
          ) {
            console.warn(
              "[Audio] DSP still active despite constraints (WebKit may ignore some):",
              {
                echoCancellation: settings.echoCancellation,
                noiseSuppression: settings.noiseSuppression,
                autoGainControl: settings.autoGainControl,
              },
            );
          }
          if (
            settings?.channelCount &&
            settings.channelCount < AUDIO_NUM_CHANNELS
          ) {
            console.warn(
              `[Audio] Mic delivered ${settings.channelCount} channel(s); ` +
                "recording will be dual-mono, not true stereo " +
                "(WebKit may ignore the channelCount constraint).",
            );
          }
        } catch (error) {
          console.warn("[Audio] Failed to acquire microphone:", error);
          soundFailureRef.current ??= microphoneIssue(String(error)).message;
        }
      }

      // In Tauri (WKWebView), getDisplayMedia exists as a function but is blocked;
      // use the native SCK path instead. In a plain browser, fall back to getDisplayMedia.
      let wantNativeSystemAudio = false;
      if (wantSystemAudio && isTauri()) {
        wantNativeSystemAudio = true;
      } else if (wantSystemAudio) {
        try {
          const sysStream = await navigator.mediaDevices.getDisplayMedia({
            video: { width: 1, height: 1 },
            audio: true,
          });
          sysStream.getVideoTracks().forEach((t) => t.stop());
          audioStreams.push(sysStream);
          console.log("[Audio] System audio stream acquired");
        } catch (error) {
          console.warn("[Audio] Failed to acquire system audio:", error);
          soundFailureRef.current ??= "System audio could not be captured.";
        }
      }

      if (audioStreams.length === 0 && !wantNativeSystemAudio) return null;

      // Always use a mixing AudioContext so gain nodes can be applied regardless
      // of how many streams are active.
      const audioContext = new AudioContext({ sampleRate: AUDIO_SAMPLE_RATE });
      audioContextRef.current = audioContext;
      // The encoder reads this node directly. Going through a MediaStream delays
      // the sound by another 50ms (measured in WebKit 625).
      const mix = new GainNode(audioContext, {
        channelCount: AUDIO_NUM_CHANNELS,
        channelCountMode: "explicit",
      });

      // Mic stream is always first in audioStreams (added above before sysStream).
      const micStream = wantMic ? (audioStreams[0] ?? null) : null;
      const sysStream =
        !wantNativeSystemAudio && wantSystemAudio
          ? (audioStreams[audioStreams.length - 1] ?? null)
          : null;

      if (micStream) {
        const source = await createMicrophoneSource(audioContext, micStream);
        // High-pass filter: cuts rumble and handling noise below ~80 Hz.
        // Toggled live by switching type to "allpass" (transparent bypass).
        const hpf = audioContext.createBiquadFilter();
        hpf.type = micHighpassRef.current ? "highpass" : "allpass";
        hpf.frequency.value = 80;
        micHighpassNodeRef.current = hpf;
        const gainNode = audioContext.createGain();
        gainNode.gain.value = micMutedRef.current ? 0 : micGainRef.current;
        source.connect(hpf);
        hpf.connect(gainNode);
        gainNode.connect(mix);
        micGainNodeRef.current = gainNode;
        // Leaf analyser for record-time metering (passive, no effect on the mix).
        const micAnalyser = audioContext.createAnalyser();
        micAnalyser.fftSize = 1024;
        micAnalyser.smoothingTimeConstant = 0;
        gainNode.connect(micAnalyser);
        micRecAnalyserRef.current = micAnalyser;
      }

      if (sysStream) {
        const source = audioContext.createMediaStreamSource(sysStream);
        const gainNode = audioContext.createGain();
        gainNode.gain.value = systemAudioMutedRef.current
          ? 0
          : systemAudioGainRef.current;
        source.connect(gainNode);
        gainNode.connect(mix);
        systemAudioGainNodeRef.current = gainNode;
        const sysAnalyser = audioContext.createAnalyser();
        sysAnalyser.fftSize = 1024;
        sysAnalyser.smoothingTimeConstant = 0;
        gainNode.connect(sysAnalyser);
        sysRecAnalyserRef.current = sysAnalyser;
      }

      if (wantNativeSystemAudio) {
        const gainNode = audioContext.createGain();
        gainNode.gain.value = systemAudioMutedRef.current
          ? 0
          : systemAudioGainRef.current;
        gainNode.connect(mix);
        systemAudioGainNodeRef.current = gainNode;
        const sysAnalyser = audioContext.createAnalyser();
        sysAnalyser.fftSize = 1024;
        sysAnalyser.smoothingTimeConstant = 0;
        gainNode.connect(sysAnalyser);
        sysRecAnalyserRef.current = sysAnalyser;
        await startNativeSystemAudioStream(0, audioContext, gainNode, {
          sampleRate: audioContext.sampleRate,
          channels: AUDIO_NUM_CHANNELS,
          appBundleId: systemAudioAppRef.current,
        }).catch((err) => {
          console.warn("[Audio] Native system audio stream failed:", err);
          soundFailureRef.current ??= systemAudioIssue(String(err)).message;
        });
        nativeSystemAudioCleanupRef.current = () =>
          stopNativeSystemAudioStream(0);
      }

      audioStreamRef.current = new MediaStream(
        audioStreams.flatMap((s) => s.getAudioTracks()),
      );

      return mix;
    },
    [],
  );

  /**
   * Get the recording AudioContext, creating it at the preferred sample rate if
   * one isn't already live (acquireAudioMix creates one for multi-stream
   * mixing). WebKit may clamp the requested rate to the hardware rate, so
   * callers must read the returned context's actual `sampleRate` and configure
   * the encoder + muxer to match — that one rate keeps the AudioData, AAC
   * config, and mp4a/esds boxes coherent (a mismatch yields a pitch-skewed or
   * undecodable track).
   */
  const ensureAudioContext = useCallback(() => {
    let audioCtx = audioContextRef.current;
    if (!audioCtx || audioCtx.state === "closed") {
      audioCtx = new AudioContext({ sampleRate: AUDIO_SAMPLE_RATE });
      audioContextRef.current = audioCtx;
    }
    return audioCtx;
  }, []);

  /**
   * Capture raw audio samples from the mix and feed AudioData frames
   * into the AudioEncoder. Prefers an AudioWorkletNode (dedicated audio-render
   * thread) and falls back to ScriptProcessorNode for WKWebView compatibility.
   */
  const startAudioProcessing = useCallback(
    async (source: AudioNode, audioEncoder: AudioEncoder) => {
      try {
        // Force stereo: encoder/muxer config uses AUDIO_NUM_CHANNELS.
        const channelCount = AUDIO_NUM_CHANNELS;

        // Reuse the AudioContext established by initializeWebCodecs. Its actual
        // sample rate drives both encoder and muxer — recreating it could clamp
        // to a different rate and desync the AudioData (pitch-skew).
        const audioCtx = ensureAudioContext();

        // Shared encoder-feeding helper. `channels` is one Float32Array per
        // channel (already copied — safe to read without aliasing concerns).
        // Uses audioCtx.sampleRate so both paths reference the same clamped rate.
        const emit = (channels: Float32Array[], contextTime: number) => {
          if (!captureReadyRef.current || audioEncoder.state !== "configured")
            return;
          const numFrames = channels[0]?.length ?? 0;
          if (!numFrames) return;
          const numChannels = channels.length;
          // Build planar Float32 data: [ch0_all_samples, ch1_all_samples, ...]
          const planarData = new Float32Array(numFrames * numChannels);
          for (let ch = 0; ch < numChannels; ch++) {
            planarData.set(channels[ch], ch * numFrames);
          }
          // Preserve the audio rendering clock, including silent or missed input
          // quanta. Counting only received nonempty blocks shortens the track.
          const timestampUs = Math.round(
            (contextTime - audioClockStartRef.current) * 1_000_000,
          );
          if (timestampUs < 0) return;
          timingRef.current.audioFrames =
            Number(timingRef.current.audioFrames ?? 0) + numFrames;
          timingRef.current.audioInputEnd =
            timestampUs / 1_000_000 + numFrames / audioCtx.sampleRate;
          timingRef.current.audioInputWall =
            (performance.now() - recordingStartTimeRef.current) / 1000;
          timingRef.current.audioSampleRate = audioCtx.sampleRate;
          try {
            const audioData = new AudioData({
              format: "f32-planar",
              sampleRate: audioCtx.sampleRate,
              numberOfFrames: numFrames,
              numberOfChannels: numChannels,
              timestamp: timestampUs,
              data: planarData,
            });
            firstAudioInputUsRef.current ??= timestampUs;
            audioEncoder.encode(audioData);
            audioData.close();
          } catch (error) {
            console.error("[Audio] Failed to encode audio frame:", error);
          }
        };

        // ScriptProcessorNode fallback: established WKWebView-compatible primitive.
        // The node must be connected through to audioCtx.destination for
        // onaudioprocess to fire when the only other consumer is a
        // MediaStreamDestinationNode.
        const startScriptProcessor = () => {
          timingRef.current.audioPath = "script-processor";
          const bufferSize = 4096;
          const scriptNode = audioCtx.createScriptProcessor(
            bufferSize,
            channelCount,
            channelCount,
          );
          scriptNode.onaudioprocess = (event) => {
            const inputBuffer = event.inputBuffer;
            const channels: Float32Array[] = [];
            for (let ch = 0; ch < inputBuffer.numberOfChannels; ch++) {
              channels.push(inputBuffer.getChannelData(ch));
            }
            emit(channels, event.playbackTime);
          };
          const silentGain = audioCtx.createGain();
          silentGain.gain.value = 0;
          source.connect(scriptNode);
          scriptNode.connect(silentGain);
          silentGain.connect(audioCtx.destination);
          audioProcessingCleanupRef.current = () => {
            scriptNode.onaudioprocess = null;
            source.disconnect();
            scriptNode.disconnect();
            silentGain.disconnect();
          };
          console.log(
            `[Audio] ScriptProcessorNode: ${channelCount}ch @ ${audioCtx.sampleRate}Hz, buffer=${bufferSize}`,
          );
        };

        if (audioCtx.audioWorklet) {
          // Finish worklet installation before starting the recording clock.
          await (async () => {
            try {
              const blob = new Blob([ENCODE_WORKLET_CODE], {
                type: "application/javascript",
              });
              const url = URL.createObjectURL(blob);
              await audioCtx.audioWorklet.addModule(url);
              URL.revokeObjectURL(url);

              timingRef.current.audioPath = "worklet";
              const node = new AudioWorkletNode(audioCtx, ENCODE_WORKLET_NAME, {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [channelCount],
              });
              node.port.onmessage = ({
                data,
              }: MessageEvent<{ channels: Float32Array[]; time: number }>) =>
                emit(data.channels, data.time);

              const silentGain = audioCtx.createGain();
              silentGain.gain.value = 0;
              source.connect(node);
              node.connect(silentGain);
              silentGain.connect(audioCtx.destination);

              audioProcessingCleanupRef.current = () => {
                node.port.onmessage = null;
                source.disconnect();
                node.disconnect();
                silentGain.disconnect();
              };
              console.log(
                `[Audio] AudioWorklet: ${channelCount}ch @ ${audioCtx.sampleRate}Hz`,
              );
            } catch (e) {
              console.warn(
                "[Audio] AudioWorklet unavailable, falling back to ScriptProcessorNode:",
                e,
              );
              startScriptProcessor();
            }
          })();
        } else {
          startScriptProcessor();
        }
      } catch (error) {
        console.warn("[Audio] Failed to start audio processing:", error);
        soundFailureRef.current ??= SOUND_SETUP_FAILED;
      }
    },
    [ensureAudioContext],
  );

  /**
   * Initialize WebCodecs VideoEncoder + MP4 muxer (primary path)
   * Returns true if initialization succeeded.
   */
  const initializeWebCodecs = useCallback(
    async (
      width: number,
      height: number,
      fps: number,
      audioMix?: AudioNode | null,
    ): Promise<boolean> => {
      if (typeof VideoEncoder === "undefined") return false;

      // Declared outside the try so the outer catch (the WebM fallback, which a
      // VIDEO failure triggers) can close an already-configured audio encoder —
      // otherwise resolving audio before video below would orphan it.
      let audioEncoder: AudioEncoder | null = null;

      try {
        // Lazily load mediabunny (already code-split via the trim editor) — it is
        // the single MP4 muxer for both recording and trimming.
        const mb = await import("mediabunny");

        // Resolve audio BEFORE building the muxer/encoder so the AudioContext's
        // actual sample rate (WebKit may clamp the requested 48k to the hardware
        // rate) drives the AAC encoder; that rate then reaches the container via
        // the encoder's decoderConfig metadata, keeping AudioData, encoder, and
        // container coherent. Audio setup is
        // isolated in its own try: if it fails the take does not start (see
        // soundFailureRef), rather than tearing the whole (verified) WebCodecs
        // path down into a WebM fallback.
        let audioSampleRate = AUDIO_SAMPLE_RATE;
        if (audioMix) {
          try {
            audioSampleRate = ensureAudioContext().sampleRate;
            if (audioSampleRate !== AUDIO_SAMPLE_RATE) {
              console.warn(
                `[WebCodecs] AudioContext clamped to ${audioSampleRate}Hz (requested ${AUDIO_SAMPLE_RATE}); configuring encoder + muxer to match.`,
              );
            }

            let firstPacketUs: number | null = null;
            audioEncoder = new AudioEncoder({
              // Fires during encoding, after `muxer` below has been assigned.
              output: (chunk, metadata) => {
                firstPacketUs ??= chunk.timestamp;
                const timestamp = audioPacketSeconds(
                  chunk.timestamp,
                  firstPacketUs,
                  firstAudioInputUsRef.current ?? 0,
                  audioSampleRate,
                );
                timingRef.current.audioOutputEnd =
                  timestamp + (chunk.duration ?? 0) / 1_000_000;
                timingRef.current.audioPackets =
                  Number(timingRef.current.audioPackets ?? 0) + 1;
                try {
                  // WKWebView/Safari hands a full ES_Descriptor as the
                  // description; pass the muxer the bare ASC so the esds isn't
                  // double-wrapped (which makes the audio track undecodable).
                  // mediabunny wraps `description` in its own DecoderSpecificInfo
                  // exactly like mp4-muxer did, so this fix is still required.
                  const dc = metadata?.decoderConfig;
                  const asc = dc?.description
                    ? extractAudioSpecificConfig(dc.description)
                    : null;
                  const fixedMeta =
                    dc && asc
                      ? {
                          ...metadata,
                          decoderConfig: { ...dc, description: asc },
                        }
                      : metadata;
                  if (holder.audioSource) {
                    const pkt = mb.EncodedPacket.fromEncodedChunk(chunk).clone({
                      timestamp,
                    });
                    const meta = holder.firstAudio ? fixedMeta : undefined;
                    holder.firstAudio = false;
                    holder.audioTail = holder.audioTail.then(() =>
                      holder.audioSource!.add(pkt, meta),
                    );
                  }
                  // Track effective audio bitrate to verify CBR behavior in WKWebView.
                  if (audioLogWindowStartRef.current < 0) {
                    audioLogWindowStartRef.current = chunk.timestamp;
                  }
                  audioBytesAccRef.current += chunk.byteLength;
                  if (
                    chunk.timestamp - audioLogWindowStartRef.current >=
                    5_000_000
                  ) {
                    const windowSecs =
                      (chunk.timestamp - audioLogWindowStartRef.current) /
                      1_000_000;
                    const effectiveKbps = (
                      (audioBytesAccRef.current * 8) /
                      windowSecs /
                      1000
                    ).toFixed(0);
                    console.log(
                      `[WebCodecs] Audio effective bitrate: ${effectiveKbps} kbps ` +
                        `(target ${AUDIO_BITRATE / 1000}kbps, CBR attempted)`,
                    );
                    audioBytesAccRef.current = 0;
                    audioLogWindowStartRef.current = chunk.timestamp;
                  }
                } catch (error) {
                  console.error(
                    "[WebCodecs] Failed to mux audio chunk:",
                    error,
                  );
                }
              },
              error: (error) => {
                console.error("[AudioEncoder] Error:", error);
                interruptTake(
                  interruptionRef,
                  "The audio encoder stopped working.",
                );
              },
            });

            // Request CBR — packet-level analysis (35s clip, 2026-06-15) shows 256 kbps
            // mean with 3.6% CoV, consistent with CBR being honored in WKWebView.
            // Fall back to default (VBR) if the configure call throws.
            const baseAudioConfig: AudioEncoderConfig = {
              codec: AAC_CODEC,
              numberOfChannels: AUDIO_NUM_CHANNELS,
              sampleRate: audioSampleRate,
              bitrate: AUDIO_BITRATE,
            };
            try {
              audioEncoder.configure({
                ...baseAudioConfig,
                bitrateMode: "constant",
              });
            } catch (cbrError) {
              console.warn(
                "[WebCodecs] CBR audio config rejected; using default bitrate mode:",
                cbrError,
              );
              audioEncoder.configure(baseAudioConfig);
            }
          } catch (audioError) {
            // Setup goes on without the encoder; the start then ends on soundFailureRef.
            console.warn("[WebCodecs] Audio setup failed:", audioError);
            soundFailureRef.current ??= SOUND_SETUP_FAILED;
            try {
              audioEncoder?.close();
            } catch {
              /* encoder may be unconfigured; ignore */
            }
            audioEncoder = null;
          }
        }
        const hasAudio = audioEncoder !== null;

        const output = new mb.Output({
          format: new mb.Mp4OutputFormat({ fastStart: false }),
          target: new mb.StreamTarget(recordingFileStream(untilWritten), {
            chunked: true,
            chunkSize: FILE_CHUNK_BYTES,
          }),
        });
        const videoSource = new mb.EncodedVideoPacketSource("avc");
        output.addVideoTrack(videoSource);
        const audioSource = hasAudio
          ? new mb.EncodedAudioPacketSource("aac")
          : null;
        if (audioSource) output.addAudioTrack(audioSource);
        // mediabunny's add()/finalize() are async; start() must precede any add().
        // Width/height/channels/rate are derived from the first packet's
        // decoderConfig metadata, so no track dimensions are configured here.
        await output.start();

        const holder = {
          output,
          videoSource,
          audioSource,
          videoTail: Promise.resolve(),
          audioTail: Promise.resolve(),
          firstVideo: true,
          firstAudio: true,
        };

        const encoder = new VideoEncoder({
          output: (chunk, metadata) => {
            try {
              const pkt = mb.EncodedPacket.fromEncodedChunk(chunk);
              const meta = holder.firstVideo ? metadata : undefined;
              holder.firstVideo = false;
              holder.videoTail = holder.videoTail.then(() =>
                holder.videoSource.add(pkt, meta),
              );
              muxedChunkCountRef.current++;
            } catch (error) {
              console.error("[WebCodecs] Failed to mux video chunk:", error);
            }
          },
          error: (error) => {
            console.error("[WebCodecs] Encoder error:", error);
            onFrameErrorRef.current?.(String(error));
            interruptTake(interruptionRef, "The video encoder stopped working.");
          },
        });

        encoder.configure({
          codec: H264_CODEC,
          width,
          height,
          framerate: fps,
          bitrate: videoBitrate,
          hardwareAcceleration: "prefer-hardware",
          latencyMode: "realtime",
        });

        if (audioEncoder && audioMix) {
          audioEncoderRef.current = audioEncoder;
          await startAudioProcessing(audioMix, audioEncoder);
          console.log(
            `[WebCodecs] Audio encoder initialized: ${AUDIO_NUM_CHANNELS}ch @ ${audioSampleRate}Hz`,
          );
        }

        videoEncoderRef.current = encoder;
        muxerRef.current = holder;
        useWebCodecsRef.current = true;
        muxedChunkCountRef.current = 0;

        console.log(
          `[WebCodecs] Initialized: ${width}x${height} @ ${fps}fps, H.264 -> MP4${hasAudio ? " + AAC audio" : ""}`,
        );
        return true;
      } catch (error) {
        console.warn(
          "[WebCodecs] Failed to initialize, falling back to MediaRecorder:",
          error,
        );
        // A video failure can land here after the audio encoder was already
        // configured; close it so it isn't orphaned (audioEncoderRef may not be
        // assigned yet, so teardown wouldn't catch it).
        try {
          audioEncoder?.close();
        } catch {
          /* may be unconfigured/closed; ignore */
        }
        videoEncoderRef.current = null;
        audioEncoderRef.current = null;
        muxerRef.current = null;
        useWebCodecsRef.current = false;
        return false;
      }
    },
    [startAudioProcessing, ensureAudioContext, untilWritten, videoBitrate],
  );

  /**
   * Initialize MediaRecorder (fallback for browsers without WebCodecs)
   */
  const initializeMediaRecorder = useCallback(
    (
      canvas: HTMLCanvasElement,
      width: number,
      height: number,
      fps: number,
      audioMix: AudioNode | null,
    ) => {
      const stream = canvas.captureStream(fps);
      if (audioMix) {
        const destination = new MediaStreamAudioDestinationNode(
          audioMix.context as AudioContext,
        );
        audioMix.connect(destination);
        stream.addTrack(destination.stream.getAudioTracks()[0]);
      }
      recordedChunksRef.current = [];

      let mimeType = "video/webm;codecs=vp9";
      if (!MediaRecorder.isTypeSupported(mimeType)) {
        mimeType = "video/webm;codecs=h264";
        if (!MediaRecorder.isTypeSupported(mimeType)) {
          mimeType = "video/webm;codecs=vp8";
          if (!MediaRecorder.isTypeSupported(mimeType)) {
            mimeType = "video/webm";
          }
        }
      }

      console.log(`[MediaRecorder] Fallback codec: ${mimeType}`);

      const recorder = new MediaRecorder(stream, {
        mimeType,
        videoBitsPerSecond: videoBitrate,
      });

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          recordedChunksRef.current.push(event.data);
        }
      };

      recorder.onstop = async () => {
        console.log(
          `[MediaRecorder] Recording stopped, ${recordedChunksRef.current.length} chunks collected`,
        );
        const blob = new Blob(recordedChunksRef.current, { type: mimeType });
        console.log(`[MediaRecorder] Final video size: ${blob.size} bytes`);
        if (!blob.size) {
          window.dispatchEvent(
            new CustomEvent("recordingSaveFailed", {
              detail: {
                message: nothingRecorded(
                  interruptionRef.current,
                  "No video frames were captured.",
                ),
                retryable: false,
              },
            }),
          );
          return;
        }
        const buffer = await blob.arrayBuffer();
        await saveRecording(buffer).catch(() => {});
      };

      recorder.onerror = (event) => {
        console.error("[MediaRecorder] Recording error:", event);
        onFrameErrorRef.current?.("MediaRecorder error");
        interruptTake(interruptionRef, "The recorder stopped working.");
      };

      mediaRecorderRef.current = recorder;
      useWebCodecsRef.current = false;
      console.log(
        `[MediaRecorder] Initialized: ${width}x${height} @ ${fps}fps`,
      );
    },
    [saveRecording, videoBitrate],
  );

  /**
   * Composite a frame and encode it.
   * WebCodecs: creates a VideoFrame and encodes per-frame.
   * MediaRecorder: captures from canvas stream automatically.
   */
  const updateFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const perfStart = performance.now();
    // Mark loop liveness on EVERY tick (including skipped backpressure ticks)
    // so the watchdog tracks "is the frame loop running", not "did we encode" —
    // otherwise sustained intentional dropping would trip false stall warnings.
    lastFrameTimeRef.current = perfStart;

    try {
      // Backpressure: if the hardware encoder is falling behind, skip this tick
      // (composite + encode) so VideoFrames can't queue without bound and stall
      // the main thread. Only applies to WebCodecs — MediaRecorder samples the
      // canvas via captureStream and exposes no queue to inspect.
      const encoder = videoEncoderRef.current;
      if (
        useWebCodecsRef.current &&
        encoder &&
        encoder.encodeQueueSize > encodeQueueLimitRef.current
      ) {
        droppedFrameCountRef.current++;
        return;
      }

      compositeFrame();
      const compositeTime = performance.now() - perfStart;

      // WebCodecs: create VideoFrame from canvas and encode
      if (useWebCodecsRef.current && encoder) {
        if (encoder.state === "configured") {
          const timestampUs = recordingTimestampUs(
            (performance.now() - recordingStartTimeRef.current) / 1000,
            audioEncoderRef.current?.state === "configured" &&
              audioContextRef.current
              ? audioContextRef.current.currentTime - audioClockStartRef.current
              : null,
            lastVideoTimestampRef.current,
          );
          if (timestampUs === null) {
            droppedFrameCountRef.current++;
            return;
          }
          const frameDurationUs = 1_000_000 / frameRateRef.current;
          const videoFrame = new VideoFrame(canvas, {
            timestamp: timestampUs,
            duration: frameDurationUs,
          });
          const keyframeIntervalFrames = Math.max(
            1,
            Math.round(frameRateRef.current * KEYFRAME_INTERVAL_SECONDS),
          );
          const isKeyFrame =
            frameCountRef.current % keyframeIntervalFrames === 0;
          encoder.encode(videoFrame, { keyFrame: isKeyFrame });
          lastVideoTimestampRef.current = timestampUs;
          videoFrame.close();
        }
      }

      frameCountRef.current++;

      if (frameCountRef.current % 30 === 0) {
        const elapsed =
          (performance.now() - recordingStartTimeRef.current) / 1000;
        const fps = frameCountRef.current / elapsed;
        const method = useWebCodecsRef.current
          ? "WebCodecs/MP4"
          : "MediaRecorder/WebM";
        console.log(
          `[RecordingCanvas-${method}] Frame ${frameCountRef.current}: ` +
            `composite=${compositeTime.toFixed(1)}ms, ` +
            `fps=${fps.toFixed(1)}, ` +
            `elapsed=${elapsed.toFixed(1)}s, ` +
            `dropped=${droppedFrameCountRef.current}`,
        );
      }
    } catch (error) {
      console.error(
        `[RecordingCanvas] Failed to process frame ${frameCountRef.current}:`,
        error,
      );
      onFrameErrorRef.current?.(String(error));
    }
  }, [compositeFrame]);

  // Start/stop recording based on recording state
  useEffect(() => {
    if (!isRecording) {
      return;
    }

    let cancelled = false;
    // Once the fallback recorder has run, its onstop handler is what saves the take.
    let recorderStarted = false;

    const startRecording = async () => {
      try {
        console.log(`[RecordingCanvas] Starting recording session`);
        recordingStartTimeRef.current = performance.now();
        captureReadyRef.current = false;
        interruptionRef.current = null;
        soundFailureRef.current = null;
        timingRef.current = {};
        frameCountRef.current = 0;
        lastVideoTimestampRef.current = -1;
        firstAudioInputUsRef.current = null;
        droppedFrameCountRef.current = 0;
        lastFrameTimeRef.current = performance.now();
        audioBytesAccRef.current = 0;
        audioLogWindowStartRef.current = -1;

        const canvas = canvasRef.current;
        if (!canvas) throw new Error("Canvas not available");

        const width = recordingWidthRef.current;
        const height = recordingHeightRef.current;
        const fps = frameRateRef.current;
        encodeQueueLimitRef.current = encodeQueueLimit(width, height, fps);

        // Acquire audio if mic or system audio is enabled
        const audioMix = await acquireAudioMix(
          captureMicRef.current,
          captureSystemAudioRef.current,
        );

        // Notify caller of per-source analysers (for record-time level meters).
        onAnalysersChangedRef.current?.(
          micRecAnalyserRef.current,
          sysRecAnalyserRef.current,
        );

        if (cancelled) {
          // A stop that races this async audio-acquire window must release every
          // resource acquireAudioMix created, or the native ScreenCaptureKit
          // session (and the AudioContext) leak until app exit. Mirror the normal
          // recording-stop cleanup below.
          if (nativeSystemAudioCleanupRef.current) {
            nativeSystemAudioCleanupRef.current();
            nativeSystemAudioCleanupRef.current = null;
          }
          if (audioStreamRef.current) {
            audioStreamRef.current.getTracks().forEach((t) => t.stop());
            audioStreamRef.current = null;
          }
          if (audioContextRef.current) {
            audioContextRef.current.close().catch(() => {});
            audioContextRef.current = null;
          }
          return;
        }

        // Try WebCodecs first (MP4 output), fall back to MediaRecorder (WebM)
        const webCodecsReady = await initializeWebCodecs(
          width,
          height,
          fps,
          audioMix,
        );
        if (soundFailureRef.current) throw new Error(soundFailureRef.current);
        if (!webCodecsReady) {
          initializeMediaRecorder(canvas, width, height, fps, audioMix);
          const recorder = mediaRecorderRef.current;
          if (!recorder) throw new Error("MediaRecorder not initialized");
          recorder.start(1000);
          recorderStarted = true;
        }

        if (cancelled) return;
        recordingStartTimeRef.current = performance.now();
        audioClockStartRef.current = audioContextRef.current?.currentTime ?? 0;
        captureReadyRef.current = true;

        const method = useWebCodecsRef.current
          ? "WebCodecs/MP4"
          : "MediaRecorder/WebM";
        console.log(
          `[RecordingCanvas] Recording started (${method}): ${width}x${height} @ ${fps}fps${audioMix ? " + audio" : ""}`,
        );

        // Composite frames at the target frame rate, also while the window is
        // covered (requestAnimationFrame would stop).
        stopFrameTicksRef.current = startFrameTicks(1000 / fps, updateFrame);

        // Watchdog to detect stalls
        watchdogIntervalRef.current = window.setInterval(() => {
          const timeSinceLastFrame =
            performance.now() - lastFrameTimeRef.current;
          const expectedInterval = 1000 / frameRateRef.current;

          if (timeSinceLastFrame > expectedInterval * 3) {
            console.warn(
              `[RecordingCanvas] WATCHDOG: No frame in ${(timeSinceLastFrame / 1000).toFixed(1)}s! ` +
                `Last frame: ${frameCountRef.current}`,
            );
          }
        }, 1000);
      } catch (error) {
        console.error("[RecordingCanvas] Failed to start recording:", error);
        onFrameErrorRef.current?.(String(error));
        interruptTake(interruptionRef, errorMessage(error));
      }
    };

    const initialization = startRecording();

    // Cleanup on stop
    return () => {
      cancelled = true;
      captureReadyRef.current = false;
      timingRef.current.stoppedWall =
        (performance.now() - recordingStartTimeRef.current) / 1000;
      timingRef.current.stoppedAudioClock =
        (audioContextRef.current?.currentTime ?? 0) -
        audioClockStartRef.current;
      const progress = (message: string) =>
        window.dispatchEvent(
          new CustomEvent("recordingSaveProgress", { detail: message }),
        );
      progress("Finishing capture initialization…");
      // Initialization can still own the microphone or encoder when Stop is pressed.
      // Wait for that owner before examining/clearing its refs.
      void (async () => {
        await initialization;
        console.log(`[RecordingCanvas] Cleanup - stopping recording`);

        stopFrameTicksRef.current?.();
        stopFrameTicksRef.current = null;
        if (watchdogIntervalRef.current !== null) {
          clearInterval(watchdogIntervalRef.current);
          watchdogIntervalRef.current = null;
        }

        // Stop audio processing (disconnect ScriptProcessorNode)
        if (audioProcessingCleanupRef.current) {
          audioProcessingCleanupRef.current();
          audioProcessingCleanupRef.current = null;
        }

        // Stop native system-audio stream and disconnect its audio nodes
        if (nativeSystemAudioCleanupRef.current) {
          nativeSystemAudioCleanupRef.current();
          nativeSystemAudioCleanupRef.current = null;
        }

        // Clear record-time analysers and notify the caller.
        micRecAnalyserRef.current = null;
        sysRecAnalyserRef.current = null;
        onAnalysersChangedRef.current?.(null, null);

        // Snapshot the recording method before clearing refs
        const wasUsingWebCodecs = useWebCodecsRef.current;

        if (wasUsingWebCodecs) {
          // Finalize WebCodecs encoders and muxer, then save MP4
          const videoEncoder = videoEncoderRef.current;
          const audioEncoder = audioEncoderRef.current;
          const muxer = muxerRef.current;
          if (videoEncoder && muxer) {
            const discard = async () => {
              await muxer.output.cancel().catch(() => {});
              await invoke("discard_recording_file").catch(() => {});
            };
            await (async () => {
              try {
                progress("Finishing video…");
                // An encoder that failed is closed already and cannot flush. What
                // it produced until then is kept.
                if (videoEncoder.state === "configured") {
                  await videoEncoder.flush();
                  videoEncoder.close();
                }

                if (audioEncoder && audioEncoder.state === "configured") {
                  progress("Finishing audio…");
                  await audioEncoder.flush();
                  audioEncoder.close();
                }

                if (muxedChunkCountRef.current === 0) {
                  await discard();
                  window.dispatchEvent(
                    new CustomEvent("recordingSaveFailed", {
                      detail: {
                        message: nothingRecorded(
                          interruptionRef.current,
                          "No video frames were captured.",
                        ),
                        retryable: false,
                      },
                    }),
                  );
                  console.warn(
                    "[WebCodecs] No video chunks were successfully muxed, skipping finalization",
                  );
                  return;
                }

                // Drain the async add() chains so no packet is in flight when the
                // file is sealed (mediabunny add()/finalize() are async).
                progress("Preparing recording file…");
                await Promise.all([muxer.videoTail, muxer.audioTail]);
                muxer.videoSource.close();
                muxer.audioSource?.close();
                await muxer.output.finalize();
                progress("Saving recording…");
                const savedPath = await untilWritten(() =>
                  invoke<string>("finish_recording_file", undefined, {
                    headers: {
                      "x-recording-timing": JSON.stringify(timingRef.current),
                    },
                  }),
                );
                console.log(
                  `[WebCodecs] MP4 saved: ${savedPath} (${muxedChunkCountRef.current} chunks)`,
                );
                window.dispatchEvent(
                  new CustomEvent("recordingSaved", {
                    detail: {
                      path: savedPath,
                      interruption: interruptionRef.current,
                    },
                  }),
                );
              } catch (error) {
                console.error("[WebCodecs] Error finalizing recording:", error);
                onFrameErrorRef.current?.(String(error));
                await discard();
                window.dispatchEvent(
                  new CustomEvent("recordingSaveFailed", {
                    detail: { message: String(error), retryable: false },
                  }),
                );
              }
            })();
          }
          videoEncoderRef.current = null;
          audioEncoderRef.current = null;
          muxerRef.current = null;
        } else {
          // Stop MediaRecorder (triggers onstop handler which saves the file)
          if (
            mediaRecorderRef.current &&
            mediaRecorderRef.current.state !== "inactive"
          ) {
            try {
              mediaRecorderRef.current.stop();
              console.log("[RecordingCanvas] MediaRecorder stopped");
            } catch (error) {
              console.error(
                "[RecordingCanvas] Error stopping MediaRecorder:",
                error,
              );
            }
          } else if (!recorderStarted) {
            window.dispatchEvent(
              new CustomEvent("recordingSaveFailed", {
                detail: {
                  message: nothingRecorded(
                    interruptionRef.current,
                    "Recording stopped before capture was ready. Try again after the source preview appears.",
                  ),
                  retryable: false,
                },
              }),
            );
          }
          // Otherwise the recorder stopped by itself, and its onstop handler
          // saves the take.
        }

        // Release audio resources
        if (audioStreamRef.current) {
          audioStreamRef.current.getTracks().forEach((t) => t.stop());
          audioStreamRef.current = null;
        }
        if (audioContextRef.current) {
          audioContextRef.current.close().catch(() => {});
          audioContextRef.current = null;
        }

        useWebCodecsRef.current = false;

        const elapsed =
          (performance.now() - recordingStartTimeRef.current) / 1000;
        console.log(
          `[RecordingCanvas] Session ended: ${frameCountRef.current} frames, ${elapsed.toFixed(1)}s elapsed`,
        );
      })();
    };
  }, [
    isRecording,
    acquireAudioMix,
    initializeWebCodecs,
    initializeMediaRecorder,
    updateFrame,
    untilWritten,
  ]);

  // Set canvas size
  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.width = outputWidth;
      canvas.height = outputHeight;
    }
  }, [outputWidth, outputHeight]);

  return (
    <canvas
      ref={canvasRef}
      width={outputWidth}
      height={outputHeight}
      className="hidden"
      aria-hidden="true"
    />
  );
});
