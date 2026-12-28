# Architecture

ASMR Recorder is a [Tauri 2](https://tauri.app/) desktop app: a **React 19 + WebCodecs**
frontend (`frontend/`) and a **Rust** backend (`src-tauri/`). It targets **macOS 14+**.

There is exactly **one** recording path: the frontend WebCodecs pipeline. The legacy native
Rust recording pipeline was deleted — see
[ai-dev/doc/legacy-native-pipeline-removal.md](ai-dev/doc/legacy-native-pipeline-removal.md).

## Recording data flow (the live path)

1. **Sources** — native screen, cropped region, and/or camera — are composited onto a `<canvas>`
   in `frontend/src/components/asmr-recorder/recording-canvas.tsx`.
2. **Encode** — canvas frames are encoded in-browser by the WebCodecs `VideoEncoder` (H.264);
   mic/system audio is encoded by `AudioEncoder` (AAC). Frames are encoded at full resolution
   (no downscaling), in `recording-canvas.tsx`.
   The frame loop is timed by a worker (`frontend/src/lib/frame-ticker.ts`) because WebKit stops
   `requestAnimationFrame` while the window is covered, minimised or on another Space.
   `keep_running_when_hidden` (`src-tauri/src/lib.rs`) also stops App Nap from slowing the page
   down in that state; it uses a private WebKit setting because no public one has this effect.
3. **Mux** — encoded packets are muxed to MP4 with **`mediabunny`** (`Output` +
   `Mp4OutputFormat` + `EncodedVideo/AudioPacketSource`). mediabunny is the project's single
   muxer for both recording and trimming — the previously-used `mp4-muxer` was migrated off and
   removed (see [ai-dev/doc/mp4-muxer-to-mediabunny-migration.md](ai-dev/doc/mp4-muxer-to-mediabunny-migration.md)).
4. **Save** — the MP4 is written to disk while it is being recorded, so memory use does not grow
   with the length of the take. `recordingFileStream` (`frontend/src/lib/recording-file.ts`) sends
   the pieces with their file position over a **raw-byte** Tauri IPC to a `.partial` file
   (`src-tauri/src/recording_file.rs`), which gets its final name once the take is complete. If a
   write fails, the rest of the take waits in memory until the disk accepts it or the user presses
   Retry Save.
5. **Recover** — until Stop the file is a fragmented MP4: every keyframe (one per second) starts a
   fragment that is complete in itself and is written in one piece. At Stop, `regular_mp4.rs` adds
   the index of a regular MP4 at the end and hides the fragments' headers in one `mdat` box, without
   copying any picture or sound. A file that is cut off needs the same step: AVFoundation cannot
   open a fragmented file without its end. When the app or its page ends during a take, the next
   page start does the same for the `.partial` it finds (`recover_recordings`) and opens the take in
   Editing Mode with a notice. What is lost is the last second or two. The file is locked while it
   is being recorded, so a second copy of the app leaves it alone. A `.partial` that ended before
   its first fragment is deleted; one that cannot be read stays where it is.

If WebCodecs is unavailable the canvas falls back to `MediaRecorder` (WebM), which is kept in memory
and saved in one piece by `save_media_recording`.

### The WKWebView AAC quirk

WKWebView's `AudioEncoder` emits `decoderConfig.description` as a full MPEG-4 ES_Descriptor, but
the muxer wraps `description` in its own DecoderSpecificInfo (esds). Handing it the ES_Descriptor
double-wraps it and the audio track becomes undecodable, so `extractAudioSpecificConfig`
(`recording-canvas.tsx`) strips it down to the bare AudioSpecificConfig first. This applies to
mediabunny exactly as it did to mp4-muxer.

## Capture (Rust / ScreenCaptureKit)

`getUserMedia` (mic) works in WKWebView, but `getDisplayMedia` (screen **and** system audio) is
blocked — so screen and system audio are captured natively via ScreenCaptureKit and streamed to
the frontend over Tauri `Channel`s.

Opening a microphone pauses every `AudioContext` clock several times during the next 5 s, and that
clock times both tracks. Every mic is therefore opened with `openMicrophone`
(`frontend/src/lib/microphone.ts`), and Record stays in "Preparing…" until the last one has settled.
Listing devices does not open one: the list is read once the mic monitor runs, and only the camera
dialog opens a camera to learn the camera names.

| Module (`src-tauri/src/`) | Responsibility |
| ------------------------- | -------------- |
| `screen_stream.rs`        | SCK screen frames → JPEG → frontend over a `Channel` (with ack backpressure) |
| `jpeg_macos.rs`           | JPEG encoding of those frames with ImageIO (the `image` crate remains for resized frames and other platforms) |
| `recording_file.rs`       | The MP4 being recorded: open, write at a position, finish, discard, recover after a crash |
| `regular_mp4.rs`          | Turns the fragmented MP4 of a take into a regular one in place |
| `system_audio_stream.rs`  | SCK system / per-app audio → interleaved PCM over a `Channel` |
| `screen.rs` / `system_audio.rs` | Capture config + cfg-gated platform selection (macOS → `screencapturekit`; non-macOS → `cpal`/`scrap` fallback stubs) |
| `recording.rs`            | Device / running-app enumeration (`list_audio_apps`) |
| `lib.rs`                  | Plugin + command wiring, the recording-file commands and `save_media_recording` (trim export, WebM fallback) |
| `main.rs`                 | 4-line shim → `asmr_recorder_lib::run()` |

Native screen targets come from the recording layout's pixel requirements and the
selected crop's backing scale. ScreenCaptureKit crops in logical points and outputs
the requested pixel dimensions before Rust copies the buffer. The macOS queue holds
one pending owned frame, replacing it with newer complete frames. The JPEG worker
reserves one of two delivery credits before taking a frame; acknowledgements include
a stream identifier so retired channels cannot credit a replacement stream.

Changing layout, resolution, or frame rate reconciles native streams before Record
can start. Sections absent from the layout pause while retaining their source choices.
Replacement capture starts before the old stream is released. The frame-status reader
uses CoreFoundation numeric attachments directly because the pinned wrapper attempts
an invalid NSNumber-to-Swift-enum cast. Pending startup frames and decoded images are
retained until the active preview canvas can consume them.

Stream isolation requires `screencapturekit` 1.5.4 or newer. Version 1.5.0 sent
each sample to every globally registered handler, so cells assigned to different
displays could all show the same image. The dependency's
[upstream fix](https://github.com/doom-fish/screencapturekit-rs/pull/136) routes
callbacks through a context owned by each stream. Run
`python3 scripts/check-native-stream-routing.py` to exercise the resolved
dependency's actual callback with distinct source markers and balanced sample
references, without requesting screen permission. It fails on 1.5.0 and passes
on 1.5.4. Frontend channel mocks alone cannot catch this native dependency bug.
After the update, a signed release build was verified with four distinct full
displays in the live Grid and an extracted frame from a saved 2560×1440 take.
The take decoded without errors and passed the timing check (+19 ms start,
+49 ms end audio-minus-video offsets). Recording/Editing transitions also
restored the individual sources.

Initial timing validation on macOS 27 (2026-10-19), using the certificate-signed
optimized app: the 2560×1440/30 Grid take and 1920×1080/60 Solo take decoded without errors
and passed `scripts/check-recording-timing.py`; audio-minus-video start/end offsets
were +16/+4 ms and +3/+45 ms respectively. The Solo take averaged 56.3 encoded
frames/s under system load; this is not a guarantee of sustained 60 fps. Those
timing checks did not verify source identity and preceded the routing correction.

An isolated optimized benchmark used the same BGRA fixture, JPEG quality 80,
conversion and JPEG worker functions, with five warmups and 30 samples per case
over three runs. Median-of-run-medians fell from 44.291 ms for 2560×1440 input
resized in Rust to 10.020 ms for pre-sized 1280×720 input (77.4% less worker time).
This excludes native scaling, IPC, WebKit decoding, and final video encoding;
it does not establish a whole-app CPU reduction. Hardware validation on macOS 14
and Windows remains outstanding.

ScreenCaptureKit uses Swift interop, so the binary must be launched with
`DYLD_LIBRARY_PATH=/usr/lib/swift` (injected by the `npm run tauri` script and `dev.sh`).

## Trim editor

`frontend/src/components/asmr-recorder/trim-editor.tsx` does a **lossless transmux** with
`mediabunny` (dynamic import): it packet-copies encoded video/audio, snapping the cut-in to the
preceding keyframe, with an opt-in frame-accurate mode that re-encodes only the leading partial
GOP. Export reuses the same raw-byte `save_media_recording` IPC. See
[ai-dev/doc/trim-editor-v2-multisegment.md](ai-dev/doc/trim-editor-v2-multisegment.md).

## Editing Mode

`frontend/src/components/editor/` is the UI and `src-tauri/src/editor.rs` the bridge to the pinned
FilmCraft engine (see [docs/filmcraft-migration.md](docs/filmcraft-migration.md)). To keep playback
smooth:

- **Snapshot** — `editor_snapshot` returns nothing when the `stamp` the frontend already has is still
  right. The stamp covers everything the UI shows except playheads, which follow the transport. The
  command list is fetched once (`editor_commands`); `completeSnapshot`
  (`frontend/src/lib/editor-snapshot.ts`) puts the pieces together.
- **Hidden panels** — dockview keeps a panel mounted behind another tab. Its editor context is frozen
  until it is shown again, and a panel with its own timer or queries has to stop them when
  `usePanelVisible()` is false.
- **Playhead** — only components that call `usePlayhead()` redraw while it moves.
- **Pictures** — thumbnails and waveforms of a media file are cached by `mediaVersion`, not by the
  project revision, so an edit does not load them again.

## Distribution

Code-signed + notarized macOS builds with in-app auto-update via `tauri-plugin-updater` against
a GitHub-releases `latest.json`. See
[ai-dev/doc/packaging-and-distribution.md](ai-dev/doc/packaging-and-distribution.md) and
[ai-dev/doc/auto-update.md](ai-dev/doc/auto-update.md).

## Deeper topic docs

Detailed, code-grounded design notes live in [`ai-dev/doc/`](ai-dev/doc/):

- [legacy-native-pipeline-removal.md](ai-dev/doc/legacy-native-pipeline-removal.md) — what the single recording path replaced
- [native-screen-transport-raw-bytes.md](ai-dev/doc/native-screen-transport-raw-bytes.md) — the screen `Channel` + ack backpressure
- [native-system-audio-capture.md](ai-dev/doc/native-system-audio-capture.md) — SCK system-audio capture
- [composition-layouts.md](ai-dev/doc/composition-layouts.md) — the layout registry (Solo / PiP / Side-by-Side / 2×2)
- [next-implementations.md](ai-dev/doc/next-implementations.md) — the running roadmap / backlog
