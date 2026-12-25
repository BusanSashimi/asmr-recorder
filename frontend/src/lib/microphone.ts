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
