import { createContext, useContext, useSyncExternalStore } from "react";
import type { ProgramTransport } from "@/lib/editor-transport";
import type {
  EditorSnapshot,
  EffectDefinition,
  NativeSnapshot,
  Params,
} from "@/types/editor";
interface EditorContextValue {
  snapshot: EditorSnapshot | null;
  effects: EffectDefinition[];
  error: string | null;
  busy: boolean;
  query: (command: string, params?: Params) => Promise<unknown>;
  /** The latest state. Only Editing Mode follows it by itself. */
  refresh: () => Promise<NativeSnapshot | null>;
  execute: (command: string, params?: Params) => Promise<unknown>;
  importFiles: () => Promise<void>;
  importTake: (path: string) => Promise<void>;
  saveProject: (as?: boolean) => Promise<boolean>;
  openProject: () => Promise<void>;
}
export const EditorContext = createContext<EditorContextValue | null>(null);

export function useEditor() {
  const context = useContext(EditorContext);
  if (!context) throw new Error("Missing EditorProvider");
  return context;
}

export const TransportContext = createContext<ProgramTransport | null>(null);
/** False while a panel is behind another tab. It stays mounted, so it must stop its own timers. */
export const PanelVisibleContext = createContext(true);

export const usePanelVisible = () => useContext(PanelVisibleContext);

const never = () => () => {};

/** Position of the program playhead. Only the component that calls this redraws as it moves. */
export function usePlayhead() {
  const transport = useContext(TransportContext);
  const visible = usePanelVisible();
  const { snapshot } = useEditor();
  const time = useSyncExternalStore(
    transport && visible ? transport.subscribe : never,
    () => transport?.getSnapshot().time ?? null,
  );
  const sequence = snapshot?.state.active_sequence;
  return time ?? (sequence ? snapshot.state.playheads[sequence] : null) ?? "0";
}

export function usePlaying() {
  const transport = useContext(TransportContext);
  return useSyncExternalStore(
    transport?.subscribe ?? never,
    () => !!transport?.getSnapshot().status?.playing,
  );
}
