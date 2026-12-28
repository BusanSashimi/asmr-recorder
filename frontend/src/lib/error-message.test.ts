import { describe, expect, it } from "vitest";
import { errorMessage } from "./error-message";

describe("errorMessage", () => {
  it("drops the exception class", () => {
    expect(errorMessage(new Error("Retry saving the previous recording before starting another."))).toBe(
      "Retry saving the previous recording before starting another.",
    );
    expect(errorMessage(new TypeError("x is not a function"))).toBe("x is not a function");
    expect(errorMessage(new DOMException("VideoEncoder is not configured", "InvalidStateError"))).toBe(
      "VideoEncoder is not configured",
    );
  });

  it("keeps messages from the backend as they are", () => {
    expect(errorMessage("Unsupported media: the file has no decodable video track")).toBe(
      "Unsupported media: the file has no decodable video track",
    );
    expect(errorMessage({ kind: "cancelled", message: "Capture was cancelled" })).toBe("Capture was cancelled");
  });

  it("puts file errors in plain words", () => {
    expect(errorMessage("Failed to save video file: No space left on device (os error 28)")).toBe(
      "The disk is full. Free up some space and try again.",
    );
    expect(errorMessage("Failed to save video file: Permission denied (os error 13)")).toBe(
      "ASMR Recorder is not allowed to write to that folder.",
    );
    expect(errorMessage("Failed to save video file: No such file or directory (os error 2)")).toBe(
      "The file or its folder no longer exists.",
    );
    expect(errorMessage("Read-only file system (os error 30)")).toBe("The disk is read-only.");
  });

  it("does not mistake other numbers for a known file error", () => {
    expect(errorMessage("Interrupted system call (os error 20)")).toBe("Interrupted system call (os error 20)");
    expect(errorMessage("Screen recording permission denied")).toBe("Screen recording permission denied");
  });

  it("puts device and encoder exceptions in plain words", () => {
    expect(errorMessage(new DOMException("The request is not allowed", "NotAllowedError"))).toBe(
      "Access was denied. Check System Settings → Privacy & Security.",
    );
    expect(errorMessage(new DOMException("Requested device not found", "NotFoundError"))).toBe(
      "The device was not found. Check that it is connected.",
    );
    expect(errorMessage(new DOMException("Encoding task failed", "EncodingError"))).toBe(
      "The video encoder stopped working.",
    );
  });
});
