import React, { createContext, useContext, useState, useCallback, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { defaultRecordingConfig, defaultSectionState, defaultExternalRecordingConfig, OUTPUT_RESOLUTIONS } from "@/types/recording";
import { microphoneSettled, openMicrophone } from "@/lib/microphone";
import { hasMediaApi } from "@/lib/utils";
import { useAudioMonitor, type AudioMonitorState } from "@/hooks/use-audio-monitor";
import { useSystemAudioMonitor } from "@/hooks/use-system-audio-monitor";
import { prepareNativeScreens, reconcileNativeScreens } from "@/lib/native-screen";
import { sourcesRestored } from "@/lib/saved-sources";
import { computeSlots } from "@/lib/layouts";
import type {
  RecordingConfig,
  RecordingStatus,
  DeviceList,
  SectionState,
  RecordingSource,
  ExternalRecordingConfig
} from "@/types/recording";

interface RecordingContextValue {
  captureActive: boolean;
  setCaptureActive: (active: boolean) => void;
  isSaving: boolean;
  isPreparingCapture: boolean;
  config: RecordingConfig;
  updateConfig: (updates: Partial<RecordingConfig>) => void;
  status: RecordingStatus;
  devices: DeviceList | null;
  error: string | null;
  fetchDevices: () => Promise<void>;
  // Section-based recording
  sectionState: SectionState;
  setActiveSectionIndex: (index: number | null) => void;
  setSectionSource: (index: number, source: RecordingSource, deviceId?: string, deviceName?: string) => void;
  setSectionStream: (index: number, stream: MediaStream | undefined) => void;
  clearSection: (index: number) => void;
  clearAllSections: () => void;
  browserDevices: MediaDeviceInfo[];
  fetchBrowserDevices: () => Promise<void>;
  // External frame recording (frontend compositing)
  externalConfig: ExternalRecordingConfig;
  updateExternalConfig: (updates: Partial<ExternalRecordingConfig>) => void;
  isExternalRecording: boolean;
  startExternalRecording: () => Promise<void>;
  stopExternalRecording: () => Promise<string>;
  // Live microphone monitor (active whenever externalConfig.captureMic is on)
  audioMonitor: AudioMonitorState;
  // Live system-audio monitor (active when captureSystemAudio is on and NOT recording)
  systemAudioMonitor: AudioMonitorState;
  // Open the microphone / start the system-audio monitor again after it failed
  retryMicrophone: () => void;
  retrySystemAudio: () => void;
  // Per-source AnalyserNodes wired inside the recording graph — non-null only while recording
  recordingAnalysers: { mic: AnalyserNode | null; sys: AnalyserNode | null };
  setRecordingAnalysers: (mic: AnalyserNode | null, sys: AnalyserNode | null) => void;
}

const RecordingContext = createContext<RecordingContextValue | null>(null);

export function RecordingProvider({ children }: { children: React.ReactNode }) {
  const [captureActive, setCaptureActive] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [isPreparingCapture, setIsPreparingCapture] = useState(false);
  const preparingRef = useRef(false);
  const [hasUnsavedTake,setHasUnsavedTake] = useState(false);
  const [config, setConfig] = useState<RecordingConfig>(defaultRecordingConfig);
  const [status, setStatus] = useState<RecordingStatus>({
    isRecording: false,
    durationMs: 0,
    frameCount: 0,
  });
  const [devices, setDevices] = useState<DeviceList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const statusPollRef = useRef<number | null>(null);
  
  // Section-based recording state
  const [sectionState, setSectionState] = useState<SectionState>(defaultSectionState);
  const currentSections = useRef(sectionState.sections);
  useEffect(() => { currentSections.current = sectionState.sections; }, [sectionState.sections]);
  const [browserDevices, setBrowserDevices] = useState<MediaDeviceInfo[]>([]);

  // External frame recording state — initialised from localStorage so layout,
  // gain, mic/audio toggles, and quality survive across sessions.
  const [externalConfig, setExternalConfig] = useState<ExternalRecordingConfig>(() => {
    try {
      const raw = localStorage.getItem("asmr-recorder:externalConfig");
      if (!raw) return defaultExternalRecordingConfig;
      // Merge with defaults so fields added in future versions get their defaults.
      return { ...defaultExternalRecordingConfig, ...JSON.parse(raw) };
    } catch {
      return defaultExternalRecordingConfig;
    }
  });
  const [isExternalRecording, setIsExternalRecording] = useState(false);
  // Same as isExternalRecording, readable at once from event listeners.
  const recordingRef = useRef(false);
  const recordingStartTimeRef = useRef<number>(0);

  useEffect(() => {
    let current = true;
    void reconcileNativeScreens(externalConfig).catch(error => {
      if (current && !(error && typeof error === "object" && error.kind === "cancelled")) {
        setError(error && typeof error === "object" && "message" in error ? String(error.message) : String(error));
      }
    });
    return () => { current = false; };
  }, [externalConfig]);

  // Live mic monitor — decoupled from the recording pipeline, runs whenever mic
  // is enabled so the level meter is visible while adjusting gain.
  const [micAttempt, setMicAttempt] = useState(0);
  const audioMonitor = useAudioMonitor(
    captureActive && externalConfig.captureMic,
    externalConfig.micDeviceId,
    micAttempt,
  );
  const retryMicrophone = useCallback(() => setMicAttempt((n) => n + 1), []);

  // Live system-audio monitor via SCK — gated off while recording so only one
  // SCK stream runs at a time (monitor on index 99, recording on index 0).
  const [systemAudioAttempt, setSystemAudioAttempt] = useState(0);
  const systemAudioMonitor = useSystemAudioMonitor(
    captureActive && externalConfig.captureSystemAudio && !isExternalRecording && !isSaving,
    externalConfig.systemAudioApp,
    systemAudioAttempt,
  );
  const retrySystemAudio = useCallback(() => setSystemAudioAttempt((n) => n + 1), []);

  // Per-source analysers wired inside the recording graph — populated by
  // RecordingCanvas via the onAnalysersChanged callback, cleared on stop.
  const [recordingAnalysers, setRecordingAnalysersState] = useState<{
    mic: AnalyserNode | null;
    sys: AnalyserNode | null;
  }>({ mic: null, sys: null });

  const setRecordingAnalysers = useCallback(
    (mic: AnalyserNode | null, sys: AnalyserNode | null) => {
      setRecordingAnalysersState({ mic, sys });
    },
    [],
  );

  // Persist externalConfig on every change. outputPath is session-specific and
  // omitted. micMuted/systemAudioMuted are omitted because persisting a muted
  // state would silently drop audio on the next launch.
  useEffect(() => {
    try {
      const { outputPath: _op, micMuted: _mm, systemAudioMuted: _sm, ...toSave } = externalConfig;
      localStorage.setItem("asmr-recorder:externalConfig", JSON.stringify(toSave));
    } catch {
      // localStorage unavailable (private browsing, storage quota exceeded, etc.)
    }
  }, [externalConfig]);

  // Fetch available devices from Tauri backend
  const fetchDevices = useCallback(async () => {
    try {
      const deviceList = await invoke<DeviceList>("get_available_devices");
      setDevices(deviceList);
    } catch (err) {
      console.error("Failed to fetch devices:", err);
      setError(String(err));
    }
  }, []);

  // List browser media devices (cameras, microphones). WebKit names them only once one is opened.
  const listBrowserDevices = useCallback(async () => {
    if (!hasMediaApi("enumerateDevices")) {
      console.warn(
        "Browser media devices unavailable: navigator.mediaDevices is missing in this webview (expected in Tauri dev over http://localhost).",
      );
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setBrowserDevices(devices);
    } catch (err) {
      console.error("Failed to fetch browser devices:", err);
    }
  }, []);

  // For the camera dialog. Opens no microphone, because that pauses the audio clock.
  const fetchBrowserDevices = useCallback(async () => {
    if (hasMediaApi("getUserMedia")) {
      await navigator.mediaDevices.getUserMedia({ video: true })
        .then(s => s.getTracks().forEach(t => t.stop()))
        .catch(() => {});
    }
    await listBrowserDevices();
  }, [listBrowserDevices]);

  // Fetch devices on mount
  useEffect(() => {
    fetchDevices();
  }, [fetchDevices]);

  // The microphone list is only shown while the mic is on, when the monitor has it open. If the
  // chosen one is gone, open the default one instead so that another can be chosen.
  useEffect(() => {
    if (audioMonitor.active) void listBrowserDevices();
    else if (audioMonitor.error && hasMediaApi("getUserMedia")) {
      void openMicrophone(true)
        .then(s => s.getTracks().forEach(t => t.stop()))
        .catch(() => {})
        .then(listBrowserDevices);
    }
  }, [audioMonitor.active, audioMonitor.error, listBrowserDevices]);

  // Poll recording duration while external recording is active
  useEffect(() => {
    const isRecordingActive = isExternalRecording;
    
    if (isRecordingActive) {
      statusPollRef.current = window.setInterval(() => {
        const elapsedMs = Date.now() - recordingStartTimeRef.current;
        setStatus((prev) => ({ ...prev, durationMs: elapsedMs }));
      }, 500);
    } else {
      if (statusPollRef.current) {
        clearInterval(statusPollRef.current);
        statusPollRef.current = null;
      }
    }

    return () => {
      if (statusPollRef.current) {
        clearInterval(statusPollRef.current);
      }
    };
  }, [isExternalRecording]);

  // Update config
  const updateConfig = useCallback((updates: Partial<RecordingConfig>) => {
    setConfig((prev) => ({ ...prev, ...updates }));
  }, []);

  // Update external recording config
  const updateExternalConfig = useCallback((updates: Partial<ExternalRecordingConfig>) => {
    setExternalConfig((prev) => {
      const newConfig = { ...prev, ...updates };
      // Auto-update dimensions when resolution changes
      if (updates.outputResolution) {
        const { width, height } = OUTPUT_RESOLUTIONS[updates.outputResolution];
        newConfig.outputWidth = width;
        newConfig.outputHeight = height;
      }
      return newConfig;
    });
  }, []);

  // Start recording via MediaRecorder (browser-native canvas recording)
  const startExternalRecording = useCallback(async () => {
    if (preparingRef.current || isExternalRecording) return;
    if (hasUnsavedTake) throw new Error("Retry saving the previous recording before starting another.");
    if (isSaving) throw new Error("Wait for the previous recording to finish saving.");
    // A source that is switched on but cannot be captured would be missing from the take without
    // any sign of it, so the take does not start.
    if (externalConfig.captureMic && audioMonitor.error) {
      throw new Error("The microphone is not available, so the take would have no sound from it. See Microphone in the Inspector, or turn it off to record without it.");
    }
    if (externalConfig.captureSystemAudio && systemAudioMonitor.error) {
      throw new Error("System audio is not available, so it would be missing from the take. See System Audio in the Inspector, or turn it off to record without it.");
    }
    setError(null);
    preparingRef.current = true;
    setIsPreparingCapture(true);
    try {
      // The audio clock times both tracks, so do not start while it can still pause.
      if (externalConfig.captureMic || externalConfig.captureSystemAudio) await microphoneSettled();
      await sourcesRestored();
      await prepareNativeScreens(externalConfig);
      if (!computeSlots(externalConfig.layout, externalConfig).some(slot => currentSections.current[slot.section].source !== null)) {
        throw new Error("Add a source to the current layout before recording.");
      }
      recordingStartTimeRef.current = Date.now();
      recordingRef.current = true;
      window.dispatchEvent(new Event("recordingStarted"));
      setIsExternalRecording(true);
      setStatus((prev) => ({ ...prev, isRecording: true, durationMs: 0, frameCount: 0 }));
    } catch (err) {
      if (err && typeof err === "object" && "kind" in err && err.kind === "cancelled") throw err;
      const errorMessage = err && typeof err === "object" && "message" in err ? String(err.message) : String(err);
      setError(errorMessage);
      throw new Error(errorMessage);
    } finally {
      preparingRef.current = false;
      setIsPreparingCapture(false);
    }
  }, [isSaving,hasUnsavedTake,isExternalRecording,externalConfig,audioMonitor.error,systemAudioMonitor.error]);

  // Stop recording (MediaRecorder will save the file asynchronously via recording-canvas)
  const stopExternalRecording = useCallback(async () => {
    setError(null);
    try {
      recordingRef.current = false;
      setIsSaving(true);
      setIsExternalRecording(false);
      setStatus((prev) => ({
        ...prev,
        isRecording: false,
      }));
      // The output path will be set asynchronously when recording-canvas finishes saving
      return status.outputPath || "";
    } catch (err) {
      const errorMessage = String(err);
      setError(errorMessage);
      throw err;
    }
  }, [status.outputPath]);

  // Section management methods
  const setActiveSectionIndex = useCallback((index: number | null) => {
    setSectionState((prev) => ({
      ...prev,
      activeSectionIndex: index,
    }));
  }, []);

  const setSectionSource = useCallback((
    index: number, 
    source: RecordingSource, 
    deviceId?: string, 
    deviceName?: string
  ) => {
    setSectionState((prev) => {
      const newSections = [...prev.sections] as SectionState["sections"];
      newSections[index] = {
        ...newSections[index],
        source,
        deviceId,
        deviceName,
      };
      return {
        ...prev,
        sections: newSections,
      };
    });
  }, []);

  const setSectionStream = useCallback((index: number, stream: MediaStream | undefined) => {
    setSectionState((prev) => {
      const newSections = [...prev.sections] as SectionState["sections"];
      // Stop previous stream if exists
      if (newSections[index].stream) {
        newSections[index].stream?.getTracks().forEach(track => track.stop());
      }
      newSections[index] = {
        ...newSections[index],
        stream,
      };
      return {
        ...prev,
        sections: newSections,
      };
    });
  }, []);

  const clearSection = useCallback((index: number) => {
    setSectionState((prev) => {
      const newSections = [...prev.sections] as SectionState["sections"];
      // Stop stream if exists
      if (newSections[index].stream) {
        newSections[index].stream?.getTracks().forEach(track => track.stop());
      }
      newSections[index] = { source: null };
      return {
        ...prev,
        sections: newSections,
      };
    });
  }, []);

  const clearAllSections = useCallback(() => {
    setSectionState((prev) => {
      // Stop all streams
      prev.sections.forEach(section => {
        if (section.stream) {
          section.stream.getTracks().forEach(track => track.stop());
        }
      });
      return defaultSectionState;
    });
  }, []);

  // Listen for recording saved events from RecordingCanvas
  useEffect(() => {
    const handleRecordingSaved = (event: Event) => {
      const customEvent = event as CustomEvent<{ path: string }>;
      const savedPath = customEvent.detail?.path;
      if (savedPath) {
        setIsSaving(false);setHasUnsavedTake(false);
        setStatus((prev) => ({ ...prev, outputPath: savedPath }));
      }
    };
    window.addEventListener("recordingSaved", handleRecordingSaved);
    const failed = (e:Event) => {setIsSaving(false);setHasUnsavedTake(!!(e as CustomEvent<{retryable:boolean}>).detail?.retryable);};
    const saving = () => setIsSaving(true);
    // The recorder ended the take by itself (encoder, sound or disk failure). End it here the way
    // Stop does, so that what was recorded is finished and saved and the window stops showing a
    // recording that is no longer being made.
    const interrupted = () => {
      if (!recordingRef.current) return;
      recordingRef.current = false;
      setIsSaving(true);
      setIsExternalRecording(false);
      setStatus((prev) => ({ ...prev, isRecording: false }));
    };
    window.addEventListener("recordingSaving",saving);
    window.addEventListener("recordingSaveFailed", failed);
    window.addEventListener("recordingInterrupted", interrupted);
    return () => {
      window.removeEventListener("recordingSaved", handleRecordingSaved);
      window.removeEventListener("recordingSaveFailed", failed);
      window.removeEventListener("recordingSaving",saving);
      window.removeEventListener("recordingInterrupted", interrupted);
    };
  }, []);

  // Cleanup streams on unmount
  useEffect(() => {
    return () => {
      sectionState.sections.forEach(section => {
        if (section.stream) {
          section.stream.getTracks().forEach(track => track.stop());
        }
      });
    };
  }, []);

  const value: RecordingContextValue = {
    captureActive,
    setCaptureActive,
    isSaving,
    isPreparingCapture,
    config,
    updateConfig,
    status,
    devices,
    error,
    fetchDevices,
    // Section-based recording
    sectionState,
    setActiveSectionIndex,
    setSectionSource,
    setSectionStream,
    clearSection,
    clearAllSections,
    browserDevices,
    fetchBrowserDevices,
    // External frame recording
    externalConfig,
    updateExternalConfig,
    isExternalRecording,
    startExternalRecording,
    stopExternalRecording,
    audioMonitor,
    systemAudioMonitor,
    retryMicrophone,
    retrySystemAudio,
    recordingAnalysers,
    setRecordingAnalysers,
  };

  return (
    <RecordingContext.Provider value={value}>
      {children}
    </RecordingContext.Provider>
  );
}

export function useRecordingContext() {
  const context = useContext(RecordingContext);
  if (!context) {
    throw new Error("useRecordingContext must be used within a RecordingProvider");
  }
  return context;
}
