import type { AdbShellExecutor } from '../adb/AdbClient.js';

export interface CameraResolution {
  width: number;
  height: number;
}

export interface UserActivityPresence {
  /** Android monotonic timestamp (ms) of last user activity from `dumpsys power`. */
  lastActivityMs: number;
  /** Device uptime in milliseconds from `/proc/uptime`. */
  uptimeMs: number;
  /** Milliseconds elapsed since last user interaction. */
  idleMs: number;
}

export interface AdbCameraControllerOptions {
  /** Optional explicit V4L2 video node, e.g. `/dev/video25`. Empty = auto-detect USB camera. */
  devicePath?: string;
  /** Capture resolution string like `640x480`, `1280x720`, or `1920x1080`. Default: `640x480`. */
  resolution?: string;
  /** Optional logger. */
  log?: (...args: unknown[]) => void;
}

export class CameraBusyError extends Error {
  public readonly devicePath: string;
  public readonly holderPackage?: string;

  constructor(devicePath: string, holderPackage?: string) {
    const holderHint = holderPackage ? ` (in use by ${holderPackage})` : '';
    super(
      `Camera ${devicePath} is busy${holderHint}. Disable camera usage in that app or configure the Companion HTTP API (e.g. Fully Kiosk Browser) in device settings.`,
    );
    this.name = 'CameraBusyError';
    this.devicePath = devicePath;
    this.holderPackage = holderPackage;
  }
}

const VALID_VIDEO_DEVICE_REGEX = /^\/dev\/video\d{1,3}$/;
const TEMP_CAM_JPEG_PATH = '/data/local/tmp/iiyama-cam.jpg';

/**
 * Validate a V4L2 camera device path like `/dev/video25`.
 */
export function validateVideoDevicePath(rawPath: string | undefined): string | null {
  if (!rawPath) {
    return null;
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return null;
  }
  if (!VALID_VIDEO_DEVICE_REGEX.test(trimmed)) {
    throw new Error(`Invalid V4L2 camera device path "${rawPath}" (expected e.g. /dev/video25)`);
  }
  return trimmed;
}

/**
 * Parse resolution string (`WxH`) with strict bounds.
 */
export function parseCameraResolution(raw: string | undefined): CameraResolution {
  if (!raw) {
    return { width: 640, height: 480 };
  }
  const match = raw.trim().match(/^(\d{3,4})x(\d{3,4})$/i);
  if (!match) {
    return { width: 640, height: 480 };
  }
  const width = Math.max(160, Math.min(2592, Number.parseInt(match[1], 10)));
  const height = Math.max(120, Math.min(1944, Number.parseInt(match[2], 10)));
  return { width, height };
}

/**
 * Parse `/sys/class/video4linux` listing (`video25|0|USB Camera: Back Facing Camera`)
 * and pick the most likely capture webcam device node.
 */
