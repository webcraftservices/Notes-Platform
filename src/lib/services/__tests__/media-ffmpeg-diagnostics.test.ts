import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const childProcessMock = vi.hoisted(() => ({
  execFile: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: childProcessMock.execFile,
  };
});

import { inspectFfmpegVersionAndLicense } from "@/lib/services/media-ffmpeg";

describe("inspectFfmpegVersionAndLicense diagnostics & license validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.FFMPEG_PATH = "C:\\mock\\ffmpeg.exe";
    vi.spyOn(fs, "existsSync").mockReturnValue(true);
  });

  afterEach(() => {
    delete process.env.FFMPEG_PATH;
    vi.restoreAllMocks();
  });

  it("reports missing_binary when no binary can be resolved", async () => {
    vi.spyOn(fs, "existsSync").mockReturnValue(false);
    const res = await inspectFfmpegVersionAndLicense();
    expect(res).toMatchObject({
      available: false,
      licenseType: "unavailable",
      errorCode: "BINARY_NOT_FOUND",
      failureCategory: "missing_binary",
    });
  });

  it("classifies generic OS spawn UNKNOWN errors as exec_failed without claiming Smart App Control", async () => {
    childProcessMock.execFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: unknown) => void) => {
      const err = Object.assign(new Error("spawn UNKNOWN"), {
        code: "UNKNOWN",
        errno: -4094,
        syscall: "spawn",
      });
      cb(err);
      return { kill: vi.fn() };
    });

    const res = await inspectFfmpegVersionAndLicense();
    expect(res).toMatchObject({
      available: false,
      licenseType: "unavailable",
      errorCode: "UNKNOWN",
      failureCategory: "exec_failed",
    });
    expect(res.diagnosticDetail).not.toMatch(/Smart App Control/i);
  });

  it("classifies EACCES/EPERM OS denials as launch_blocked", async () => {
    childProcessMock.execFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: unknown) => void) => {
      const err = Object.assign(new Error("spawn EACCES"), {
        code: "EACCES",
        syscall: "spawn",
      });
      cb(err);
      return { kill: vi.fn() };
    });

    const res = await inspectFfmpegVersionAndLicense();
    expect(res).toMatchObject({
      available: false,
      licenseType: "unavailable",
      errorCode: "EACCES",
      failureCategory: "launch_blocked",
    });
  });

  it("rejects builds whose -L output lacks an LGPL license notice", async () => {
    childProcessMock.execFile.mockImplementation(
      (_bin: string, args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
        if (args[0] === "-version") {
          cb(null, "ffmpeg version 7.1", "");
        } else {
          cb(null, "Proprietary Custom License Notice", "");
        }
        return { kill: vi.fn() };
      }
    );

    const res = await inspectFfmpegVersionAndLicense();
    expect(res).toMatchObject({
      available: false,
      licenseType: "unknown",
      errorCode: "UNRECOGNIZED_LICENSE",
      failureCategory: "incompatible_license",
    });
  });

  it("classifies killed/timed out probes cleanly as timeout", async () => {
    childProcessMock.execFile.mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (err: unknown) => void) => {
      const err = Object.assign(new Error("Command failed: timed out"), {
        killed: true,
        signal: "SIGTERM",
      });
      cb(err);
      return { kill: vi.fn() };
    });

    const res = await inspectFfmpegVersionAndLicense();
    expect(res).toMatchObject({
      available: false,
      licenseType: "unavailable",
      errorCode: "ETIMEDOUT",
      failureCategory: "timeout",
    });
  });

  it("rejects GPL builds detected via -version or -L as incompatible_license", async () => {
    childProcessMock.execFile.mockImplementation(
      (_bin: string, args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
        if (args[0] === "-version") {
          cb(null, "ffmpeg version 7.1\nconfiguration: --enable-gpl --enable-libx264", "");
        } else {
          cb(null, "This program is free software under the GNU General Public License.", "");
        }
        return { kill: vi.fn() };
      }
    );

    const res = await inspectFfmpegVersionAndLicense();
    expect(res).toMatchObject({
      available: false,
      licenseType: "gpl",
      errorCode: "INCOMPATIBLE_LICENSE_GPL",
      failureCategory: "incompatible_license",
    });
  });

  it("accepts verified LGPL builds confirmed by -version and -L output", async () => {
    childProcessMock.execFile.mockImplementation(
      (_bin: string, args: string[], _opts: unknown, cb: (err: null, stdout: string, stderr: string) => void) => {
        if (args[0] === "-version") {
          cb(null, "ffmpeg version N-129333-lgpl\nconfiguration: --enable-version3 --enable-libvpx", "");
        } else {
          cb(
            null,
            "ffmpeg is free software; you can redistribute it and/or modify it under the terms of the GNU Lesser General Public License (LGPL) version 3.",
            ""
          );
        }
        return { kill: vi.fn() };
      }
    );

    const res = await inspectFfmpegVersionAndLicense();
    expect(res).toEqual({
      available: true,
      licenseType: "lgpl",
      versionLine: "ffmpeg version N-129333-lgpl",
    });
  });
});
