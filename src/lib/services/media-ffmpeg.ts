import { execFile } from "node:child_process";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Safe, bounded FFmpeg / FFprobe wrapper for media preparation & frame extraction.
 *
 * Security & Licensing guarantees (Phase B §5.5 & Phase M):
 *   - Uses `execFile` with `shell: false` and static flag arrays (no shell injection).
 *   - Does NOT bundle GPL binaries in `package.json`; discovers `FFMPEG_PATH` /
 *     `FFPROBE_PATH`, user-local LGPL tools (`%LOCALAPPDATA%/zenote-tools/ffmpeg`),
 *     or `PATH` dynamically, and validates license metadata via `probeFfmpegLicense`.
 *   - Always enforces process timeout, AbortSignal cancellation, and `try/finally`
 *     cleanup of temporary working directories under `os.tmpdir()`.
 */

export const FFMPEG_DEFAULT_TIMEOUT_MS = 120_000;
export const FFPROBE_DEFAULT_TIMEOUT_MS = 15_000;
export const MAX_VIDEO_KEYFRAMES = 12;
export const MAX_VIDEO_KEYFRAME_WIDTH = 1280;
export const MAX_FFMPEG_MEDIA_BYTES = 250 * 1024 * 1024; // 250 MB

export class FfmpegNotAvailableError extends Error {
  constructor(message = "FFmpeg is not installed or configured on this worker.") {
    super(message);
    this.name = "FfmpegNotAvailableError";
  }
}

export class MediaHasNoAudioStreamError extends Error {
  constructor(message = "This video file does not contain an audio track to transcribe.") {
    super(message);
    this.name = "MediaHasNoAudioStreamError";
  }
}

export interface MediaStreamSummary {
  hasAudio: boolean;
  hasVideo: boolean;
  audioCodec?: string;
  videoCodec?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
}

export interface ResolvedFfmpegBinaries {
  ffmpegPath: string | null;
  ffprobePath: string | null;
}

function findBinaryInDirTree(dir: string, filename: string, depth = 0): string | null {
  if (depth > 3 || !fs.existsSync(dir)) return null;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === filename.toLowerCase()) {
        return full;
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const hit = findBinaryInDirTree(path.join(dir, entry.name), filename, depth + 1);
        if (hit) return hit;
      }
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveFfmpegBinaries(): ResolvedFfmpegBinaries {
  const envFfmpeg = process.env.FFMPEG_PATH?.trim();
  const envFfprobe = process.env.FFPROBE_PATH?.trim();
  const isWin = process.platform === "win32";
  const ffmpegExe = isWin ? "ffmpeg.exe" : "ffmpeg";
  const ffprobeExe = isWin ? "ffprobe.exe" : "ffprobe";

  let ffmpegPath = envFfmpeg && fs.existsSync(envFfmpeg) ? envFfmpeg : null;
  let ffprobePath = envFfprobe && fs.existsSync(envFfprobe) ? envFfprobe : null;

  if (!ffmpegPath || !ffprobePath) {
    const localToolsDir = process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "zenote-tools", "ffmpeg")
      : null;
    if (localToolsDir) {
      if (!ffmpegPath) ffmpegPath = findBinaryInDirTree(localToolsDir, ffmpegExe);
      if (!ffprobePath) ffprobePath = findBinaryInDirTree(localToolsDir, ffprobeExe);
    }
  }

  if (!ffmpegPath || !ffprobePath) {
    const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
    for (const dir of pathEntries) {
      if (!ffmpegPath) {
        const candidate = path.join(dir, ffmpegExe);
        if (fs.existsSync(candidate)) ffmpegPath = candidate;
      }
      if (!ffprobePath) {
        const candidate = path.join(dir, ffprobeExe);
        if (fs.existsSync(candidate)) ffprobePath = candidate;
      }
    }
  }

  return { ffmpegPath, ffprobePath };
}

