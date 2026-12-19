import { shellQuote, type AdbShellExecutor } from '../adb/AdbClient.js';
import { clampByte, scaleRgbByPercent } from '../utils/color.js';
import { BaseLedController, type BaseLedControllerOptions, type LedState } from './LedController.js';

export interface SysfsLedConfig {
  pathR?: string;
  pathG?: string;
  pathB?: string;
  /** Maximum brightness value accepted by sysfs node. Default: 255. */
  maxBrightness?: number;
}

const VALID_SYSFS_PATH_REGEX = /^\/sys\/[a-zA-Z0-9._:\-/]+$/;

/**
 * Validate a Linux sysfs LED file path to prevent path traversal or shell injection.
 */
export function validateSysfsPath(rawPath: string | undefined): string | null {
  if (!rawPath) {
    return null;
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.includes('..') || !VALID_SYSFS_PATH_REGEX.test(trimmed)) {
    throw new Error(
      `Invalid sysfs LED path "${rawPath}": must be an absolute path under /sys/ without traversal or special characters`,
    );
  }
  return trimmed;
}

/**
 * LED backend writing RGB values to configurable Linux `/sys/class/leds/.../brightness` files over ADB.
 */
export class SysfsLedController extends BaseLedController {
  private readonly adb: AdbShellExecutor;
  private readonly pathR: string | null;
  private readonly pathG: string | null;
  private readonly pathB: string | null;
  private readonly maxBrightness: number;

  constructor(
    adb: AdbShellExecutor,
    config: SysfsLedConfig,
    options: BaseLedControllerOptions = {},
  ) {
    super(options);
    this.adb = adb;
    this.pathR = validateSysfsPath(config.pathR);
    this.pathG = validateSysfsPath(config.pathG);
    this.pathB = validateSysfsPath(config.pathB);
    this.maxBrightness = Math.max(1, Math.min(65535, Math.round(config.maxBrightness ?? 255)));
  }

  protected async applyPower(on: boolean, state: LedState): Promise<void> {
    if (!on) {
      await this.writeChannels(0, 0, 0);
      return;
    }
    const scaled = scaleRgbByPercent({ r: state.r, g: state.g, b: state.b }, state.brightness);
    await this.writeChannels(scaled.r, scaled.g, scaled.b);
  }

  protected async applyColor(
    r: number,
    g: number,
    b: number,
    brightness: number,
  ): Promise<void> {
    const scaled = scaleRgbByPercent({ r, g, b }, brightness);
    await this.writeChannels(scaled.r, scaled.g, scaled.b);
  }

  private scaleToSysfs(channelByte: number): number {
    const clamped = clampByte(channelByte);
    if (this.maxBrightness === 255) {
      return clamped;
    }
    return Math.round((clamped / 255) * this.maxBrightness);
  }

  private async writeChannels(r: number, g: number, b: number): Promise<void> {
    const writes: string[] = [];

    if (this.pathR) {
      writes.push(`echo ${this.scaleToSysfs(r)} > ${shellQuote(this.pathR)}`);
    }
    if (this.pathG) {
      writes.push(`echo ${this.scaleToSysfs(g)} > ${shellQuote(this.pathG)}`);
    }
    if (this.pathB) {
      writes.push(`echo ${this.scaleToSysfs(b)} > ${shellQuote(this.pathB)}`);
    }

    if (writes.length === 0) {
      throw new Error(
        'Sysfs LED backend is selected, but no sysfs_path_r / sysfs_path_g / sysfs_path_b paths are configured',
      );
    }

    const command = writes.join(' && ');
    const result = await this.adb.shell(command);
    if (result.exitCode !== 0) {
      throw new Error(
        `Sysfs LED write failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim() || 'permission denied or invalid path'}`,
      );
    }
  }
}
