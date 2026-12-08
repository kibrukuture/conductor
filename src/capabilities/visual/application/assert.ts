import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import pixelmatch from "pixelmatch";
import sharp from "sharp";

export interface ImageStats {
  readonly width: number;
  readonly height: number;
  readonly uniqueColors: number;
  readonly dominantShare: number;
}

export interface RegionExpectation {
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Hex color, for example "#2ea043". */
  readonly color: string;
  /** Per-channel distance allowed per pixel. Default 24. */
  readonly tolerance?: number;
  /** Share of pixels that must match. Default 0.9. */
  readonly minShare?: number;
}

export interface DiffOptions {
  /** pixelmatch per-pixel sensitivity, 0 to 1. Default 0.1. */
  readonly threshold?: number;
  /** Share of differing pixels still accepted. Default 0.001. */
  readonly maxDiffRatio?: number;
  /** Where to write the diff PNG. No diff is written when the images match. */
  readonly diffPath?: string;
}

export interface DiffResult {
  readonly hasPassed: boolean;
  readonly reason: string | null;
  readonly width: number;
  readonly height: number;
  readonly diffPixels: number;
  readonly totalPixels: number;
  readonly ratio: number;
  readonly diffPath?: string;
}

export class VisualAssertionError extends Error {
  readonly detail: Record<string, unknown>;

  constructor(message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "VisualAssertionError";
    this.detail = detail;
  }
}

type Rgba = { data: Buffer; width: number; height: number; channels: number };

async function readRaw(path: string): Promise<Rgba> {
  const { data, info } = await sharp(path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: info.channels };
}

function parseColor(color: string): { r: number; g: number; b: number } {
  const hex = color.trim().replace(/^#/, "");
  if (!/^[0-9a-f]{6}$/i.test(hex)) {
    throw new VisualAssertionError(`invalid color: ${color}`, { color });
  }
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
  };
}

/** Counts distinct colors and the share held by the most common one. */
export async function imageStats(path: string): Promise<ImageStats> {
  const image = await readRaw(path);
  const counts = new Map<number, number>();
  let total = 0;
  for (let i = 0; i < image.data.length; i += image.channels) {
    const key = ((image.data[i] ?? 0) << 16) | ((image.data[i + 1] ?? 0) << 8) | (image.data[i + 2] ?? 0);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    total++;
  }
  let dominant = 0;
  for (const count of counts.values()) if (count > dominant) dominant = count;
  return {
    width: image.width,
    height: image.height,
    uniqueColors: counts.size,
    dominantShare: total === 0 ? 1 : dominant / total,
  };
}

/**
 * A screenshot of a blank page is not evidence. A single dominant color above
 * the allowed share means nothing rendered.
 */
export async function assertNonBlank(
  path: string,
  options: { minUniqueColors?: number; maxDominantShare?: number } = {},
): Promise<ImageStats> {
  const stats = await imageStats(path);
  const minUniqueColors = options.minUniqueColors ?? 8;
  const maxDominantShare = options.maxDominantShare ?? 0.99;
  if (stats.uniqueColors < minUniqueColors) {
    throw new VisualAssertionError(
      `image has ${stats.uniqueColors} unique colors (< ${minUniqueColors}); it is blank`,
      { path, ...stats },
    );
  }
  if (stats.dominantShare > maxDominantShare) {
    throw new VisualAssertionError(
      `one color covers ${(stats.dominantShare * 100).toFixed(1)}% of the image (> ${(maxDominantShare * 100).toFixed(
        1,
      )}%); it is blank`,
      { path, ...stats },
    );
  }
  return stats;
}

/** Checks named rectangles against expected colors. */
export async function assertRegions(path: string, regions: readonly RegionExpectation[]): Promise<void> {
  const image = await readRaw(path);
  for (const region of regions) {
    if (
      region.width <= 0 ||
      region.height <= 0 ||
      region.x < 0 ||
      region.y < 0 ||
      region.x + region.width > image.width ||
      region.y + region.height > image.height
    ) {
      throw new VisualAssertionError(`region ${region.name} is outside the image`, {
        region,
        image: { width: image.width, height: image.height },
      });
    }
    const expected = parseColor(region.color);
    const tolerance = region.tolerance ?? 24;
    const minShare = region.minShare ?? 0.9;
    let matching = 0;
    for (let y = region.y; y < region.y + region.height; y++) {
      for (let x = region.x; x < region.x + region.width; x++) {
        const offset = (y * image.width + x) * image.channels;
        const dr = (image.data[offset] ?? 0) - expected.r;
        const dg = (image.data[offset + 1] ?? 0) - expected.g;
        const db = (image.data[offset + 2] ?? 0) - expected.b;
        const distance = Math.sqrt(dr * dr + dg * dg + db * db);
        if (distance <= tolerance) matching++;
      }
    }
    const share = matching / (region.width * region.height);
    if (share < minShare) {
      throw new VisualAssertionError(
        `region ${region.name} matches ${region.color} on ${(share * 100).toFixed(1)}% of pixels (< ${(
          minShare * 100
        ).toFixed(1)}%)`,
        { region, share, expected, tolerance },
      );
    }
  }
}

/** Diffs two renders. Dimension changes are regressions, not something to scale over. */
export async function compareToBaseline(
  actualPath: string,
  baselinePath: string,
  options: DiffOptions = {},
): Promise<DiffResult> {
  const actual = await readRaw(actualPath);
  const baseline = await readRaw(baselinePath);
  if (actual.width !== baseline.width || actual.height !== baseline.height) {
    return {
      hasPassed: false,
      reason: `size changed from ${baseline.width}x${baseline.height} to ${actual.width}x${actual.height}`,
      width: actual.width,
      height: actual.height,
      diffPixels: actual.width * actual.height,
      totalPixels: actual.width * actual.height,
      ratio: 1,
    };
  }
  const threshold = options.threshold ?? 0.1;
  const maxDiffRatio = options.maxDiffRatio ?? 0.001;
  const diff = Buffer.alloc(actual.width * actual.height * 4);
  const diffPixels = pixelmatch(baseline.data, actual.data, diff, actual.width, actual.height, {
    threshold,
    includeAA: false,
    alpha: 0.1,
  });
  const totalPixels = actual.width * actual.height;
  const ratio = diffPixels / totalPixels;
  const hasPassed = ratio <= maxDiffRatio;
  let diffPath: string | undefined;
  if (!hasPassed && options.diffPath) {
    mkdirSync(dirname(options.diffPath), { recursive: true });
    await sharp(diff, { raw: { width: actual.width, height: actual.height, channels: 4 } })
      .png()
      .toFile(options.diffPath);
    diffPath = options.diffPath;
  }
  return {
    hasPassed,
    reason: hasPassed
      ? null
      : `${diffPixels} pixels differ (${(ratio * 100).toFixed(2)}% > ${(maxDiffRatio * 100).toFixed(2)}%)`,
    width: actual.width,
    height: actual.height,
    diffPixels,
    totalPixels,
    ratio,
    ...(diffPath ? { diffPath } : {}),
  };
}

export async function assertAgainstBaseline(
  actualPath: string,
  baselinePath: string,
  options: DiffOptions = {},
): Promise<DiffResult> {
  const comparison = await compareToBaseline(actualPath, baselinePath, options);
  if (!comparison.hasPassed) {
    throw new VisualAssertionError(`visual regression: ${comparison.reason}`, {
      actualPath,
      baselinePath,
      ...comparison,
    });
  }
  return comparison;
}
