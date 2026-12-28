import type {
  CommandSpec,
  EditorSnapshot,
  NativeSnapshot,
} from "@/types/editor";

/** Adds what the native side leaves out because it is fixed or already in the project. */
export function completeSnapshot(
  { disabled, ...native }: NativeSnapshot,
  specs: CommandSpec[],
  mediaEpoch: number,
): EditorSnapshot {
  const { active_sequence } = native.state;
  return {
    ...native,
    mediaEpoch,
    sequence:
      (active_sequence && native.project.items[active_sequence]?.kind.Sequence) ||
      null,
    commands: specs.map((spec) => ({
      ...spec,
      enabled: !(spec.id in disabled),
      reason: disabled[spec.id] ?? null,
    })),
  };
}

const versions = new WeakMap<object, string>();

/**
 * Cache key for the thumbnails and waveform of a project item. For a media file it changes only
 * with the file, so editing the timeline does not decode every clip again.
 */
export function mediaVersion(snapshot: EditorSnapshot, item: string): string {
  const kind = snapshot.project.items[item]?.kind;
  if (kind?.Subclip) return mediaVersion(snapshot, kind.Subclip.parent);
  // Sequences and graphics are drawn from the project, which any edit can change.
  if (!kind?.Media) return snapshot.revision;
  let version = versions.get(kind.Media);
  if (!version) {
    version = JSON.stringify(kind.Media);
    versions.set(kind.Media, version);
  }
  return `${snapshot.mediaEpoch}:${version}`;
}
