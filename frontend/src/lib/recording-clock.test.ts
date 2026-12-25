import { expect, it } from "vitest";
import { nextFrameTick, recordingTimestampUs } from "./recording-clock";

it("keeps video on the sample clock when audio rendering falls behind wall time", () => {
  // Observed WKWebView capture: 15.318s wall time, 13.776s of audio samples.
  expect(recordingTimestampUs(15.318, 13.776)).toBe(13_776_000);
});
it("uses wall time for video-only recording and clamps initialization skew", () => {
  expect(recordingTimestampUs(15.318, null)).toBe(15_318_000);
  expect(recordingTimestampUs(0.1, -0.002)).toBe(0);
});

it("drops repeated or regressing clock values instead of producing duplicate video timestamps", () => {
  // A real capture produced repeated packet timestamps at 0 and 0.197326s.
  expect(recordingTimestampUs(0.016, 0, 0)).toBeNull();
  expect(recordingTimestampUs(0.248, 0.197326, 197_326)).toBeNull();
  expect(recordingTimestampUs(0.281, 0.19, 197_326)).toBeNull();
  expect(recordingTimestampUs(0.314, 0.232, 197_326)).toBe(232_000);
});

/** Display ticks rendered over 20s at `hz`, each arriving up to `jitter` ms early or late. */
function renderedTicks(hz: number, fps: number, jitter: number) {
  let last = 0;
  const ticks: number[] = [];
  for (let i = 0; i < hz * 20; i++) {
    const timestamp = 1000 + (i * 1000) / hz + jitter * Math.sin(i * 12.9898);
    const tick = nextFrameTick(timestamp, last, 1000 / fps);
    if (tick !== null) {
      last = tick;
      ticks.push(i);
    }
  }
  return ticks;
}
it.each([
  [60, 30],
  [120, 30],
  [120, 60],
  [60, 60],
  [60, 24],
])("renders the target rate on a %i Hz display at %i fps despite jitter", (hz, fps) => {
  for (const jitter of [0, 0.5, 1.5, 3]) {
    const ticks = renderedTicks(hz, fps, jitter);
    expect(Math.abs(ticks.length / 20 - fps)).toBeLessThan(0.2);
    // When the rates divide evenly, every frame must also be evenly spaced.
    if (hz % fps === 0)
      expect(new Set(ticks.slice(1).map((t, i) => t - ticks[i]))).toEqual(new Set([hz / fps]));
  }
});
it("restarts from the current tick after a stall instead of bursting", () => {
  expect(nextFrameTick(5000, 1000, 1000 / 30)).toBe(5000);
  expect(nextFrameTick(5016, 5000, 1000 / 30)).toBeNull();
});