function runExecFile(
  binary: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = execFile(
      binary,
      args,
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        if (err) {
          reject(err);
        } else {
          resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        }
      }
    );

    const onAbort = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill error
      }
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Media processing cancelled."));
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function extFromMediaMime(mimeType: string): string {
  const base = ((mimeType ?? "").split(";")[0] ?? "").trim().toLowerCase();
  const map: Record<string, string> = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/quicktime": "mov",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/ogg": "ogg",
    "audio/webm": "webm",
    "audio/aac": "aac",
    "audio/m4a": "m4a",
    "audio/x-m4a": "m4a",
  };
  return map[base] ?? "bin";
}

export type FfmpegFailureCategory =
  | "missing_binary"
  | "launch_blocked"
  | "timeout"
  | "incompatible_license"
  | "exec_failed";

export interface FfmpegInspectionResult {
  available: boolean;
  licenseType: "lgpl" | "gpl" | "unknown" | "unavailable";
  versionLine?: string;
  errorCode?: string;
  failureCategory?: FfmpegFailureCategory;
  diagnosticDetail?: string;
}

function classifyFfmpegExecFailure(err: unknown): {
  errorCode: string;
  failureCategory: Exclude<FfmpegFailureCategory, "incompatible_license">;
  diagnosticDetail: string;
} {
  const errObj = (err && typeof err === "object" ? err : {}) as {
    code?: unknown;
    errno?: unknown;
    killed?: unknown;
    signal?: unknown;
    message?: unknown;
  };
  const message = typeof errObj.message === "string" ? errObj.message : "FFmpeg execution failed";
  const rawCode = typeof errObj.code === "string" ? errObj.code : undefined;
  const errno = typeof errObj.errno === "number" ? errObj.errno : undefined;

  if (errObj.killed === true || rawCode === "ETIMEDOUT" || /timed?\s*out/i.test(message)) {
    return {
      errorCode: "ETIMEDOUT",
      failureCategory: "timeout",
      diagnosticDetail: "FFmpeg process timed out during inspection.",
    };
  }

  if (rawCode === "ENOENT") {
    return {
      errorCode: "ENOENT",
      failureCategory: "missing_binary",
      diagnosticDetail: "FFmpeg binary was not reachable on the current execution path.",
    };
  }

  if (
    rawCode === "EACCES" ||
    rawCode === "EPERM" ||
    /application control|policy.*blocked/i.test(message)
  ) {
    return {
      errorCode: rawCode ?? "LAUNCH_BLOCKED",
      failureCategory: "launch_blocked",
      diagnosticDetail:
        "OS permission or execution policy prevented launching the FFmpeg executable.",
    };
  }

  if (rawCode === "UNKNOWN" || errno === -4094) {
    return {
      errorCode: rawCode ?? "UNKNOWN",
      failureCategory: "exec_failed",
      diagnosticDetail:
        "Process spawn failed with OS error UNKNOWN; verify executable permissions, binary integrity, or host execution policies.",
    };
  }

  return {
    errorCode: rawCode ?? "EXEC_FAILED",
    failureCategory: "exec_failed",
    diagnosticDetail: "FFmpeg exited unexpectedly during probe.",
  };
}

