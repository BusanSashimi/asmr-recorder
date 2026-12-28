import { describe, expect, it } from "vitest";
import type { NativeSnapshot } from "@/types/editor";
import { completeSnapshot, mediaVersion } from "./editor-snapshot";

const file = (path: string) => ({
  Media: { source: { File: { path } }, info: { duration: "1" } },
});

function native(
  revision: string,
  items: Record<string, unknown>,
  active_sequence: string | null = "1",
) {
  return {
    revision,
    project: { items },
    state: { active_sequence },
    disabled: { "edit.undo": "Nothing to undo" },
  } as unknown as NativeSnapshot;
}

describe("completeSnapshot", () => {
  const sequence = { video_tracks: [] };
  const items = { "1": { kind: { Sequence: sequence } }, "2": { kind: file("/a.mp4") } };
  const specs = ["edit.undo", "edit.copy"].map((id) => ({
    id,
    label: id,
    menu: [],
    shortcut: null,
    params: "{}",
  }));

  it("marks only the listed commands as disabled", () => {
    const { commands } = completeSnapshot(native("1", items), specs, 0);
    expect(commands.map((c) => [c.id, c.enabled, c.reason])).toEqual([
      ["edit.undo", false, "Nothing to undo"],
      ["edit.copy", true, null],
    ]);
  });

  it("finds the active sequence in the project", () => {
    expect(completeSnapshot(native("1", items), specs, 0).sequence).toBe(sequence);
    expect(completeSnapshot(native("1", items, null), specs, 0).sequence).toBeNull();
    expect(completeSnapshot(native("1", items, "9"), specs, 0).sequence).toBeNull();
  });
});

describe("mediaVersion", () => {
  const items = (path = "/a.mp4") => ({
    "1": { kind: { Sequence: {} } },
    "2": { kind: file(path) },
    "3": { kind: { Subclip: { parent: "2" } } },
    "4": { kind: { Graphic: {} } },
  });
  const at = (revision: string, epoch = 0, path?: string) =>
    completeSnapshot(native(revision, items(path)), [], epoch);

  it("survives an edit for media files and their subclips", () => {
    expect(mediaVersion(at("2"), "2")).toBe(mediaVersion(at("1"), "2"));
    expect(mediaVersion(at("2"), "3")).toBe(mediaVersion(at("1"), "2"));
  });

  it("changes when the file or its availability may have changed", () => {
    expect(mediaVersion(at("1", 0, "/b.mp4"), "2")).not.toBe(mediaVersion(at("1"), "2"));
    expect(mediaVersion(at("1", 1), "2")).not.toBe(mediaVersion(at("1"), "2"));
  });

  it("changes with every edit for anything drawn from the project", () => {
    for (const item of ["1", "4", "missing"])
      expect(mediaVersion(at("2"), item)).not.toBe(mediaVersion(at("1"), item));
  });
});
