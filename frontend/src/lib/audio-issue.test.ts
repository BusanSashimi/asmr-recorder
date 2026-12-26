import { describe, expect, it } from "vitest";
import { microphoneIssue, systemAudioIssue } from "./audio-issue";

describe("microphoneIssue", () => {
  it("points a denied permission to the Microphone settings", () => {
    const issue = microphoneIssue(
      "NotAllowedError: The request is not allowed by the user agent or the platform in the current context, possibly because the user denied permission.",
    );
    expect(issue.settings).toBe("microphone");
    expect(issue.message).toContain("Privacy & Security → Microphone");
  });

  it("names a missing or busy device without offering settings", () => {
    expect(microphoneIssue("NotFoundError: Requested device not found")).toEqual({
      message: "No microphone was found. Connect one or choose another.",
    });
    expect(microphoneIssue("OverconstrainedError: Invalid constraint").settings).toBeUndefined();
    expect(microphoneIssue("NotReadableError: Could not start audio source").message).toContain("Another app");
  });

  it("has a general answer for anything else", () => {
    expect(microphoneIssue("AbortError: Starting audio failed")).toEqual({
      message: "The microphone could not be opened.",
    });
    expect(microphoneIssue("Microphone unavailable in this environment").message).toBe(
      "The microphone is not available in this window.",
    );
  });
});

describe("systemAudioIssue", () => {
  it("points a refused capture to the Screen & System Audio Recording settings", () => {
    const issue = systemAudioIssue(
      "Failed to initialize system audio capture: Failed to get shareable content: The user declined TCCs for application, window, display capture",
    );
    expect(issue.settings).toBe("screen-recording");
    expect(issue.message).toContain("Screen & System Audio Recording");
  });

  it("says when the chosen app is gone", () => {
    expect(
      systemAudioIssue(
        "Failed to initialize system audio capture: App 'com.apple.Music' is not running or not accessible via SCK",
      ),
    ).toEqual({ message: "The chosen app is not running. Open it, or choose Entire system." });
  });

  it("has a general answer for anything else", () => {
    expect(systemAudioIssue("Failed to start capture: stream error")).toEqual({
      message: "System audio could not be captured.",
    });
  });
});