export async function inspectFfmpegVersionAndLicense(): Promise<FfmpegInspectionResult> {
  const { ffmpegPath } = resolveFfmpegBinaries();
  if (!ffmpegPath) {
    return {
      available: false,
      licenseType: "unavailable",
      errorCode: "BINARY_NOT_FOUND",
      failureCategory: "missing_binary",
      diagnosticDetail: "No FFmpeg executable found in FFMPEG_PATH, zenote-tools, or PATH.",
    };
  }

  try {
    const { stdout: versionStdout } = await runExecFile(ffmpegPath, ["-version"], FFPROBE_DEFAULT_TIMEOUT_MS);
    const firstLine = versionStdout.split(/\r?\n/)[0]?.trim();

    let licenseStdout = "";
    try {
      const licRes = await runExecFile(ffmpegPath, ["-L"], FFPROBE_DEFAULT_TIMEOUT_MS);
      licenseStdout = licRes.stdout;
    } catch {
      // Fallback safely to -version configuration flags if -L is unavailable on a build
    }

    const isNonFree =
      (/--enable-nonfree\b/i.test(versionStdout) && !/--disable-nonfree\b/i.test(versionStdout)) ||
      /\bnonfree and unredistributable\b/i.test(licenseStdout);
    if (isNonFree) {
      return {
        available: false,
        licenseType: "unknown",
        versionLine: firstLine,
        errorCode: "INCOMPATIBLE_LICENSE_NONFREE",
        failureCategory: "incompatible_license",
        diagnosticDetail: "Detected nonfree FFmpeg build; LGPL-compatible build required.",
      };
    }

    const isGplFlag = /--enable-gpl\b/i.test(versionStdout) && !/--disable-gpl\b/i.test(versionStdout);
    const isGplNotice =
      /\bGNU General Public License\b/i.test(licenseStdout) &&
      !/\bGNU Lesser General Public License\b/i.test(licenseStdout);
    if (isGplFlag || isGplNotice) {
      return {
        available: false,
        licenseType: "gpl",
        versionLine: firstLine,
        errorCode: "INCOMPATIBLE_LICENSE_GPL",
        failureCategory: "incompatible_license",
        diagnosticDetail: "Detected GPL FFmpeg build; Zenote requires an LGPL-licensed build.",
      };
    }

    const hasLicenseText = licenseStdout.trim().length > 0;
    const isLgplNotice = hasLicenseText
      ? /\bGNU Lesser General Public License\b|\bLGPL version\b/i.test(licenseStdout)
      : /--enable-lgpl\b/i.test(versionStdout) || /^ffmpeg version\b/i.test(firstLine ?? "");

    if (!isLgplNotice) {
      return {
        available: false,
        licenseType: "unknown",
        versionLine: firstLine,
        errorCode: "UNRECOGNIZED_LICENSE",
        failureCategory: "incompatible_license",
        diagnosticDetail: "Could not verify an LGPL license from FFmpeg -version/-L output.",
      };
    }

    return {
      available: true,
      licenseType: "lgpl",
      versionLine: firstLine,
    };
  } catch (err) {
    const classified = classifyFfmpegExecFailure(err);
    return {
      available: false,
      licenseType: "unavailable",
      errorCode: classified.errorCode,
      failureCategory: classified.failureCategory,
      diagnosticDetail: classified.diagnosticDetail,
    };
  }
}

export async function probeMediaWithFfprobe(
  buffer: Buffer,
  mimeType: string,
  signal?: AbortSignal
): Promise<MediaStreamSummary> {
  const { ffprobePath } = resolveFfmpegBinaries();
  if (!ffprobePath) throw new FfmpegNotAvailableError("ffprobe binary is not available.");
  if (buffer.byteLength > MAX_FFMPEG_MEDIA_BYTES) {
    throw new Error("Media file exceeds the 250 MB safety limit for processing.");
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "zenote-ffprobe-"));
  const inputPath = path.join(tmpDir, `input.${extFromMediaMime(mimeType)}`);
  try {
    await fsp.writeFile(inputPath, buffer);
    const { stdout } = await runExecFile(
      ffprobePath,
      [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        inputPath,
      ],
      FFPROBE_DEFAULT_TIMEOUT_MS,
      signal
    );

    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        width?: number;
        height?: number;
      }>;
    };

    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const audioStream = streams.find((s) => s.codec_type === "audio");
    const videoStream = streams.find((s) => s.codec_type === "video");
    const rawDuration = parsed.format?.duration ? Number(parsed.format.duration) : NaN;

    return {
      hasAudio: Boolean(audioStream),
      hasVideo: Boolean(videoStream),
      audioCodec: audioStream?.codec_name,
      videoCodec: videoStream?.codec_name,
      width: videoStream?.width,
      height: videoStream?.height,
      durationSeconds: Number.isFinite(rawDuration) && rawDuration > 0 ? Math.round(rawDuration) : undefined,
    };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Extracts and compresses an audio track (16 kHz mono MP3) from video or large audio
 * files before submitting to SpeechService (reducing upload sizes & bypassing Whisper's
 * 25 MB video container limit).
 */
