import {
  lazy,
  Suspense,
  useState,
  useEffect,
  useEffectEvent,
  useCallback,
  useRef,
} from "react";
import { motion } from "motion/react";
import { AlertTriangle } from "lucide-react";
import { Toolbar } from "./asmr-recorder/toolbar";
import { Inspector } from "./asmr-recorder/inspector";
import { Preview } from "./asmr-recorder/preview";
import { Timeline } from "./asmr-recorder/timeline";
import { TrimEditor } from "./asmr-recorder/trim-editor";
import { Toaster } from "@/components/ui/toaster";
import {
  RecordingProvider,
  useRecordingContext,
} from "@/contexts/recording-context";
import { toast } from "@/hooks/use-toast";
import { errorMessage } from "@/lib/error-message";
import { checkForUpdate, applyUpdate, relaunch } from "@/lib/updater";
import type { Update } from "@/lib/updater";
import { spring } from "@/lib/motion";
import { EditorProvider } from "@/contexts/editor-context";
import { useEditor } from "@/contexts/editor-state";
import type { NativeSnapshot } from "@/types/editor";
import { SegmentedControl } from "./ui/segmented-control";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { suspendNativeScreens } from "@/lib/native-screen";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "./ui/dialog";
import { invoke, isTauri } from "@tauri-apps/api/core";

const EditingWorkspace = lazy(() =>
  import("./editor/workspace").then((module) => ({
    default: module.EditingWorkspace,
  })),
);

function readInspectorOpen(): boolean {
  try {
    const raw = localStorage.getItem("asmr.inspectorOpen");
    if (raw === null) return true;
    return raw === "true";
  } catch {
    return true;
  }
}

function writeInspectorOpen(value: boolean): void {
  try {
    localStorage.setItem("asmr.inspectorOpen", String(value));
  } catch {
    // ignore
  }
}

