/** Audio is the master clock when recording sound. Video may drop frames under
 * load; it must not drift ahead by using a different clock from the samples. */
export function recordingTimestampUs(
  wallSeconds: number,
  audioSeconds: number | null,
  previousTimestampUs = -1,
): number | null {
  const timestamp = Math.max(
    0,
    Math.round((audioSeconds ?? wallSeconds) * 1_000_000),
  );
  return timestamp > previousTimestampUs ? timestamp : null;
}

/** Half a 120 Hz tick: accepts an early tick without ever accepting the one before it. */
const TICK_TOLERANCE_MS = 4;

/** Decide whether a display tick should render a frame. Returns the new "last
 * frame" time, or null to skip this tick. Advancing by whole intervals keeps the
 * average on target when ticks arrive slightly early or late; after a stall it
 * restarts from the current tick instead of catching up with a burst. */
export function nextFrameTick(
  timestampMs: number,
  lastFrameMs: number,
  intervalMs: number,
): number | null {
  const elapsed = timestampMs - lastFrameMs;
  if (elapsed < intervalMs - TICK_TOLERANCE_MS) return null;
  return elapsed < intervalMs * 2 ? lastFrameMs + intervalMs : timestampMs;
}
