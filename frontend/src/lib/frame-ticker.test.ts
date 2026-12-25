/// <reference types="node" />
import { afterEach, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { FRAME_TICK_WORKER_CODE, startFrameTicks } from "./frame-ticker";

afterEach(() => vi.unstubAllGlobals());

/** Run the worker for `seconds`; every timer fires `lateMs(n)` after its delay, cut to whole ms like WebKit. */
function workerTicks(intervalMs: number, seconds: number, lateMs: (n: number) => number) {
  let now = 0;
  let pending: { run: () => void; at: number } | undefined;
  const ticks: number[] = [];
  const scope = {
    performance: { now: () => now },
    postMessage: () => ticks.push(now),
    setTimeout: (run: () => void, delay: number) => {
      pending = { run, at: now + Math.max(0, Math.trunc(delay)) + lateMs(ticks.length) };
    },
    onmessage: undefined as unknown as (event: { data: number }) => void,
  };
  runInNewContext(FRAME_TICK_WORKER_CODE, scope);
  scope.onmessage({ data: intervalMs });
  while (pending && pending.at < seconds * 1000) {
    const { run, at } = pending;
    pending = undefined;
    now = at;
    run();
  }
  return ticks;
}

it.each([24, 30, 60])("keeps %i fps on average although every timer is late", (fps) => {
  const ticks = workerTicks(1000 / fps, 60, (n) => 1.2 + Math.sin(n) * 1.2);
  expect(Math.abs(ticks.length - 60 * fps)).toBeLessThanOrEqual(1);
});

it("continues at the normal pace after a long pause", () => {
  const ticks = workerTicks(1000 / 30, 10, (n) => (n === 90 ? 2000 : 0));
  const gaps = ticks.slice(1).map((t, i) => t - ticks[i]);
  expect(gaps.filter((gap) => gap > 40)).toHaveLength(1);
  expect(Math.min(...gaps)).toBeGreaterThan(30);
});

it("renders one frame for the ticks that queued up during a stall", () => {
  let now = 1000;
  const worker = { onmessage: () => {}, postMessage: vi.fn(), terminate: vi.fn() };
  vi.stubGlobal("Worker", function () {
    return worker;
  });
  vi.stubGlobal("performance", { now: () => now });
  const onTick = vi.fn();
  const stop = startFrameTicks(1000 / 30, onTick);
  worker.onmessage();
  now += 500;
  for (let i = 0; i < 15; i++) worker.onmessage();
  expect(onTick).toHaveBeenCalledTimes(2);
  now += 33;
  worker.onmessage();
  expect(onTick).toHaveBeenCalledTimes(3);
  stop();
  expect(worker.terminate).toHaveBeenCalled();
});
