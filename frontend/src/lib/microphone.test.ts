/// <reference types="node" />
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import {
  MICROPHONE_SETTLE_MS,
  MICROPHONE_WORKLET_CODE,
  microphoneSettled,
  openMicrophone,
} from "./microphone";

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

/** Returns a function that runs one block of the mic worklet: input channels in, [left, right] out. */
function microphoneChannels() {
  let instance!: { process: (input: Float32Array[][], output: Float32Array[][]) => boolean };
  runInNewContext(MICROPHONE_WORKLET_CODE, {
    AudioWorkletProcessor: class {},
    registerProcessor: (_name: string, Ctor: new () => typeof instance) => (instance = new Ctor()),
  });
  return (...channels: number[]) => {
    const output = [new Float32Array(128), new Float32Array(128)];
    instance.process([channels.map((x) => new Float32Array(128).fill(x))], [output]);
    return output.map((channel) => channel[127]);
  };
}

it("records a mono mic in both channels", () => {
  const block = microphoneChannels();
  expect(block(0.25, 0)).toEqual([0.25, 0.25]); // WebKit: two channels, right one empty
  expect(microphoneChannels()(0.25)).toEqual([0.25, 0.25]);
  expect(microphoneChannels()()).toEqual([0, 0]); // no input yet
});

it("keeps the channels of a stereo mic apart, also when the right one falls silent", () => {
  const block = microphoneChannels();
  expect(block(0.25, -0.5)).toEqual([0.25, -0.5]);
  expect(block(0.25, 0)).toEqual([0.25, 0]);
});
