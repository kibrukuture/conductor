export {
  assertAgainstBaseline,
  assertNonBlank,
  assertRegions,
  compareToBaseline,
  type DiffOptions,
  type DiffResult,
  type ImageStats,
  imageStats,
  type RegionExpectation,
  VisualAssertionError,
} from "#src/capabilities/visual/application/assert.ts";
export {
  type BrowserCandidate,
  type BrowserDoctorResult,
  type BrowserLaunch,
  browserCandidates,
  chooseBrowser,
  runBrowserDoctor,
} from "#src/capabilities/visual/application/browser-doctor.ts";
export {
  type CaptureOptions,
  type CaptureResult,
  captureScreenshot,
  type Viewport,
} from "#src/capabilities/visual/application/capture.ts";
export {
  type FailureFrameOptions,
  type FailureFrameResult,
  type FrameSource,
  runWithFailureFrames,
} from "#src/capabilities/visual/application/failure-frames.ts";
export {
  auditRecordingBundle,
  type RecordingActions,
  type RecordingFrame,
  type RecordingInput,
  type RecordingManifest,
  type RecordingResult,
  type RecordingVideo,
  writeRecordingBundle,
} from "#src/capabilities/visual/application/recording.ts";
export {
  assertVideoDurationMs,
  type CastReplay,
  castHeader,
  recordTerminal,
  replayCast,
  type TerminalCapture,
  type TerminalCaptureOptions,
  terminalEnv,
} from "#src/capabilities/visual/application/terminal.ts";
export {
  captureProjectStart,
  type ProjectStartOptions,
  recordCompletionVideo,
  type VideoOptions,
  type VideoResult,
} from "#src/capabilities/visual/application/video.ts";
