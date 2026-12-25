import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MICROPHONE_SETTLE_MS, microphoneSettled, openMicrophone } from "./microphone";

const getUserMedia = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  getUserMedia.mockReset().mockResolvedValue({});
});
afterEach(async () => {
  await vi.runAllTimersAsync();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Start waiting and return a function that tells whether the wait is over. */
function watch() {
  let done = false;
  void microphoneSettled().then(() => (done = true));
  return () => done;
}

it("does not wait when no mic was opened recently", async () => {
  const settled = watch();
  await vi.advanceTimersByTimeAsync(0);
  expect(settled()).toBe(true);
});

it("waits until an opened mic has settled", async () => {
  await openMicrophone(true);
  const settled = watch();
  await vi.advanceTimersByTimeAsync(MICROPHONE_SETTLE_MS - 1);
  expect(settled()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(settled()).toBe(true);
});

it("waits again for a mic that is opened during the wait", async () => {
  await openMicrophone(true);
  const settled = watch();
  await vi.advanceTimersByTimeAsync(4000);
  await openMicrophone(true);
  await vi.advanceTimersByTimeAsync(MICROPHONE_SETTLE_MS - 1);
  expect(settled()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(settled()).toBe(true);
});

it("does not wait for a mic that could not be opened", async () => {
  getUserMedia.mockRejectedValue(new Error("denied"));
  await expect(openMicrophone(true)).rejects.toThrow("denied");
  const settled = watch();
  await vi.advanceTimersByTimeAsync(0);
  expect(settled()).toBe(true);
});
