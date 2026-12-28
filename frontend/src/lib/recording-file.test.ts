import * as mb from "mediabunny";
import { beforeEach, expect, it, vi } from "vitest";
import {
  RECORDING_FILE_FORMAT,
  recordingFileStream,
  type Attempt,
} from "./recording-file";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

/** Stand-in for the native commands: assembles the file, failing on request. */
let file: Uint8Array;
/** The file after each write. */
let states: Uint8Array[];
let opens: number;
let failures: number;
beforeEach(() => {
  file = new Uint8Array();
  states = [];
  opens = 0;
  failures = 0;
  invoke.mockReset();
  invoke.mockImplementation(async (command: string, data: Uint8Array, options) => {
    if (failures > 0) {
      failures--;
      throw new Error("No space left on device");
    }
    if (command === "open_recording_file") {
      opens++;
      return;
    }
    const position = Number(options.headers["x-position"]);
    const next = new Uint8Array(Math.max(file.length, position + data.length));
    next.set(file);
    next.set(data, position);
    file = next;
    states.push(file);
  });
});

const retry: Attempt = async (step) => {
  for (;;) {
    try {
      return await step();
    } catch {
      /* try again */
    }
  }
};

/** Mux 90 video packets of 1 KB, each filled with its own index, with a keyframe every 30. */
async function record() {
  const output = new mb.Output({
    format: new mb.Mp4OutputFormat(RECORDING_FILE_FORMAT),
    target: new mb.StreamTarget(recordingFileStream(retry)),
  });
  const video = new mb.EncodedVideoPacketSource("avc");
  output.addVideoTrack(video);
  await output.start();
  const description = new Uint8Array([
    1, 0x42, 0, 0x1f, 0xff, 0xe1, 0, 4, 0x67, 0x42, 0, 0x1f, 1, 0, 4, 0x68, 0xce, 0x3c, 0x80,
  ]);
  for (let i = 0; i < 90; i++)
    await video.add(
      new mb.EncodedPacket(
        new Uint8Array(1024).fill(i),
        i % 30 ? "delta" : "key",
        i / 30,
        1 / 30,
      ),
      i ? undefined : {
        decoderConfig: { codec: "avc1.42001f", codedWidth: 64, codedHeight: 64, description },
      },
    );
  video.close();
  await output.finalize();
}

/** The indexes of the packets that can be read from an MP4. */
async function read(mp4: Uint8Array) {
  const input = new mb.Input({
    formats: mb.ALL_FORMATS,
    source: new mb.BufferSource(mp4),
  });
  const sink = new mb.EncodedPacketSink((await input.getPrimaryVideoTrack())!);
  const packets: number[] = [];
  for await (const packet of sink.packets()) {
    expect(packet.data.byteLength).toBe(1024);
    packets.push(packet.data[512]);
  }
  return packets;
}

it("leaves a readable MP4 on disk after every second of the take", async () => {
  await record();
  expect(opens).toBe(1);
  const upTo = (length: number) => Array.from({ length }, (_, i) => i);
  // The first write is the start of the file, before there is any picture.
  expect(states).toHaveLength(4);
  expect(await read(states[1])).toEqual(upTo(30));
  expect(await read(states[2])).toEqual(upTo(60));
  expect(await read(states[3])).toEqual(upTo(90));
});

it("produces the same file when creating it and writing to it fail at first", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 0 });
  await record();
  const expected = file;
  file = new Uint8Array();
  opens = 0;
  failures = 3;
  await record();
  vi.useRealTimers();
  expect(opens).toBe(1);
  expect(file).toEqual(expected);
});
