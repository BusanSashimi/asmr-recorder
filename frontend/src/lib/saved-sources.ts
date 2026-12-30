import type { ScreenRegion } from "@/types/recording";
import type { DisplayInfo } from "./native-screen";

/** What it takes to open the last used source of a section again. */
export type SavedSource =
  | { source: "screen"; display: DisplayInfo; region: ScreenRegion }
  | { source: "camera"; deviceId: string; deviceName: string };

const KEY = "asmr-recorder:sources";

/** The last used sources by section index. */
export function loadSavedSources(): Record<number, SavedSource> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}");
  } catch {
    return {};
  }
}

/** Call this for a choice of the user only, so that a source that is unplugged stays saved. */
export function saveSource(section: number, source: SavedSource | null): void {
  const saved = loadSavedSources();
  if (source) saved[section] = source;
  else delete saved[section];
  try {
    localStorage.setItem(KEY, JSON.stringify(saved));
  } catch {
    // localStorage unavailable
  }
}

/** A camera that does not answer must not keep the user from recording. */
export const RESTORE_LIMIT_MS = 10_000;

let restoring: Promise<unknown> = Promise.resolve();

export function trackRestore(restore: Promise<unknown>): void {
  const limit = new Promise((resolve) => setTimeout(resolve, RESTORE_LIMIT_MS));
  restoring = Promise.all([restoring, Promise.race([restore, limit])]);
}

/** Resolves once no saved source is still being opened, so that a take has them from the start. */
export async function sourcesRestored(): Promise<void> {
  let seen: Promise<unknown>;
  do {
    seen = restoring;
    await seen;
  } while (seen !== restoring); // another restore began meanwhile
}