export function selectBestVideoDevice(listing: string): string | null {
  const candidates: Array<{ node: string; index: number; name: string; score: number }> = [];

  for (const rawLine of listing.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const parts = line.split('|');
    if (parts.length < 3) {
      continue;
    }
    const videoName = parts[0].trim();
    const index = Number.parseInt(parts[1].trim(), 10);
    const label = parts.slice(2).join('|').trim();
    if (!/^video\d{1,3}$/.test(videoName)) {
      continue;
    }

    const lower = label.toLowerCase();
    // Skip Rockchip internal ISP / VPSS / CIF metadata nodes unless nothing else exists
    let score = 0;
    if (lower.includes('usb') || lower.includes('uvc') || lower.includes('webcam') || lower.includes('camera')) {
      score += 100;
    }
    if (lower.includes('rkisp') || lower.includes('rkvpss') || lower.includes('rkcif') || lower.includes('stats') || lower.includes('params') || lower.includes('iqtool')) {
      score -= 80;
    }
    if (index === 0) {
      score += 20;
    } else if (index > 0) {
      // Index 1 on UVC cameras is usually metadata, not video capture
      score -= 30;
    }

    candidates.push({
      node: `/dev/${videoName}`,
      index: Number.isFinite(index) ? index : 99,
      name: label,
      score,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  if (candidates.length === 0 || candidates[0].score < 0) {
    return null;
  }
  return candidates[0].node;
}

/**
 * Parse Android `/proc/uptime` + `dumpsys power` output into user activity idle time.
 */
export function parseUserActivityPresence(
  uptimeOutput: string,
  powerOutput: string,
): UserActivityPresence | null {
  const uptimeSeconds = Number.parseFloat(uptimeOutput.trim().split(/\s+/)[0] ?? '');
  if (!Number.isFinite(uptimeSeconds) || uptimeSeconds <= 0) {
    return null;
  }
  const uptimeMs = Math.round(uptimeSeconds * 1000);

  const actMatch = powerOutput.match(/mLastUserActivityTime(?:\([^)]*\))?\s*=\s*(\d+)/i);
  if (!actMatch || !actMatch[1]) {
    return null;
  }
  const lastActivityMs = Number.parseInt(actMatch[1], 10);
  if (!Number.isFinite(lastActivityMs) || lastActivityMs < 0) {
    return null;
  }

  return {
    lastActivityMs,
    uptimeMs,
    idleMs: Math.max(0, uptimeMs - lastActivityMs),
  };
}

/**
 * Parse active foreground package name from `dumpsys activity activities`.
 */
export function parseForegroundPackage(output: string): string | null {
  // Matches e.g.: topResumedActivity=ActivityRecord{ccb529e u0 app.homey/.MainActivity t399}
  // or mResumedActivity: ActivityRecord{... u0 de.ozerov.fully/.MainActivity ...}
  const match = output.match(
    /(?:topResumedActivity|mResumedActivity)[^\n]*?\su\d+\s+([a-zA-Z][a-zA-Z0-9_.]*)\//,
  );
  return match && match[1] ? match[1] : null;
}

/**
 * Check if a buffer begins with JPEG SOI (`0xFF 0xD8`) and locate the valid JPEG slice.
 */
export function extractValidJpeg(raw: Buffer): Buffer | null {
  // Find JPEG SOI marker (FF D8 FF)
  let start = -1;
  for (let i = 0; i < raw.length - 2; i += 1) {
    if (raw[i] === 0xff && raw[i + 1] === 0xd8 && raw[i + 2] === 0xff) {
      start = i;
      break;
    }
  }
  if (start === -1) {
    return null;
  }
  const sliced = start === 0 ? raw : raw.subarray(start);
  if (sliced.length < 128) {
    return null;
  }
  return Buffer.from(sliced);
}

/**
 * Pure ADB webcam & presence controller:
 * - Captures live MJPEG webcam snapshots directly via V4L2 (`/vendor/bin/v4l2-ctl` + `/dev/video*`)
 * - Detects user-interaction presence via `dumpsys power` (`mLastUserActivityTime`)
 * - Reports active foreground Android application package name
 */
export class AdbCameraController {
  private readonly adb: AdbShellExecutor;
  private readonly log: (...args: unknown[]) => void;

  private configuredDevicePath: string | null;
  private detectedDevicePath: string | null = null;
  private v4l2CtlBin: string | null = null;
  private resolution: CameraResolution;
  private inFlightCapture: Promise<Buffer> | null = null;

  constructor(adb: AdbShellExecutor, options: AdbCameraControllerOptions = {}) {
    this.adb = adb;
    this.log = options.log ?? (() => undefined);
    this.configuredDevicePath = validateVideoDevicePath(options.devicePath);
    this.resolution = parseCameraResolution(options.resolution);
  }

  public updateOptions(options: { devicePath?: string; resolution?: string }): void {
    if (options.devicePath !== undefined) {
      this.configuredDevicePath = validateVideoDevicePath(options.devicePath);
      this.detectedDevicePath = null;
    }
    if (options.resolution !== undefined) {
      this.resolution = parseCameraResolution(options.resolution);
    }
  }

  /**
   * Clear auto-detected camera path and `v4l2-ctl` binary caches (e.g. when endpoint changes).
   */
  public resetCache(): void {
    this.detectedDevicePath = null;
    this.v4l2CtlBin = null;
  }

  /**
   * Resolve the target V4L2 camera node (configured override or auto-detected USB camera).
   */
  public async resolveVideoDevice(): Promise<string> {
    if (this.configuredDevicePath) {
      return this.configuredDevicePath;
    }
    if (this.detectedDevicePath) {
      return this.detectedDevicePath;
    }

    const res = await this.adb.shell(
      'for d in /sys/class/video4linux/video*; do '
      + 'if [ -d "$d" ]; then '
      + 'echo "$(basename "$d")|$(cat "$d/index" 2>/dev/null || echo 0)|$(cat "$d/name" 2>/dev/null || echo unknown)"; '
      + 'fi; done',
    );

    const best = selectBestVideoDevice(res.stdout);
    if (!best) {
      throw new Error(
        'No USB/V4L2 webcam found under /sys/class/video4linux. Optionally specify a camera device path (e.g. /dev/video25) in device settings.',
      );
    }

    this.detectedDevicePath = best;
    this.log(`AdbCameraController: auto-detected camera device ${best}`);
    return best;
  }

  /**
   * Capture a single MJPEG JPEG frame directly from the V4L2 camera over ADB.
   * Concurrent calls coalesce onto the active capture so `/data/local/tmp/iiyama-cam.jpg`
   * cannot be overwritten or deleted mid-read.
   * Throws `CameraBusyError` if another Android app (e.g. Fully Kiosk Browser) holds the camera lock.
   */
  public async captureJpeg(timeoutMs = 15000): Promise<Buffer> {
    if (this.inFlightCapture) {
      return this.inFlightCapture;
    }

    const capture = this.performCaptureJpeg(timeoutMs);
    this.inFlightCapture = capture;
    try {
      return await capture;
    } finally {
      if (this.inFlightCapture === capture) {
        this.inFlightCapture = null;
      }
    }
  }

  private async performCaptureJpeg(timeoutMs: number): Promise<Buffer> {
    const devicePath = await this.resolveVideoDevice();
    const v4l2Bin = await this.resolveV4l2CtlBinary();
    const { width, height } = this.resolution;

    // Capture 1 MJPEG frame (skip 12 warm-up frames ~400ms so USB UVC auto-exposure settles)
    const captureArgs =
      `'${v4l2Bin}' -d '${devicePath}'`
      + ` --set-fmt-video=width=${width},height=${height},pixelformat=MJPG`
      + ` --stream-mmap --stream-skip=12 --stream-count=1 --stream-to='${TEMP_CAM_JPEG_PATH}'`;

    // Try direct first, then `su 0` since /dev/video* is commonly `crw-rw---- media:camera`
    const cleanTmp = `(rm -f '${TEMP_CAM_JPEG_PATH}' 2>/dev/null || su 0 rm -f '${TEMP_CAM_JPEG_PATH}' 2>/dev/null || true)`;
    const captureRes = await this.adb.shell(
      `${cleanTmp} && (${captureArgs} 2>&1 || su 0 ${captureArgs} 2>&1)`,
      timeoutMs,
    );

    const combinedOut = `${captureRes.stdout}\n${captureRes.stderr}`.trim();
    if (/device or resource busy|EBUSY/i.test(combinedOut)) {
      await this.adb.shell(cleanTmp).catch(() => undefined);
      const holder = await this.findActiveCameraHolder().catch(() => undefined);
      throw new CameraBusyError(devicePath, holder);
    }

    if (captureRes.exitCode !== 0) {
      await this.adb.shell(cleanTmp).catch(() => undefined);
      throw new Error(
        `V4L2 webcam capture on ${devicePath} failed (exit ${captureRes.exitCode}): ${combinedOut || 'unknown error'}`,
      );
    }

    const rawBytes = await this.adb.shellRaw(
      `cat '${TEMP_CAM_JPEG_PATH}' && ${cleanTmp}`,
      timeoutMs,
    );

    const jpeg = extractValidJpeg(rawBytes);
    if (!jpeg) {
      throw new Error(
        `Invalid JPEG data received from ${devicePath} (${rawBytes.byteLength} bytes). Output: ${combinedOut}`,
      );
    }

    return jpeg;
  }

  /**
   * Read user interaction / screen touch presence from `dumpsys power` + `/proc/uptime`.
   * Works even when another app (e.g. Fully Kiosk) holds the camera lock.
   */
  public async readUserActivityPresence(): Promise<UserActivityPresence | null> {
    const res = await this.adb.shell(
      'cat /proc/uptime; echo "---"; dumpsys power | grep -i "mLastUserActivityTime" | head -n 2 || true',
    );
    const [uptimePart, powerPart] = res.stdout.split('---');
    if (!uptimePart || !powerPart) {
      return null;
    }
    return parseUserActivityPresence(uptimePart, powerPart);
  }

  /**
   * Read the currently focused foreground Android package name.
   */
  public async getForegroundApp(): Promise<string | null> {
    const res = await this.adb.shell(
      'dumpsys activity activities | grep -iE "topResumedActivity|mResumedActivity" | head -n 3 || true',
    );
    return parseForegroundPackage(res.stdout);
  }

  private async resolveV4l2CtlBinary(): Promise<string> {
    if (this.v4l2CtlBin) {
      return this.v4l2CtlBin;
    }
    const res = await this.adb.shell(
      'if [ -x /vendor/bin/v4l2-ctl ]; then echo /vendor/bin/v4l2-ctl; '
      + 'elif command -v v4l2-ctl >/dev/null 2>&1; then command -v v4l2-ctl; '
      + 'else echo MISSING; fi',
    );
    const bin = res.stdout.trim();
    if (!bin || bin === 'MISSING') {
      throw new Error(
        'v4l2-ctl is not installed on this display. Use the Companion HTTP API (Fully Kiosk / WallPanel) for webcam snapshots.',
      );
    }
    this.v4l2CtlBin = bin;
    return bin;
  }

  private async findActiveCameraHolder(): Promise<string | undefined> {
    const res = await this.adb.shell(
      'dumpsys media.camera | grep -iE "Client Package Name:|Client package:" | head -n 1 || true',
    );
    const match = res.stdout.match(/Client [Pp]ackage(?: Name)?:\s*([a-zA-Z0-9._]+)/);
    return match && match[1] ? match[1] : undefined;
  }
}
