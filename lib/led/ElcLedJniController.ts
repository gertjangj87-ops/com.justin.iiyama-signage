import type { AdbShellExecutor } from '../adb/AdbClient.js';
import { clampByte, scaleRgbByPercent } from '../utils/color.js';
import { BaseLedController, type BaseLedControllerOptions, type LedState } from './LedController.js';

/**
 * Minimal static ARM64 Linux ELF binary (1,120 bytes, zero libc dependencies)
 * that opens `/dev/ledjni` (`O_RDONLY | O_NOCTTY`) and issues ELC `leds_wa_pwm`
 * kernel ioctl calls directly via Linux AArch64 syscalls (`openat`, `ioctl`, `close`, `exit_group`):
 *
 *   - `<r> <g> <b>` (0..15): ioctl(0xa1, r), ioctl(0xa2, g), ioctl(0xa3, b)
 *   - `off`:                 ioctl(0xa1, 0), ioctl(0xa2, 0), ioctl(0xa3, 0), ioctl(0x99, 0)
 *
 * Verified on iiyama ProLite TW1625LASC-B3PNR (Android 14 / Rockchip RK3576 / ELC).
 * SHA-256: 83a7b37a5a512cb287ee2330cd35e114bf8fc329238f48a6451907dbea9f8dbe
 */
export const ELC_LEDJNI_HELPER_SIZE = 1120;
export const ELC_LEDJNI_HELPER_PATH = '/data/local/tmp/iiyama-ledjni';
export const ELC_LEDJNI_HELPER_BASE64 =
  'f0VMRgIBAQAAAAAAAAAAAAIAtwABAAAASARAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAEAAOAABAAAAAAAAAAEAAAAF'
  + 'AAAAAAAAAAAAAAAAAEAAAAAAAAAAQAAAAAAAYAQAAAAAAABgBAAAAAAAAAAQAAAAAAAAAAAAAAAAAAD/wwDRHwQA8f4L'
  + 'APn0TwKpLRYAVOgFgFKLDIBSrAyAUs0OgFLoEwA56gMAqusXADnpAwGqYAyAkuwbADnhEwCRAiCAUu0fADnjAx+q6CMA'
  + 'OYgNgFLoJwA5SA2AUuwrADnrLwA5yw2AUugzADkoDYBS6zcAOeg7ADkIB4BS/z8AOQEAANTgEvi3LAVA+YsBQDl/vQFx'
  + 'IQEAVIgFQDkfmQFxwQAAVIgJQDkfmQFxYQAAVIgNQDnIEQA0XxEA8QEVAFR/yQFxAQYAVIgFQDkfhQFxwQUAVIgJQDkf'
  + '3QFxYQUAVIgNQDkoBQA1KAlA+f8fALlIDgC0ChVAOAoOADTzAx8qSwGAUkzpAFGfKQAxYw0AVGoqCxtTwQBRan4QU+oM'
  + 'ADUKFUA4Cv//NSgNQPnhcwCR9AMAquADCKqQAACU6AMAKuADFKqoCwA04QMTqukDAKriH0C5qAOAUgEAANTqAwCq6wMA'
  + 'y+ADCaooB4BS4QMfquIDH6oBAADUYP2KisgLgFIBAADUywgANOgDHyqKBQCRTAGAUm3pAFG/KQAxAwgAVAgtDBsIwQBR'
  + 'C30QU4sHADVLFUA4C///NSsJQPkLBwC0bBVAOMwGADTqAx8qTQGAUo7pAFHfKQAxIwYAVEoxDRtKwQBRTH0QU6wFADVs'
  + 'FUA4DP//NSkNQPkpBQC0LBVAOOwEADTrAx8qTQGAUo7pAFHfKQAxQwQAVGsxDRtrwQBRbH0QU8wDADUsFUA4DP//NR89'
  + 'AHHsAYBS6QMAqgIxjBqoA4BSIRSAUgEAANRfPQBxqAOAUuADCapCMYwaQRSAUgEAANR/PQBxqAOAUuADCapiMYwaYRSA'
  + 'UgEAANQoB4BS4QMfquADCariAx+qAQAA1MgLgFLgAx+qAQAA1CgHgFLhAx+q4gMfqgEAANTIC4BSwAKAUgEAANQoB4BS'
  + '4QMfquIDH6oBAADUyAuAUsACgFIBAADUyAuAUsACgFIBAADU4AMAy8gLgFIBAADUqAOAUukDAKohFIBS4gMfqgEAANSo'
  + 'A4BS4AMJqkEUgFLiAx+qAQAA1KgDgFJhFIBS4AMJquIDH6oBAADUqAOAUiETgFLgAwmq4gMfqgEAANQoB4BS4QMfquAD'
  + 'CariAx+qAQAA1MgLgFLgAx+qAQAA1CgHgFLhAx+q4gMfqgEAANTIC4BSwAKAUgEAANRgAgC0CgBAOQoCADToAx8qCQQA'
  + 'kUsBgFJM6QBRnykAMUMBAFQIKQsbCMEAUQp9EFPKAAA1KhVAOAr//zUgAIBSKAAAucADX9bgAx8qwANf1uADQPnhIwCR'
  + '4gMAkULsfJJfQADRCf//Fw==';

const ELC_MAX_LEVEL = 15;
const ERRNO_EACCES = 13;

/**
 * Map an 8-bit RGB channel value (`0` - `255`) into ELC's 4-bit hardware PWM range (`0` - `15`).
 * Non-zero inputs map to at least `1` so dim colors do not unexpectedly turn completely off.
 */
export function scaleByteToElcLevel(channel: number): number {
  const byte = clampByte(channel);
  if (byte === 0) {
    return 0;
  }
  return Math.max(1, Math.min(ELC_MAX_LEVEL, Math.round((byte / 255) * ELC_MAX_LEVEL)));
}

