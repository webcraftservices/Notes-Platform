import React from "react";
(globalThis as any).React = React;
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { MaterialTranscribeSection } from "@/components/materials/material-transcribe-section";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

vi.mock("@/components/materials/audio-player", () => ({
  AudioPlayer: () => <div data-testid="audio-player" />,
}));

vi.mock("@/components/materials/video-viewer", () => ({
  VideoViewer: () => <div data-testid="video-viewer" />,
}));

vi.mock("@/components/materials/processing-status-badge", () => ({
  ProcessingStatusBadge: ({ job }: any) => <div data-testid="badge">{job.status}</div>,
}));

describe("MaterialTranscribeSection Component", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders audio player and transcribe button when un-transcribed", () => {
    const html = renderToStaticMarkup(
      <MaterialTranscribeSection
        materialId="mat-1"
        materialType="AUDIO"
        title="Sample Lecture"
        readUrl="https://example.com/audio.mp3"
        initialTranscript={null}
        initialJob={null}
      />
    );

    expect(html).toContain("Transcript");
    expect(html).toContain("Not transcribed yet");
    expect(html).toContain("Transcribe");
  });

  it("renders active job status badge when job is running", () => {
    const html = renderToStaticMarkup(
      <MaterialTranscribeSection
        materialId="mat-2"
        materialType="AUDIO"
        title="Running Lecture"
        readUrl="https://example.com/audio.mp3"
        initialTranscript={null}
        initialJob={{ id: "job-run", status: "RUNNING", error: null }}
      />
    );

    expect(html).toContain("RUNNING");
  });
});
