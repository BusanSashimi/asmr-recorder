import { invoke } from "@tauri-apps/api/core";
import type { IsobmffOutputFormatOptions, StreamTargetChunk } from "mediabunny";

/** Every keyframe starts a fragment that is complete in itself and written in one piece, so a
 * take that is cut off can be recovered up to its last second or two. The backend turns the file
 * into a regular MP4 at the end (`regular_mp4.rs`). */
export const RECORDING_FILE_FORMAT: IsobmffOutputFormatOptions = {
  fastStart: "fragmented",
  // Less than the time between two keyframes, which varies a little.
  minimumFragmentDuration: 0.5,
};

/** Runs one disk step, repeating it until it works. */
export type Attempt = <T>(step: () => Promise<T>) => Promise<T>;

/** A muxer destination that writes the MP4 to disk while it is recorded. The
 * stream waits for each write, so while the disk refuses data the rest of the
 * take queues in memory and nothing is lost. */
export function recordingFileStream(attempt: Attempt) {
  let opened = false;
  return new WritableStream<StreamTargetChunk>({
    write: ({ data, position }) =>
      attempt(async () => {
        if (!opened) await invoke("open_recording_file");
        opened = true;
        await invoke("write_recording_file", data, {
          headers: { "x-position": String(position) },
        });
      }),
  });
}
