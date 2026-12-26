/**
 * Where to scroll the timeline so that the playhead stays in view during playback, or null to
 * leave the scroll alone.
 *
 * `x` and `previousX` are playhead positions in pixels from the start of the timeline;
 * `previousX` is null when playback has just started. `view` is the width in which clips show.
 * The view moves only when the playhead leaves it: after the user scrolls somewhere else during
 * playback the view stays where they put it.
 */
export function followScroll(
  previousX: number | null,
  x: number,
  scrollLeft: number,
  view: number,
): number | null {
  const visible = (p: number) => p >= scrollLeft && p <= scrollLeft + view;
  if (view <= 0 || visible(x)) return null;
  if (previousX !== null && !visible(previousX)) return null;
  // A tenth of the view stays behind the playhead, so what was just played remains visible.
  return Math.max(0, x - view * 0.1);
}
