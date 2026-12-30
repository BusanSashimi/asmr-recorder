import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadSavedSources, RESTORE_LIMIT_MS, saveSource, sourcesRestored, trackRestore, type SavedSource } from "./saved-sources";

const screen: SavedSource = {
  source: "screen",
  display: { index: 0, displayId: 7, width: 1512, height: 982, isPrimary: true, pointPixelScale: 2 },
  region: { x: 10, y: 20, width: 640, height: 360 },
};
const camera: SavedSource = { source: "camera", deviceId: "cam", deviceName: "Camera" };

let stored: Record<string, string>;
beforeEach(() => {
  stored = {};
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored[key] ?? null,
    setItem: (key: string, value: string) => { stored[key] = value; },
  });
});

afterEach(() => { vi.useRealTimers(); });

it("keeps the last source of each section", () => {
  expect(loadSavedSources()).toEqual({});
  saveSource(0, camera);
  saveSource(2, camera);
  saveSource(0, screen);
  expect(loadSavedSources()).toEqual({ 0: screen, 2: camera });
});

it("forgets a section that was cleared", () => {
  saveSource(0, screen);
  saveSource(1, camera);
  saveSource(0, null);
  expect(loadSavedSources()).toEqual({ 1: camera });
});

it("starts without sources when the stored text cannot be read or written", () => {
  stored["asmr-recorder:sources"] = "{";
  expect(loadSavedSources()).toEqual({});
  vi.stubGlobal("localStorage", {
    getItem: () => { throw new Error("denied"); },
    setItem: () => { throw new Error("denied"); },
  });
  expect(loadSavedSources()).toEqual({});
  expect(() => saveSource(0, screen)).not.toThrow();
});

it("waits for every restore, also for one that begins meanwhile", async () => {
  let first!: () => void;
  let second!: () => void;
  trackRestore(new Promise<void>((resolve) => { first = resolve; }));
  let done = false;
  const waiting = sourcesRestored().then(() => { done = true; });
  trackRestore(new Promise<void>((resolve) => { second = resolve; }));
  first();
  await new Promise((resolve) => setTimeout(resolve));
  expect(done).toBe(false);
  second();
  await waiting;
  expect(done).toBe(true);
});

it("does not wait forever for a camera that never answers", async () => {
  vi.useFakeTimers();
  trackRestore(new Promise(() => {}));
  let done = false;
  void sourcesRestored().then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(RESTORE_LIMIT_MS - 1);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(done).toBe(true);
});
