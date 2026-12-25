/// <reference types="node" />
import { expect, it } from "vitest";
import { runInNewContext } from "node:vm";
import { RING_BUFFER_WORKLET_CODE } from "./native-system-audio";

const RATE = 48_000;
const CHUNK = 1024;

function ringBuffer() {
  let instance!: {
    port: { onmessage: (event: { data: Float32Array[] }) => void };
    process: (input: Float32Array[][], output: Float32Array[][]) => boolean;
  };
  runInNewContext(RING_BUFFER_WORKLET_CODE, {
    AudioWorkletProcessor: class {
      port = {};
    },
    registerProcessor: (_name: string, Ctor: new () => typeof instance) => {
      instance = new Ctor();
    },
    sampleRate: RATE,
    Float32Array,
  });
  let sent = 0;
  return {
    /** Each sample holds its own capture index, so output shows which moment plays. */
    capture(chunks: number) {
      for (let i = 0; i < chunks; i++, sent += CHUNK) {
        const data = Float32Array.from({ length: CHUNK }, (_, k) => sent + k);
        instance.port.onmessage({ data: [data, data] });
      }
    },
    /** Render whole quanta and return the last sample rendered. */
    render(quanta: number) {
      const out = [new Float32Array(128), new Float32Array(128)];
      for (let i = 0; i < quanta; i++) instance.process([], [out]);
      return out[0][127];
    },
    /** How far the last rendered sample is behind the newest captured one, in ms. */
    lagMs: (sample: number) => ((sent - 1 - sample) / RATE) * 1000,
  };
}

it("plays every captured sample in order while the queue stays short", () => {
  const ring = ringBuffer();
  ring.capture(2);
  expect(ring.render(8)).toBe(CHUNK - 1);
  expect(ring.render(8)).toBe(2 * CHUNK - 1);
});

it("does not leave system audio lagging the video after the audio clock pauses", () => {
  const ring = ringBuffer();
  for (let i = 0; i < 40; i++) {
    ring.capture(1);
    ring.render(8);
  }
  // Rendering stops for ~1.1s, as measured when WebKit restarts the audio
  // devices, while ScreenCaptureKit keeps delivering.
  ring.capture(52);
  let last = 0;
  for (let i = 0; i < 40; i++) {
    ring.capture(1);
    last = ring.render(8);
  }
  expect(ring.lagMs(last)).toBeGreaterThanOrEqual(0);
  expect(ring.lagMs(last)).toBeLessThanOrEqual(200);
});
