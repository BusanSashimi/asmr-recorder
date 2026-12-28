// WebKit stops requestAnimationFrame, and slows page timers to about one per
// second, while the window is covered, minimised or on another Space. Timers in
// a worker keep running, so the recording loop is driven from one. Each delay is
// measured from the planned time, so late ticks do not add up.
export const FRAME_TICK_WORKER_CODE = `
onmessage = ({ data: intervalMs }) => {
  let next = performance.now();
  const tick = () => {
    postMessage(0);
    const now = performance.now();
    next += intervalMs;
    if (next < now) next = now + intervalMs;
    setTimeout(tick, next - now);
  };
  tick();
};
`;

/** Call `onTick` every `intervalMs`, visible or not, until the returned function is called. */
export function startFrameTicks(intervalMs: number, onTick: () => void): () => void {
  const url = URL.createObjectURL(
    new Blob([FRAME_TICK_WORKER_CODE], { type: "application/javascript" }),
  );
  const worker = new Worker(url);
  let last = -Infinity;
  worker.onmessage = () => {
    // Ticks queue up while the main thread is busy; run one, not a burst.
    const now = performance.now();
    if (now - last < intervalMs / 2) return;
    last = now;
    onTick();
  };
  worker.postMessage(intervalMs);
  return () => {
    worker.terminate();
    URL.revokeObjectURL(url);
  };
}
