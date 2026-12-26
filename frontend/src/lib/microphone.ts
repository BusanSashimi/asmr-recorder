/**
 * After a mic is opened, WebKit creates a voice-processing unit and discards it
 * about 3s later. Each step restarts the audio devices and stops every
 * AudioContext clock for about 0.3s. Measured on macOS 27, the last stop ends
 * 5.1s after the mic opens; the rest is margin.
 */
export const MICROPHONE_SETTLE_MS = 6000;

let settling: Promise<unknown> = Promise.resolve();

/** getUserMedia for audio. Use this for every mic so recording can wait for it to settle. */
export function openMicrophone(audio: true | MediaTrackConstraints): Promise<MediaStream> {
  const stream = navigator.mediaDevices.getUserMedia({ audio });
  const settled = stream.then(
    () => new Promise((resolve) => setTimeout(resolve, MICROPHONE_SETTLE_MS)),
    () => {},
  );
  settling = Promise.all([settling, settled]);
  return stream;
}

/** Resolves once no recently opened mic can still pause the audio clock. */
export async function microphoneSettled(): Promise<void> {
  let seen: Promise<unknown>;
  do {
    seen = settling;
    await seen;
  } while (seen !== settling); // another mic was opened meanwhile
}

const MICROPHONE_WORKLET_NAME = "microphone-channels";

/**
 * WebKit opens a mic without echo cancellation as two channels, also when the
 * device has one, and leaves the right one empty. Copy left to right until the
 * right channel carries a signal, so a real stereo mic keeps its two channels.
 */
export const MICROPHONE_WORKLET_CODE = `
class MicrophoneChannelsProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._stereo = false;
  }
  process(inputs, outputs) {
    const [left, right] = inputs[0];
    if (!left) return true;
    if (right && !this._stereo) this._stereo = right.some((x) => x !== 0);
    outputs[0][0].set(left);
    outputs[0][1].set(this._stereo && right ? right : left);
    return true;
  }
}
registerProcessor('${MICROPHONE_WORKLET_NAME}', MicrophoneChannelsProcessor);
`;

/** A Web Audio source for `stream` that has sound in both channels. */
export async function createMicrophoneSource(
  context: AudioContext,
  stream: MediaStream,
): Promise<AudioNode> {
  const source = context.createMediaStreamSource(stream);
  try {
    const url = URL.createObjectURL(
      new Blob([MICROPHONE_WORKLET_CODE], { type: "application/javascript" }),
    );
    try {
      await context.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    const channels = new AudioWorkletNode(context, MICROPHONE_WORKLET_NAME, {
      outputChannelCount: [2],
    });
    source.connect(channels);
    return channels;
  } catch (error) {
    console.warn("[Microphone] AudioWorklet unavailable; a mono mic stays in the left channel:", error);
    return source;
  }
}
