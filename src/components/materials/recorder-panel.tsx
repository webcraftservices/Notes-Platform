"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Mic, Pause, Play, Square, X, Loader2, RotateCcw, Download, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AudioLevelMeter } from "@/components/materials/audio-level-meter";
import { useMaterialUpload, type UploadScope } from "@/lib/hooks/use-material-upload";
import { formatDuration } from "@/lib/material-style";

type RecordingState = "idle" | "requesting" | "recording" | "paused" | "uploading" | "error";

interface PendingRecordingUpload {
  blob: Blob;
  filename: string;
  mimeType: string;
  durationSeconds: number;
  errorMessage: string;
}

/** Picks a MIME type MediaRecorder in this browser actually supports, or undefined to let the browser choose. */
function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return undefined;
  }
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
    "audio/ogg",
  ];
  for (const candidate of candidates) {
    if (MediaRecorder.isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function resolveExtensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("mp4") || lower.includes("aac")) return "m4a";
  if (lower.includes("ogg")) return "ogg";
  return "webm";
}

export function RecorderPanel({
  scope,
  onRecorded,
}: {
  scope: UploadScope;
  onRecorded: (materialId: string) => void;
}) {
  const { upload } = useMaterialUpload();
  const [state, setState] = useState<RecordingState>("idle");
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState<string>("");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [usage, setUsage] = useState<{ remainingSeconds: number; limitSeconds: number } | null>(null);
  const [pendingUpload, setPendingUpload] = useState<PendingRecordingUpload | null>(null);
  const [startError, setStartError] = useState<string | null>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const startTimeRef = useRef<number>(0);
  const accumulatedMsRef = useRef<number>(0);
  const isPausedRef = useRef<boolean>(false);
  const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  useEffect(() => {
    fetch("/api/recording-usage")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d && typeof d.remainingSeconds === "number" && typeof d.limitSeconds === "number") {
          setUsage({ remainingSeconds: d.remainingSeconds, limitSeconds: d.limitSeconds });
        }
      })
      .catch(() => {});

    // Device labels are only populated after permission is granted, so
    // this list will be generic until the user starts their first
    // recording — that's a browser privacy constraint, not a bug.
    navigator.mediaDevices
      ?.enumerateDevices()
      .then((list) => setDevices(list.filter((d) => d.kind === "audioinput")))
      .catch(() => {});

    return () => {
      cleanup();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function cleanup() {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = undefined;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    audioContextRef.current?.close().catch(() => {});
    streamRef.current = null;
    recorderRef.current = null;
    audioContextRef.current = null;
    analyserRef.current = null;
    isPausedRef.current = false;
  }

  async function handleStart() {
    if (usage && usage.remainingSeconds <= 0) {
      toast.error("You've used all your recording minutes for this month.");
      return;
    }
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      const msg = "Audio recording is not supported in this browser context (requires HTTPS or localhost microphone access).";
      setStartError(msg);
      setState("error");
      toast.error(msg);
      return;
    }

    setStartError(null);
    setPendingUpload(null);
    setState("requesting");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: deviceId ? { deviceId: { exact: deviceId } } : true,
      });
      streamRef.current = stream;

      // Refresh device list now that labels are available post-permission.
      const list = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      if (list.length > 0) {
        setDevices(list.filter((d) => d.kind === "audioinput"));
      }

      const audioContext = new AudioContext();
      const source = audioContext.createMediaStreamSource(stream);
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      audioContextRef.current = audioContext;
      analyserRef.current = analyser;

      const selectedMime = pickMimeType();
      const recorder = selectedMime
        ? new MediaRecorder(stream, { mimeType: selectedMime })
        : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.start(1000);
      recorderRef.current = recorder;

      accumulatedMsRef.current = 0;
      startTimeRef.current = Date.now();
      isPausedRef.current = false;
      setElapsedMs(0);
      timerRef.current = setInterval(() => {
        setElapsedMs(accumulatedMsRef.current + (Date.now() - startTimeRef.current));
      }, 200);

      setState("recording");
    } catch (err) {
      cleanup();
      const message =
        err instanceof Error && err.name === "NotAllowedError"
          ? "Microphone access was denied. Allow it in your browser settings to record."
          : err instanceof Error && err.name === "NotFoundError"
            ? "No microphone was found on this device."
            : "Couldn't access the microphone.";
      setStartError(message);
      setState("error");
      toast.error(message);
    }
  }

  function handlePause() {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state !== "recording") return;
    recorder.pause();
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = undefined;
    accumulatedMsRef.current += Math.max(0, Date.now() - startTimeRef.current);
    isPausedRef.current = true;
    setElapsedMs(accumulatedMsRef.current);
    setState("paused");
  }

  function handleResume() {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state !== "paused") return;
    recorder.resume();
    startTimeRef.current = Date.now();
    isPausedRef.current = false;
    timerRef.current = setInterval(() => {
      setElapsedMs(accumulatedMsRef.current + (Date.now() - startTimeRef.current));
    }, 200);
    setState("recording");
  }

  function handleCancel() {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.onstop = null;
        recorder.stop();
      } catch {
        // Ignore stop errors during explicit cancel
      }
    }
    cleanup();
    chunksRef.current = [];
    setElapsedMs(0);
    setPendingUpload(null);
    setStartError(null);
    setState("idle");
  }

  async function uploadRecording(payload: {
    blob: Blob;
    filename: string;
    mimeType: string;
    durationSeconds: number;
  }) {
    setUploadProgress(0);
    setState("uploading");
    try {
      const { materialId } = await upload(
        payload.blob,
        payload.filename,
        payload.mimeType,
        scope,
        (event) => setUploadProgress(event.progress),
        { durationSeconds: payload.durationSeconds }
      );
      setPendingUpload(null);
      onRecorded(materialId);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Couldn't save the recording.";
      setPendingUpload({
        ...payload,
        errorMessage: message,
      });
      setState("error");
      toast.error(message);
    }
  }

  async function handleStop() {
    const recorder = recorderRef.current;
    if (!recorder || recorder.state === "inactive") return;

    const mimeType = recorder.mimeType || pickMimeType() || "audio/webm";
    const stopped = new Promise<Blob>((resolve) => {
      recorder.onstop = () => resolve(new Blob(chunksRef.current, { type: mimeType }));
    });
    const recordedMs = isPausedRef.current
      ? accumulatedMsRef.current
      : accumulatedMsRef.current + Math.max(0, Date.now() - startTimeRef.current);

    recorder.stop();
    const blob = await stopped;

    cleanup();

    if (blob.size === 0) {
      toast.error("Recording was empty — nothing to save.");
      setState("idle");
      setElapsedMs(0);
      return;
    }

    // Attempt to finalize WebM duration metadata for browser/Audio playback.
    let uploadBlob: Blob = blob;
    try {
      const baseType = String(mimeType).split(";")[0]?.trim().toLowerCase();
      if (baseType === "audio/webm" && typeof window !== "undefined") {
        const fixerModule = await import("webm-duration-fix");
        const fixer = (fixerModule as { default?: unknown }).default ?? fixerModule;
        if (typeof fixer === "function") {
          try {
            const possiblyFixed = await (fixer as (input: Blob) => Promise<Blob>)(blob);
            if (possiblyFixed instanceof Blob) uploadBlob = possiblyFixed;
          } catch {
            // Don't block upload on failure to rewrite WebM header duration
          }
        }
      }
    } catch {
      // Proceed with original blob if patcher fails
    }

    const extension = resolveExtensionForMime(mimeType);
    const filename = `Recording ${new Date().toLocaleString()}.${extension}`;
    const durationSeconds = Math.max(1, Math.round(recordedMs / 1000));

    await uploadRecording({
      blob: uploadBlob,
      filename,
      mimeType,
      durationSeconds,
    });
  }

  function handleDownloadBackup() {
    if (!pendingUpload) return;
    const url = URL.createObjectURL(pendingUpload.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = pendingUpload.filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5_000);
  }

  if (state === "uploading") {
    return (
      <div className="flex flex-col items-center justify-center py-10">
        <Loader2 className="h-6 w-6 animate-spin text-ink-faint" />
        <p className="mt-3 text-sm text-ink-muted dark:text-white/50">Saving recording… {uploadProgress}%</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center py-6">
      {pendingUpload && state === "error" && (
        <div className="w-full max-w-md rounded-md border border-signal-danger/30 bg-signal-danger/5 p-4 text-center">
          <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-signal-danger/10 text-signal-danger">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <p className="mt-2 text-sm font-medium text-ink dark:text-white">
            Your recording was captured ({formatDuration(pendingUpload.durationSeconds)}), but uploading failed
          </p>
          <p className="mt-1 text-xs text-signal-danger">{pendingUpload.errorMessage}</p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <Button onClick={() => void uploadRecording(pendingUpload)}>
              <RotateCcw className="h-4 w-4" />
              Retry Upload
            </Button>
            <Button variant="secondary" onClick={handleDownloadBackup}>
              <Download className="h-4 w-4" />
              Download Audio
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setPendingUpload(null);
                setState("idle");
              }}
            >
              Discard
            </Button>
          </div>
        </div>
      )}

      {(state === "idle" || (state === "error" && !pendingUpload)) && (
        <>
          <div className="flex h-16 w-16 items-center justify-center rounded-full bg-accent-soft">
            <Mic className="h-6 w-6 text-accent-strong" strokeWidth={1.75} />
          </div>
          {startError && (
            <p className="mt-3 max-w-md text-center text-xs text-signal-danger">{startError}</p>
          )}
          {devices.length > 0 && (
            <select
              value={deviceId}
              onChange={(e) => setDeviceId(e.target.value)}
              className="mt-4 max-w-full rounded-sm border border-line bg-paper-raised px-2.5 py-1.5 text-xs text-ink dark:border-line-dark dark:bg-graphite-800 dark:text-white"
            >
              <option value="">System default microphone</option>
              {devices.map((d) => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label || "Microphone"}
                </option>
              ))}
            </select>
          )}
          <Button className="mt-4" onClick={handleStart}>
            <Mic className="h-4 w-4" />
            Start Recording
          </Button>
          {usage && (
            <p className="mt-2 text-xs text-ink-faint dark:text-white/30">
              {Math.round(usage.remainingSeconds / 60)} of {Math.round(usage.limitSeconds / 60)} minutes
              remaining this month
            </p>
          )}
        </>
      )}

      {state === "requesting" && (
        <div className="flex flex-col items-center py-4">
          <Loader2 className="h-6 w-6 animate-spin text-ink-faint" />
          <p className="mt-3 text-sm text-ink-muted dark:text-white/50">Requesting microphone access…</p>
        </div>
      )}

      {(state === "recording" || state === "paused") && (
        <>
          <div className="flex items-center gap-2">
            <span className={`h-2 w-2 rounded-full ${state === "recording" ? "animate-pulse bg-signal-danger" : "bg-ink-faint"}`} />
            <span className="font-mono text-2xl font-medium tabular-nums text-ink dark:text-white">
              {formatDuration(Math.floor(elapsedMs / 1000))}
            </span>
          </div>

          <div className="mt-4">
            <AudioLevelMeter analyser={analyserRef.current} active={state === "recording"} />
          </div>

          <div className="mt-6 flex items-center gap-3">
            <Button variant="secondary" onClick={handleCancel} aria-label="Cancel recording">
              <X className="h-4 w-4" />
              Cancel
            </Button>
            {state === "recording" ? (
              <Button variant="secondary" onClick={handlePause} aria-label="Pause recording">
                <Pause className="h-4 w-4" />
                Pause
              </Button>
            ) : (
              <Button variant="secondary" onClick={handleResume} aria-label="Resume recording">
                <Play className="h-4 w-4" />
                Resume
              </Button>
            )}
            <Button onClick={handleStop} aria-label="Stop and save recording">
              <Square className="h-3.5 w-3.5" fill="currentColor" />
              Stop
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
