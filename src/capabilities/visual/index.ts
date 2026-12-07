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
} from "./application/assert";
export {
  type CaptureOptions,
  type CaptureResult,
  captureScreenshot,
  type Viewport,
} from "./application/capture";
export {
  type FailureFrameOptions,
  type FailureFrameResult,
  type FrameSource,
  runWithFailureFrames,
} from "./application/failure-frames";
export {
  captureProjectStart,
  type ProjectStartOptions,
  recordCompletionVideo,
  type VideoOptions,
  type VideoResult,
} from "./application/video";
