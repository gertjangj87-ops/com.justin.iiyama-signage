import jpeg from 'jpeg-js';
import { clamp } from '../utils/color.js';

export interface MotionFrameDiff {
  /** Fraction of sampled grid cells that exceeded the pixel delta threshold (0.0 - 1.0). */
  changedRatio: number;
  /** Mean illumination-compensated absolute luma difference across the grid (0 - 255). */
  meanAbsDiff: number;
}

export interface MotionEvaluation {
  /** True if motion was newly detected on this sample. */
  triggered: boolean;
  /** True if motion/presence alarm should currently be active (including cooldown window). */
  active: boolean;
  /** Ratio of changed pixels (0.0 - 1.0) for camera-based evaluations. */
  changedRatio: number;
  /** Mean absolute luma difference (0 - 255) for camera-based evaluations. */
  meanAbsDiff: number;
}

export interface MotionDetectorOptions {
  /** Sensitivity 1 (least sensitive) to 100 (most sensitive). Default: 50. */
  sensitivity?: number;
  /** Duration in milliseconds that `active` stays true after the last motion event. Default: 60000. */
  cooldownMs?: number;
  /** Downsampled luma grid width. Default: 64. */
  gridWidth?: number;
  /** Downsampled luma grid height. Default: 48. */
  gridHeight?: number;
}

const DEFAULT_GRID_WIDTH = 64;
const DEFAULT_GRID_HEIGHT = 48;

/**
 * Decode a JPEG buffer in pure JavaScript and downsample it into a compact
 * grayscale luminance (`0` - `255`) grid suitable for lightweight motion detection.
 */
export function extractLumaGridFromJpeg(
  jpegBuffer: Buffer | Uint8Array,
  gridWidth = DEFAULT_GRID_WIDTH,
  gridHeight = DEFAULT_GRID_HEIGHT,
): Uint8Array {
  const decoded = jpeg.decode(jpegBuffer, {
    useTArray: true,
    formatAsRGBA: true,
    tolerantDecoding: true,
  });
  const { width, height, data } = decoded;
  if (width <= 0 || height <= 0 || data.length < width * height * 4) {
    throw new Error('Decoded JPEG image has invalid dimensions');
  }

  const out = new Uint8Array(gridWidth * gridHeight);
  const stepX = width / gridWidth;
  const stepY = height / gridHeight;

  for (let gy = 0; gy < gridHeight; gy += 1) {
    const sy = Math.min(height - 1, Math.floor((gy + 0.5) * stepY));
    const rowOffset = sy * width;

    for (let gx = 0; gx < gridWidth; gx += 1) {
      const sx = Math.min(width - 1, Math.floor((gx + 0.5) * stepX));
      const idx = (rowOffset + sx) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      // Integer Rec.601 luminance approximation
      out[gy * gridWidth + gx] = (77 * r + 150 * g + 29 * b) >> 8;
    }
  }

  return out;
}

/**
 * Extract a downsampled grayscale luminance grid directly from a raw YUYV (4:2:2) buffer
 * without decoding JPEG.
 */
export function extractLumaGridFromYuyv(
  yuyvBuffer: Buffer | Uint8Array,
  width: number,
  height: number,
  gridWidth = DEFAULT_GRID_WIDTH,
  gridHeight = DEFAULT_GRID_HEIGHT,
): Uint8Array {
  if (width <= 0 || height <= 0 || yuyvBuffer.length < width * height * 2) {
    throw new Error('YUYV buffer is smaller than expected for the given dimensions');
  }

  const out = new Uint8Array(gridWidth * gridHeight);
  const stepX = width / gridWidth;
  const stepY = height / gridHeight;

  for (let gy = 0; gy < gridHeight; gy += 1) {
    const sy = Math.min(height - 1, Math.floor((gy + 0.5) * stepY));
    const rowOffset = sy * width * 2;

    for (let gx = 0; gx < gridWidth; gx += 1) {
      const sx = Math.min(width - 1, Math.floor((gx + 0.5) * stepX));
      // In YUYV (Y0 U Y1 V), every pixel's Y luminance byte is at byte offset sx * 2
      out[gy * gridWidth + gx] = yuyvBuffer[rowOffset + sx * 2];
    }
  }

  return out;
}

/**
 * Compare two equal-sized luma grids using global illumination compensation
 * so gradual room lighting or auto-exposure changes do not trigger false alarms.
 */
export function compareLumaGrids(
  previous: Uint8Array,
  current: Uint8Array,
  pixelDeltaThreshold: number,
): MotionFrameDiff {
  const len = previous.length;
  if (len === 0 || len !== current.length) {
    throw new Error('Luma grids must be non-empty and have matching lengths');
  }

  let sumPrev = 0;
  let sumCurr = 0;
  for (let i = 0; i < len; i += 1) {
    sumPrev += previous[i];
    sumCurr += current[i];
  }

  // Clamp global illumination compensation so sudden massive lighting shifts still register moderately
  const globalBias = clamp((sumCurr - sumPrev) / len, -40, 40);

  let changedCount = 0;
  let totalAbsDiff = 0;

  for (let i = 0; i < len; i += 1) {
    const diff = Math.abs((current[i] - previous[i]) - globalBias);
    totalAbsDiff += diff;
    if (diff >= pixelDeltaThreshold) {
      changedCount += 1;
    }
  }

  return {
    changedRatio: changedCount / len,
    meanAbsDiff: totalAbsDiff / len,
  };
}

