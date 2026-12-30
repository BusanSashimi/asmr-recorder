/** Why an audio source cannot be used, in words for the Inspector, and what fixes it. */
export interface AudioIssue {
  message: string;
  /** The System Settings pane to open when the cause is a missing permission. */
  settings?: "microphone" | "screen-recording";
}

/** For the error text of the microphone monitor (`String(exception)` from getUserMedia). */
export function microphoneIssue(error: string): AudioIssue {
  if (/NotAllowedError/.test(error))
    return {
      message:
        "Allow ASMR Recorder in System Settings → Privacy & Security → Microphone.",
      settings: "microphone",
    };
  if (/NotFoundError|OverconstrainedError/.test(error))
    return { message: "No microphone was found. Connect one or choose another." };
  if (/NotReadableError/.test(error))
    return {
      message: "The microphone could not be started. Another app may be using it.",
    };
  if (/unavailable in this environment/.test(error))
    return { message: "The microphone is not available in this window." };
  return { message: "The microphone could not be opened." };
}

/** For the error text of the system-audio monitor (a message from the capture backend). */
export function systemAudioIssue(error: string): AudioIssue {
  if (/is not running/.test(error))
    return {
      message: "The chosen app is not running. Open it, or choose Entire system.",
    };
  if (/shareable content|declined|not authorized|permission/i.test(error))
    return {
      message:
        "Allow ASMR Recorder in System Settings → Privacy & Security → Screen & System Audio Recording. If it is already on, remove it with − and add it again with +. macOS may require Quit & Reopen before access takes effect.",
      settings: "screen-recording",
    };
  return { message: "System audio could not be captured." };
}
