/** Audio is the master clock when recording sound. Video may drop frames under
 * load; it must not drift ahead by using a different clock from the samples. */
export function recordingTimestampUs(
  wallSeconds: number,
  audioSeconds: number | null,
  previousTimestampUs = -1,
): number | null {
  const timestamp = Math.max(
    0,
    Math.round((audioSeconds ?? wallSeconds) * 1_000_000),
  );
  return timestamp > previousTimestampUs ? timestamp : null;
}

/** Samples that CoreAudio's AAC encoder puts in front of the sound. */
const AAC_PRIMING_FRAMES = 2112;

/** When the sound of an encoded packet plays, in seconds. The encoder does not
 * report its priming, and WebKit also stamps every packet 896 frames late, so
 * count from the first packet. Priming comes out negative: the muxer marks that
 * part as hidden and players start with the sound itself. */
export function audioPacketSeconds(
  packetUs: number,
  firstPacketUs: number,
  firstInputUs: number,
  sampleRate: number,
): number {
  return (
    (packetUs - firstPacketUs + firstInputUs) / 1_000_000 -
    AAC_PRIMING_FRAMES / sampleRate
  );
}