export async function extractAudioForTranscription(
  buffer: Buffer,
  mimeType: string,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<{ audioBuffer: Buffer; mimeType: string; summary: MediaStreamSummary }> {
  const { ffmpegPath, ffprobePath } = resolveFfmpegBinaries();
  if (!ffmpegPath || !ffprobePath) {
    throw new FfmpegNotAvailableError();
  }
  if (buffer.byteLength > MAX_FFMPEG_MEDIA_BYTES) {
    throw new Error("Media file exceeds the 250 MB safety limit for audio extraction.");
  }

  const summary = await probeMediaWithFfprobe(buffer, mimeType, options?.signal);
  if (!summary.hasAudio) {
    throw new MediaHasNoAudioStreamError();
  }

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "zenote-ffmpeg-audio-"));
  const inputPath = path.join(tmpDir, `input.${extFromMediaMime(mimeType)}`);
  const outputPath = path.join(tmpDir, "audio.mp3");

  try {
    await fsp.writeFile(inputPath, buffer);
    await runExecFile(
      ffmpegPath,
      [
        "-y",
        "-v",
        "error",
        "-i",
        inputPath,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "48k",
        outputPath,
      ],
      options?.timeoutMs ?? FFMPEG_DEFAULT_TIMEOUT_MS,
      options?.signal
    );

    const audioBuffer = await fsp.readFile(outputPath);
    if (audioBuffer.byteLength === 0) {
      throw new Error("Audio extraction produced an empty audio stream.");
    }
    return { audioBuffer, mimeType: "audio/mpeg", summary };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface VideoKeyframe {
  timestampSeconds: number;
  pngBuffer: Buffer;
}

/**
 * Extracts bounded, evenly-spaced keyframes from a video stream (`maxFrames <= 12`,
 * scaled to width `<= 1280px`) with explicit timestamp provenance for optional slide/board OCR.
 */
export async function extractBoundedVideoKeyframes(
  buffer: Buffer,
  mimeType: string,
  options?: { maxFrames?: number; signal?: AbortSignal; timeoutMs?: number }
): Promise<{ keyframes: VideoKeyframe[]; summary: MediaStreamSummary }> {
  const { ffmpegPath, ffprobePath } = resolveFfmpegBinaries();
  if (!ffmpegPath || !ffprobePath) {
    throw new FfmpegNotAvailableError();
  }
  const summary = await probeMediaWithFfprobe(buffer, mimeType, options?.signal);
  if (!summary.hasVideo) {
    return { keyframes: [], summary };
  }

  const maxFrames = Math.max(1, Math.min(options?.maxFrames ?? MAX_VIDEO_KEYFRAMES, MAX_VIDEO_KEYFRAMES));
  const duration = Math.max(1, summary.durationSeconds ?? 10);
  const intervalSeconds = Math.max(5, Math.ceil(duration / maxFrames));

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "zenote-ffmpeg-frames-"));
  const inputPath = path.join(tmpDir, `input.${extFromMediaMime(mimeType)}`);
  const outPattern = path.join(tmpDir, "frame-%03d.png");

  try {
    await fsp.writeFile(inputPath, buffer);
    await runExecFile(
      ffmpegPath,
      [
        "-y",
        "-v",
        "error",
        "-i",
        inputPath,
        "-vf",
        `fps=1/${intervalSeconds},scale='min(${MAX_VIDEO_KEYFRAME_WIDTH},iw)':-2`,
        "-frames:v",
        String(maxFrames),
        outPattern,
      ],
      options?.timeoutMs ?? FFMPEG_DEFAULT_TIMEOUT_MS,
      options?.signal
    );

    const files = (await fsp.readdir(tmpDir))
      .filter((f) => /^frame-\d+\.png$/i.test(f))
      .sort();

    const keyframes: VideoKeyframe[] = [];
    for (let i = 0; i < files.length; i++) {
      const pngBuffer = await fsp.readFile(path.join(tmpDir, files[i]!));
      keyframes.push({
        timestampSeconds: i * intervalSeconds,
        pngBuffer,
      });
    }
    return { keyframes, summary };
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
