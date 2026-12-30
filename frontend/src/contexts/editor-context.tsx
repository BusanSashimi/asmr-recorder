import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";
import { EditorContext } from "./editor-state";
import { toast } from "@/hooks/use-toast";
import { completeSnapshot } from "@/lib/editor-snapshot";
import type {
  CommandSpec,
  EffectDefinition,
  NativeSnapshot,
  Params,
} from "@/types/editor";

// These can bring back or swap a media file without changing its entry in the project.
const CHANGES_MEDIA = /^(media\.|file\.(open|revert|recover)$)/;

export function EditorProvider({ children }: { children: ReactNode }) {
  const [native, setNative] = useState<NativeSnapshot | null>(null);
  const [specs, setSpecs] = useState<CommandSpec[]>([]);
  const [mediaEpoch, setMediaEpoch] = useState(0);
  const snapshot = useMemo(
    () => native && completeSnapshot(native, specs, mediaEpoch),
    [native, specs, mediaEpoch],
  );
  const [effects, setEffects] = useState<EffectDefinition[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(0);
  const snapshotRef = useRef(native);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const update = useCallback((value: NativeSnapshot) => {
    snapshotRef.current = value;
    setNative(value);
  }, []);
  const refresh = useCallback(async () => {
    if (!isTauri()) {
      setError("Open ASMR Recorder in the desktop app to edit media.");
      return null;
    }
    try {
      await queue.current.catch(() => {});
      const value = await invoke<NativeSnapshot | null>("editor_snapshot", {
        known: snapshotRef.current?.stamp ?? null,
      });
      if (value) update(value);
    } catch (e) {
      setError(String(e));
    }
    return snapshotRef.current;
  }, [update]);
  useEffect(() => {
    void refresh();
    if (!isTauri()) return;
    void invoke<EffectDefinition[]>("editor_effects")
      .then(setEffects)
      .catch((e) => setError(String(e)));
    void invoke<CommandSpec[]>("editor_commands")
      .then(setSpecs)
      .catch((e) => setError(String(e)));
  }, [refresh]);

  const execute = useCallback(
    (command: string, params: Params = {}) => {
      setPending((n) => n + 1);
      const task = queue.current
        .catch(() => {})
        .then(async () => {
          try {
            const response = await invoke<{
              result: unknown;
              snapshot: NativeSnapshot;
            }>("editor_execute", {
              command,
              params,
              revision: snapshotRef.current?.revision ?? null,
            });
            update(response.snapshot);
            if (CHANGES_MEDIA.test(command)) setMediaEpoch((n) => n + 1);
            setError(null);
            const result = response.result as { errors?: string[] } | null;
            if (result?.errors?.length)
              toast({
                title: "Some media could not be imported",
                description: result.errors.join("\n"),
                variant: "destructive",
              });
            return response.result;
          } catch (e) {
            try {
              update(await invoke<NativeSnapshot>("editor_snapshot"));
            } catch {
              /* preserve original operation error */
            }
            setError(String(e));
            throw e;
          } finally {
            setPending((n) => n - 1);
          }
        });
      queue.current = task;
      return task;
    },
    [update],
  );
  const query = useCallback(
    (command: string, params: Params = {}) =>
      invoke("editor_query", { command, params }),
    [],
  );
  const importTake = useCallback(
    (path: string) => {
      setPending((n) => n + 1);
      const task = queue.current
        .catch(() => {})
        .then(async () => {
          try {
            update(
              await invoke<NativeSnapshot>("editor_import_take", { path }),
            );
            setError(null);
          } catch (e) {
            setError(String(e));
            throw e;
          } finally {
            setPending((n) => n - 1);
          }
        });
      queue.current = task;
      return task;
    },
    [update],
  );
  const importFiles = useCallback(async () => {
    const paths = await open({ multiple: true, title: "Import Media" });
    if (paths)
      await execute("file.import", {
        paths: Array.isArray(paths) ? paths : [paths],
      });
  }, [execute]);
  const saveProject = useCallback(
    async (as = false) => {
      const path =
        (!as && snapshotRef.current?.path) ||
        (await save({
          title: "Save Project",
          defaultPath: `${snapshotRef.current?.project.name ?? "Untitled"}.fcproj`,
          filters: [{ name: "Filmcraft Project", extensions: ["fcproj"] }],
        }));
      if (!path) return false;
      await execute("file.saveAs", { path });
      return true;
    },
    [execute],
  );
  const openProject = useCallback(async () => {
    const path = await open({
      title: "Open Project",
      filters: [{ name: "Filmcraft Project", extensions: ["fcproj"] }],
    });
    if (typeof path === "string") await execute("file.open", { path });
  }, [execute]);
  return (
    <EditorContext.Provider
      value={{
        snapshot,
        effects,
        error,
        query,
        busy: pending > 0,
        refresh,
        execute,
        importTake,
        importFiles,
        saveProject,
        openProject,
      }}
    >
      {children}
    </EditorContext.Provider>
  );
}
