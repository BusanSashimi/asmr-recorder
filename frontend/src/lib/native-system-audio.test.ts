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

/** Capture and render at the same speed, and return the lag at the end in ms. */
function run(ring: ReturnType<typeof ringBuffer>, chunks: number) {
  let last = 0;
  for (let i = 0; i < chunks; i++) {
    ring.capture(1);
    last = ring.render(8);
  }
  return ring.lagMs(last);
}

it("waits for a short queue and then plays every captured sample in order", () => {
  const ring = ringBuffer();
  ring.capture(2);
  expect(ring.render(8)).toBe(0);
  ring.capture(1);
  expect(ring.render(8)).toBe(CHUNK - 1);
  expect(ring.render(8)).toBe(2 * CHUNK - 1);
});

it("lags by the same short time however much was waiting at the start", () => {
  for (const waiting of [0, 3, 5, 9, 40]) {
    const ring = ringBuffer();
    ring.capture(waiting);
    const lag = run(ring, 60);
    expect(lag).toBeGreaterThanOrEqual(25);
    expect(lag).toBeLessThanOrEqual(55);
  }
});

it("returns to a short lag after the audio clock pauses", () => {
  const ring = ringBuffer();
  run(ring, 40);
  // Rendering stops for ~1.1s, as measured when WebKit restarts the audio
  // devices, while ScreenCaptureKit keeps delivering.
  ring.capture(52);
  const lag = run(ring, 40);
  expect(lag).toBeGreaterThanOrEqual(25);
  expect(lag).toBeLessThanOrEqual(55);
});

it("keeps every sample while chunks arrive unevenly", () => {
  const ring = ringBuffer();
  run(ring, 40);
  const before = run(ring, 1);
  // One chunk arrives 21ms late, together with the next one.
  ring.render(8);
  ring.capture(2);
  ring.render(8);
  expect(run(ring, 40)).toBeCloseTo(before, 5);
});

it("collects a short queue again after running dry", () => {
  const ring = ringBuffer();
  run(ring, 40);
  expect(ring.render(40)).toBe(0);
  ring.capture(1);
  expect(ring.render(1)).toBe(0);
  const lag = run(ring, 40);
  expect(lag).toBeGreaterThanOrEqual(25);
  expect(lag).toBeLessThanOrEqual(55);
});
