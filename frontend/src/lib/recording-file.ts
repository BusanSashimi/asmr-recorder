import { invoke } from "@tauri-apps/api/core";
import type { StreamTargetChunk } from "mediabunny";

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