function ASMRRecorderContent() {
  const {
    status,
    isExternalRecording,
    isSaving,
    isPreparingCapture,
    setCaptureActive,
    sectionState,
  } = useRecordingContext();
  const editor = useEditor();
  const { importTake, refresh, saveProject } = editor;
  const [closing, setClosing] = useState(false);
  // Whether the unsaved-project question is about the restart that finishes an update rather
  // than about closing the window.
  const [restarting, setRestarting] = useState(false);
  const [switching, setSwitching] = useState(false);
  const switchLock = useRef(false);
  const [mode, setMode] = useState<"recording" | "editing">("recording");
  const [saveFailure, setSaveFailure] = useState<{
    message: string;
    retryable: boolean;
  } | null>(null);
  // About the take, and stays until dismissed or the next take: it was cut short but saved, or
  // it cannot be written to disk right now.
  const [notice, setNotice] = useState<{
    message: string;
    dismissible: boolean;
  } | null>(null);
  const [saveProgress, setSaveProgress] = useState("Saving recording…");
  const [handoffPaths, setHandoffPaths] = useState<string[]>([]);
  const switchMode = useCallback(
    async (next: "recording" | "editing") => {
      if (
        status.isRecording ||
        isExternalRecording ||
        isSaving ||
        switchLock.current
      )
        return;
      switchLock.current = true;
      setSwitching(true);
      try {
        await invoke("editor_transport", { action: "pause", time: null }).catch(
          () => {},
        );
        await suspendNativeScreens(next === "editing").catch((e) =>
          toast({
            title: "Capture device",
            description: errorMessage(e),
            variant: "destructive",
          }),
        );
        sectionState.sections.forEach((s) =>
          s.stream?.getTracks().forEach((t) => {
            t.enabled = next === "recording";
          }),
        );
        setCaptureActive(next === "recording");
        setMode(next);
      } finally {
        switchLock.current = false;
        setSwitching(false);
      }
    },
    [
      status.isRecording,
      isExternalRecording,
      isSaving,
      sectionState.sections,
      setCaptureActive,
    ],
  );
  useEffect(() => {
    const saved = (event: Event) => {
      const { path, interruption } = (
        event as CustomEvent<{ path: string; interruption?: string | null }>
      ).detail;
      setSaveFailure(null);
      setNotice(
        interruption
          ? {
              message: `${interruption} The part recorded until then was saved.`,
              dismissible: true,
            }
          : null,
      );
      setHandoffPaths((paths) => [...paths, path]);
    };
    const stalled = (event: Event) => {
      const message = (event as CustomEvent<string | null>).detail;
      setNotice(message ? { message, dismissible: false } : null);
    };
    // What the last take left on screen does not describe the new one.
    const started = () => {
      setNotice(null);
      setSaveFailure((failure) => (failure?.retryable ? failure : null));
    };
    const failed = (event: Event) => {
      const { message, retryable } = (
        event as CustomEvent<{ message: string; retryable: boolean }>
      ).detail;
      setSaveFailure({ message: errorMessage(message), retryable });
      // That take is over for good, so a warning about writing it no longer applies.
      if (!retryable) setNotice(null);
    };
    const progress = (e: Event) =>
      setSaveProgress((e as CustomEvent<string>).detail);
    window.addEventListener("recordingSaveProgress", progress);
    window.addEventListener("recordingSaved", saved);
    window.addEventListener("recordingSaveFailed", failed);
    window.addEventListener("recordingWriteStalled", stalled);
    window.addEventListener("recordingStarted", started);
    return () => {
      window.removeEventListener("recordingSaveProgress", progress);
      window.removeEventListener("recordingSaved", saved);
      window.removeEventListener("recordingSaveFailed", failed);
      window.removeEventListener("recordingWriteStalled", stalled);
      window.removeEventListener("recordingStarted", started);
    };
  }, []);
  // A take that ended with the app or its page is finished now, and then treated like one that
  // ended by itself.
  useEffect(() => {
    if (!isTauri()) return;
    invoke<string[]>("recover_recordings")
      .then((paths) => {
        for (const path of paths)
          window.dispatchEvent(
            new CustomEvent("recordingSaved", {
              detail: { path, interruption: "The last recording was cut off." },
            }),
          );
      })
      .catch((e) => console.error("[Recording] Recovery failed:", e));
  }, []);
  useEffect(() => {
    if (!handoffPaths.length || isSaving) return;
    setHandoffPaths([]);
    for (const path of handoffPaths)
      void importTake(path)
        .then(() => switchMode("editing"))
        .catch((e) =>
          toast({
            title: "Recording saved; import failed",
            description: `${path}\n${errorMessage(e)}`,
            variant: "destructive",
          }),
        );
  }, [handoffPaths, isSaving, importTake, switchMode]);

  const finishClose = useCallback(
    async (save: boolean, restart: boolean) => {
      try {
        if (save && !(await saveProject())) return;
        await invoke("editor_shutdown");
        if (restart) await relaunch();
        else await getCurrentWindow().destroy();
      } catch (e) {
        toast({
          title: restart ? "Could not restart" : "Could not close",
          description: errorMessage(e),
          variant: "destructive",
        });
      }
    },
    [saveProject],
  );
  // Closing the window and restarting for an update end the same work, so both pass these checks.
  // `project` is asked for right before: in Recording Mode `editor.snapshot` can be out of date.
  const requestClose = useEffectEvent((restart: boolean, project: NativeSnapshot | null) => {
    if (
      status.isRecording ||
      isExternalRecording ||
      isPreparingCapture ||
      isSaving ||
      saveFailure?.retryable ||
      project?.voiceover
    ) {
      toast({
        title: "Finish your recording first",
        description: restart
          ? "Stop recording and save the take, then choose Restart to Update."
          : "Stop recording and save the take before closing.",
      });
      return;
    }
    if (project?.jobs.some((j) => !j.finished)) {
      toast({
        title: "An export is running",
        description: restart
          ? "Finish or cancel the job in Export Queue, then choose Restart to Update."
          : "Finish or cancel the job in Export Queue before closing.",
      });
      return;
    }
    if (project?.dirty) {
      setRestarting(restart);
      setClosing(true);
    } else void finishClose(false, restart);
  });
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let cleanup: (() => void) | undefined;
    const close = () => refresh().then((now) => requestClose(false, now));
    void Promise.all([
      getCurrentWindow().onCloseRequested((e) => {
        e.preventDefault();
        void close();
      }),
      listen("editor-close-requested", async () => {
        await close();
        await invoke("editor_close_answered");
      }),
    ]).then((fns) => {
      const fn = () => fns.forEach((f) => f());
      if (disposed) fn();
      else cleanup = fn;
    });
    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [refresh]);

  const [inspectorOpen, setInspectorOpen] =
    useState<boolean>(readInspectorOpen);
  const [pendingUpdate, setPendingUpdate] = useState<Update | null>(null);
  const [updateProgress, setUpdateProgress] = useState(0);
  const [isApplyingUpdate, setIsApplyingUpdate] = useState(false);
  const [updateInstalled, setUpdateInstalled] = useState(false);
  const [restartRequests, setRestartRequests] = useState(0);

  const toggleInspector = useCallback(() => {
    setInspectorOpen((prev) => {
      const next = !prev;
      writeInspectorOpen(next);
      return next;
    });
  }, []);

  // ⌥⌘I keyboard shortcut
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.altKey && e.metaKey && e.key === "i") {
        e.preventDefault();
        toggleInspector();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [toggleInspector]);

  // Check for updates once on mount
  useEffect(() => {
    checkForUpdate().then((update) => {
      if (!update) return;
      setPendingUpdate(update);
      toast({
        title: `Update available: v${update.version}`,
        description: "An Update button will appear in the toolbar.",
      });
    });
  }, []);

  const handleApplyUpdate = useCallback(async () => {
    if (
      !pendingUpdate ||
      isApplyingUpdate ||
      status.isRecording ||
      isExternalRecording ||
      isPreparingCapture ||
      isSaving
    )
      return;
    setIsApplyingUpdate(true);
    try {
      await applyUpdate(pendingUpdate, setUpdateProgress);
      setUpdateInstalled(true);
      setRestartRequests((n) => n + 1);
    } catch (err) {
      toast({
        title: "Update failed",
        description: errorMessage(err),
        variant: "destructive",
      });
    } finally {
      setIsApplyingUpdate(false);
    }
  }, [
    pendingUpdate,
    isApplyingUpdate,
    status.isRecording,
    isExternalRecording,
    isPreparingCapture,
    isSaving,
  ]);

  // The restart runs from an effect so that its checks see what is in progress now, not what
  // was in progress when Update was pressed. If something is, Restart to Update stays in the
  // toolbar.
  useEffect(() => {
    if (restartRequests > 0)
      void refresh().then((now) => requestClose(true, now));
  }, [restartRequests, refresh]);

  const handleCheckUpdate = useCallback(async () => {
    const update = await checkForUpdate();
    if (update) {
      setPendingUpdate(update);
      toast({ title: `Update available: v${update.version}` });
    } else {
      toast({ title: "Up to date", description: "No updates available." });
    }
  }, []);

  // Why the mode cannot be changed right now, for the tooltip of the disabled control.
  const modeLockReason =
    status.isRecording || isExternalRecording
      ? "Stop recording to switch modes"
      : isSaving
        ? "The recording is being saved"
        : editor.snapshot?.voiceover
          ? "Stop the voice-over to switch modes"
          : null;

  return (
    <div className="h-screen flex flex-col bg-background">
      <div className="h-10 shrink-0 flex items-center justify-between px-3 border-b border-separator bg-surface">
        <span className="text-callout font-semibold">ASMR Recorder</span>
        {/* The microphone is recording whichever editor panel is in front. */}
        {editor.snapshot?.voiceover && (
          <div role="status" className="flex items-center gap-2 text-callout">
            <span
              className="h-2 w-2 rounded-full bg-record animate-pulse"
              aria-hidden="true"
            />
            Recording voice-over
            <Button
              size="sm"
              onClick={() => {
                void editor.execute("audio.voiceover.stop").catch((e) =>
                  toast({
                    title: "Could not stop the voice-over",
                    description: errorMessage(e),
                    variant: "destructive",
                  }),
                );
              }}
            >
              Stop & Save
            </Button>
          </div>
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            {/* span so the tooltip still fires on the disabled control */}
            <span className="inline-flex">
              <SegmentedControl
                aria-label={
                  modeLockReason
                    ? `Application mode — ${modeLockReason}`
                    : "Application mode"
                }
                value={mode}
                onValueChange={(next) => {
                  void switchMode(next);
                }}
                disabled={
                  status.isRecording ||
                  isExternalRecording ||
                  isSaving ||
                  switching ||
                  editor.snapshot?.voiceover
                }
                options={[
                  { value: "recording", label: "Recording Mode" },
                  { value: "editing", label: "Editing Mode" },
                ]}
              />
            </span>
          </TooltipTrigger>
          {modeLockReason && <TooltipContent>{modeLockReason}</TooltipContent>}
        </Tooltip>
      </div>
      {isSaving && (
        <div
          role="status"
          className="px-3 py-1 text-caption bg-surface text-muted-foreground"
        >
          {saveProgress}
        </div>
      )}
      {saveFailure && (
        <div
          role="alert"
          className="flex items-center gap-2 px-3 py-2 text-callout text-destructive bg-surface"
        >
          <span className="flex-1">{saveFailure.message}</span>
          {saveFailure.retryable ? (
            <Button
              disabled={isSaving}
              onClick={() =>
                window.dispatchEvent(new Event("retryRecordingSave"))
              }
            >
              Retry Save
            </Button>
          ) : (
            <Button onClick={() => setSaveFailure(null)}>Dismiss</Button>
          )}
        </div>
      )}
      {notice && (
        <div
          role={notice.dismissible ? "status" : "alert"}
          className="flex items-center gap-2 px-3 py-2 text-callout bg-surface"
        >
          <AlertTriangle
            className="h-4 w-4 shrink-0 text-warning"
            aria-hidden="true"
          />
          <span className="flex-1">{notice.message}</span>
          {notice.dismissible && (
            <Button onClick={() => setNotice(null)}>Dismiss</Button>
          )}
        </div>
      )}
      {mode === "editing" && (
        <Suspense
          fallback={
            <div
              role="status"
              className="flex-1 grid place-items-center text-muted-foreground"
            >
              Opening editor…
            </div>
          }
        >
          <EditingWorkspace />
        </Suspense>
      )}
      <div
        className={
          mode === "recording" ? "flex flex-col flex-1 min-h-0" : "hidden"
        }
        inert={mode !== "recording" || undefined}
      >
        <Toolbar
          isActive={mode === "recording"}
          inspectorOpen={inspectorOpen}
          onToggleInspector={toggleInspector}
          pendingUpdate={pendingUpdate}
          updateProgress={updateProgress}
          isApplyingUpdate={isApplyingUpdate}
          updateInstalled={updateInstalled}
          onApplyUpdate={handleApplyUpdate}
          onRestartForUpdate={() => setRestartRequests((n) => n + 1)}
          onOpenMedia={() => {
            void switchMode("editing")
              .then(editor.importFiles)
              .catch((e) =>
                toast({
                  title: "Import failed",
                  description: errorMessage(e),
                  variant: "destructive",
                }),
              );
          }}
        />

        {/* Middle row */}
        <div className="flex-1 min-h-0 flex">
          {/* Preview column */}
          <div className="flex flex-col flex-1 min-w-0 min-h-0">
            <Preview isRecording={status.isRecording} isActive={mode === "recording"} />
          </div>

          {/* Inspector — animated width, content fixed at 264px so it doesn't reflow */}
          <motion.div
            className="shrink-0 border-l border-separator bg-surface overflow-hidden"
            animate={{ width: inspectorOpen ? 264 : 0 }}
            transition={spring.default}
            inert={!inspectorOpen || undefined}
          >
            <Inspector
              pendingUpdate={pendingUpdate}
              onCheckUpdate={handleCheckUpdate}
            />
          </motion.div>
        </div>

        {/* Monitor strip */}
        <div className="h-[--monitor-h] border-t border-separator bg-surface">
          <Timeline
            onOpenEditor={() => {
              void switchMode("editing");
            }}
          />
        </div>
      </div>
      <TrimEditor />
      <Dialog open={closing} onOpenChange={setClosing}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {restarting
                ? "Save your project before restarting?"
                : "Save your project before closing?"}
            </DialogTitle>
            <DialogDescription>
              Save a .fcproj file to keep your edits and media references
              together. The recovery journal is also preserved.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button onClick={() => setClosing(false)}>Cancel</Button>
            <Button
              onClick={() => {
                void finishClose(false, restarting);
              }}
            >
              {restarting ? "Restart without Saving" : "Close without Saving"}
            </Button>
            <Button
              variant="accent"
              onClick={() => {
                void finishClose(true, restarting);
              }}
            >
              Save Project…
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Toaster />
    </div>
  );
}

export function ASMRRecorder() {
  return (
    <EditorProvider>
      <RecordingProvider>
        <ASMRRecorderContent />
      </RecordingProvider>
    </EditorProvider>
  );
}
