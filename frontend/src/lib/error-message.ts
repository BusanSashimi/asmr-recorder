/**
 * Text to show a person for a caught value. Exceptions print as "EncodingError: Encoding task
 * failed" and file errors as "… (os error 28)". Known causes are put in plain words; anything
 * else only loses its exception-class prefix.
 */
const KNOWN: [RegExp, string][] = [
  [/os error 28\b/, "The disk is full. Free up some space and try again."],
  [/os error 30\b/, "The disk is read-only."],
  [/os error (1|13)\b/, "ASMR Recorder is not allowed to write to that folder."],
  [/os error 2\b/, "The file or its folder no longer exists."],
  [/^NotAllowedError\b/, "Access was denied. Check System Settings → Privacy & Security."],
  [/^(NotFoundError|OverconstrainedError)\b/, "The device was not found. Check that it is connected."],
  [/^NotReadableError\b/, "The device could not be started. Another app may be using it."],
  [/^EncodingError\b/, "The video encoder stopped working."],
];

export function errorMessage(error: unknown): string {
  const text =
    error && typeof error === "object" && !(error instanceof Error) && "message" in error
      ? String(error.message)
      : String(error);
  for (const [pattern, message] of KNOWN) if (pattern.test(text)) return message;
  return text.replace(/^(?:\w*Error|DOMException): /, "");
}