/**
 * Native LED ring backend for iiyama / ELC Rockchip signage displays exposing `/dev/ledjni`
 * (such as iiyama ProLite TW1625LASC-B3PNR with `leds_wa_pwm`).
 *
 * Automatically deploys the embedded 1,120-byte ARM64 syscall helper to `/data/local/tmp/iiyama-ledjni`
 * on first use (and transparently re-deploys after display reboots).
 */
export class ElcLedJniController extends BaseLedController {
  private readonly adb: AdbShellExecutor;
  private readonly helperPath: string;
  private helperReady = false;
  private deployPromise: Promise<void> | null = null;
  private useSu = false;

  constructor(
    adb: AdbShellExecutor,
    options: BaseLedControllerOptions & { helperPath?: string } = {},
  ) {
    super(options);
    this.adb = adb;
    this.helperPath = options.helperPath ?? ELC_LEDJNI_HELPER_PATH;
  }

  protected async applyPower(on: boolean, state: LedState): Promise<void> {
    if (!on) {
      await this.invokeHelper('off');
      return;
    }

    const scaled = scaleRgbByPercent({ r: state.r, g: state.g, b: state.b }, state.brightness);
    const r = scaleByteToElcLevel(scaled.r);
    const g = scaleByteToElcLevel(scaled.g);
    const b = scaleByteToElcLevel(scaled.b);

    if (r === 0 && g === 0 && b === 0) {
      await this.invokeHelper('off');
      return;
    }

    await this.invokeHelper(`${r} ${g} ${b}`);
  }

  protected async applyColor(
    r: number,
    g: number,
    b: number,
    brightness: number,
  ): Promise<void> {
    const scaled = scaleRgbByPercent({ r, g, b }, brightness);
    const elcR = scaleByteToElcLevel(scaled.r);
    const elcG = scaleByteToElcLevel(scaled.g);
    const elcB = scaleByteToElcLevel(scaled.b);

    if (elcR === 0 && elcG === 0 && elcB === 0) {
      await this.invokeHelper('off');
      return;
    }

    await this.invokeHelper(`${elcR} ${elcG} ${elcB}`);
  }

  private async ensureHelperDeployed(): Promise<void> {
    if (this.helperReady) {
      return;
    }
    if (this.deployPromise) {
      return this.deployPromise;
    }

    const deploy = this.performEnsureHelperDeployed();
    this.deployPromise = deploy;
    try {
      await deploy;
    } finally {
      if (this.deployPromise === deploy) {
        this.deployPromise = null;
      }
    }
  }

  private async performEnsureHelperDeployed(): Promise<void> {
    if (this.helperReady) {
      return;
    }

    // Fast path: check if helper binary already exists with expected byte size
    const checkCmd =
      `[ -x '${this.helperPath}' ] && [ "$(wc -c < '${this.helperPath}' 2>/dev/null | tr -d ' ')" = '${ELC_LEDJNI_HELPER_SIZE}' ] && echo OK || echo MISSING`;
    const check = await this.adb.shell(checkCmd);
    if (check.stdout.trim() === 'OK') {
      this.helperReady = true;
      return;
    }

    // Verify ARM64 architecture before deploying ARM64 ELF helper
    const archRes = await this.adb.shell('uname -m');
    const arch = archRes.stdout.trim().toLowerCase();
    if (arch && arch !== 'aarch64' && arch !== 'arm64') {
      throw new Error(
        `ELC /dev/ledjni helper requires ARM64 (aarch64), but display reported "${arch}"`,
      );
    }

    this.log(`ElcLedJniController: deploying helper binary to ${this.helperPath}...`);
    const tmpPath = `${this.helperPath}.tmp`;
    const deployCmd =
      `printf '%s' '${ELC_LEDJNI_HELPER_BASE64}' | base64 -d > '${tmpPath}'`
      + ` && chmod 755 '${tmpPath}'`
      + ` && mv '${tmpPath}' '${this.helperPath}'`;

    const deployRes = await this.adb.shell(deployCmd);
    if (deployRes.exitCode !== 0) {
      throw new Error(
        `Failed to deploy /dev/ledjni helper (exit ${deployRes.exitCode}): ${deployRes.stderr.trim() || deployRes.stdout.trim()}`,
      );
    }

    this.helperReady = true;
  }

  private async invokeHelper(args: string): Promise<void> {
    await this.ensureHelperDeployed();

    let result = await this.runHelperCommand(args, this.useSu);

    // If helper vanished (e.g. after reboot cleared /data/local/tmp), re-deploy once and retry
    if (result.exitCode === 126 || result.exitCode === 127) {
      this.helperReady = false;
      await this.ensureHelperDeployed();
      result = await this.runHelperCommand(args, this.useSu);
    }

    // If non-root shell received EACCES (13) opening /dev/ledjni, retry once via `su 0`
    if (result.exitCode === ERRNO_EACCES && !this.useSu) {
      this.log('ElcLedJniController: EACCES as shell user, retrying via su 0...');
      const suResult = await this.runHelperCommand(args, true);
      if (suResult.exitCode === 0) {
        this.useSu = true;
        return;
      }
      result = suResult;
    }

    if (result.exitCode !== 0) {
      throw new Error(
        `ELC /dev/ledjni command "${args}" failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim() || 'check /dev/ledjni availability'}`,
      );
    }
  }

  private runHelperCommand(args: string, asRoot: boolean) {
    const cmd = asRoot
      ? `su 0 '${this.helperPath}' ${args}`
      : `'${this.helperPath}' ${args}`;
    return this.adb.shell(cmd);
  }
}
