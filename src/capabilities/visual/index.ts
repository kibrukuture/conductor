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
  captureProjectStart,
  type ProjectStartOptions,
  recordCompletionVideo,
  type VideoOptions,
  type VideoResult,
} from "#src/capabilities/visual/application/video.ts";
