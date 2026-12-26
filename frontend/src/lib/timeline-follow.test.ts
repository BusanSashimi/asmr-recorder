import { describe, expect, it } from "vitest";
import { followScroll } from "./timeline-follow";

describe("followScroll", () => {
  it("leaves the view alone while the playhead is visible", () => {
    expect(followScroll(100, 110, 0, 600)).toBeNull();
    expect(followScroll(1190, 1200, 600, 600)).toBeNull();
  });

  it("pages forward when the playhead runs off the right edge", () => {
    // visible 0…600, playhead moves from 598 to 604: new view starts a tenth of the view before it
    expect(followScroll(598, 604, 0, 600)).toBe(544);
  });

  it("follows a jump to an earlier position, such as a loop", () => {
    expect(followScroll(1500, 20, 1200, 600)).toBe(0);
    expect(followScroll(1500, 400, 1200, 600)).toBe(340);
  });

  it("shows the playhead when playback starts outside the view", () => {
    expect(followScroll(null, 2000, 0, 600)).toBe(1940);
    expect(followScroll(null, 300, 0, 600)).toBeNull();
  });

  it("does not pull the view back after the user scrolled away", () => {
    // the playhead was already outside the view at the previous tick
    expect(followScroll(300, 310, 2000, 600)).toBeNull();
  });

  it("does nothing without a visible width", () => {
    expect(followScroll(598, 604, 0, 0)).toBeNull();
  });
});