/**
 * Stateful, pure-JS motion & presence detector with configurable sensitivity and cooldown.
 */
export class MotionDetector {
  private sensitivity: number;
  private cooldownMs: number;
  private readonly gridWidth: number;
  private readonly gridHeight: number;

  private previousGrid: Uint8Array | null = null;
  private lastMotionAt: number | null = null;
  private lastSeenActivityTimestamp: number | null = null;

  constructor(options: MotionDetectorOptions = {}) {
    this.sensitivity = Math.round(clamp(options.sensitivity ?? 50, 1, 100));
    this.cooldownMs = Math.max(5000, Math.round(options.cooldownMs ?? 60000));
    this.gridWidth = options.gridWidth ?? DEFAULT_GRID_WIDTH;
    this.gridHeight = options.gridHeight ?? DEFAULT_GRID_HEIGHT;
  }

  public updateConfig(options: { sensitivity?: number; cooldownMs?: number }): void {
    if (options.sensitivity !== undefined) {
      this.sensitivity = Math.round(clamp(options.sensitivity, 1, 100));
    }
    if (options.cooldownMs !== undefined) {
      this.cooldownMs = Math.max(5000, Math.round(options.cooldownMs));
    }
  }

  public reset(): void {
    this.previousGrid = null;
    this.lastMotionAt = null;
    this.lastSeenActivityTimestamp = null;
  }

  public isActive(now = Date.now()): boolean {
    if (this.lastMotionAt === null) {
      return false;
    }
    return (now - this.lastMotionAt) < this.cooldownMs;
  }

  /**
   * Analyze a JPEG webcam snapshot against the previous frame.
   */
  public processJpegFrame(jpegBuffer: Buffer | Uint8Array, now = Date.now()): MotionEvaluation {
    const grid = extractLumaGridFromJpeg(jpegBuffer, this.gridWidth, this.gridHeight);
    return this.processLumaGrid(grid, now);
  }

  /**
   * Analyze a downsampled grayscale luminance grid against the previous frame.
   */
  public processLumaGrid(grid: Uint8Array, now = Date.now()): MotionEvaluation {
    if (!this.previousGrid) {
      this.previousGrid = grid;
      return {
        triggered: false,
        active: this.isActive(now),
        changedRatio: 0,
        meanAbsDiff: 0,
      };
    }

    const { pixelDeltaThreshold, changedRatioThreshold } = this.getThresholds();
    const diff = compareLumaGrids(this.previousGrid, grid, pixelDeltaThreshold);
    this.previousGrid = grid;

    const triggered = diff.changedRatio >= changedRatioThreshold;
    if (triggered) {
      this.lastMotionAt = now;
    }

    return {
      triggered,
      active: this.isActive(now),
      changedRatio: diff.changedRatio,
      meanAbsDiff: diff.meanAbsDiff,
    };
  }

  /**
   * Evaluate Android user interaction presence from `dumpsys power` (`mLastUserActivityTime` & `idleMs`).
   */
  public processUserActivity(
    lastActivityTimestampMs: number,
    idleMs: number,
    now = Date.now(),
  ): MotionEvaluation {
    const activityAdvanced =
      this.lastSeenActivityTimestamp !== null
      && lastActivityTimestampMs > this.lastSeenActivityTimestamp;
    this.lastSeenActivityTimestamp = lastActivityTimestampMs;

    const withinCooldown = idleMs >= 0 && idleMs < this.cooldownMs;
    const triggered = activityAdvanced || withinCooldown;

    if (withinCooldown) {
      this.lastMotionAt = now - idleMs;
    } else if (activityAdvanced) {
      this.lastMotionAt = now;
    }

    return {
      triggered,
      active: this.isActive(now),
      changedRatio: triggered ? 1 : 0,
      meanAbsDiff: 0,
    };
  }

  /**
   * Record an external motion event (e.g. from Fully Kiosk / WallPanel companion status).
   */
  public processExternalMotion(detected: boolean, now = Date.now()): MotionEvaluation {
    if (detected) {
      this.lastMotionAt = now;
    }
    return {
      triggered: detected,
      active: this.isActive(now),
      changedRatio: detected ? 1 : 0,
      meanAbsDiff: 0,
    };
  }

  private getThresholds(): { pixelDeltaThreshold: number; changedRatioThreshold: number } {
    // Normalized 0.0 (sensitivity 1) -> 1.0 (sensitivity 100)
    const norm = (this.sensitivity - 1) / 99;
    // Pixel delta: 44 (low sensitivity) down to 12 (high sensitivity)
    const pixelDeltaThreshold = Math.round(44 - norm * 32);
    // Changed pixel ratio: 10% (low sensitivity) down to 1.2% (high sensitivity)
    const changedRatioThreshold = 0.10 - norm * 0.088;
    return { pixelDeltaThreshold, changedRatioThreshold };
  }
}
