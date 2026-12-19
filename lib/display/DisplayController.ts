import { shellQuote, type AdbShellExecutor } from '../adb/AdbClient.js';
import { clamp, clampByte, clampUnit } from '../utils/color.js';

export interface VolumeStatus {
  /** Normalized volume between 0.0 and 1.0 */
  level: number;
  /** Raw Android STREAM_MUSIC integer volume index */
  raw: number;
  min: number;
  max: number;
  muted: boolean;
}

export interface DisplayStatusSnapshot {
  screenOn: boolean | null;
  screenBrightness: number | null;
  volume: VolumeStatus | null;
}

export type DisplayOrientation = 'auto' | '0' | '90' | '180' | '270';

export interface DisplayControllerOptions {
  log?: (...args: unknown[]) => void;
}

const VALID_PACKAGE_REGEX = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Validate an Android application package name (e.g. `com.android.chrome`).
 */
export function validatePackageName(packageName: string): string {
  const trimmed = packageName.trim();
  if (!VALID_PACKAGE_REGEX.test(trimmed)) {
    throw new Error(`Invalid Android package name: "${packageName}"`);
  }
  return trimmed;
}

/**
 * Validate an HTTP(S) URL for `android.intent.action.VIEW`.
 */
export function validateOpenUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\0\r\n]/.test(trimmed)) {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL syntax: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme "${parsed.protocol}": only http:// and https:// are allowed`);
  }
  return parsed.toString();
}

/**
 * Parse screen power state from `dumpsys power` output.
 * Returns `true` when awake/on, `false` when asleep/off/dozing, or `null` if unknown.
 */
export function parseScreenPowerOutput(output: string): boolean | null {
  const wakeMatch = output.match(/mWakefulness\s*=\s*([A-Za-z]+)/i);
  if (wakeMatch && wakeMatch[1]) {
    const state = wakeMatch[1].toLowerCase();
    if (state === 'awake') {
      return true;
    }
    if (state === 'asleep' || state === 'dozing' || state === 'dreaming') {
      return false;
    }
  }

  const displayPowerMatch = output.match(/Display Power:\s*state\s*=\s*([A-Za-z_]+)/i);
  if (displayPowerMatch && displayPowerMatch[1]) {
    const state = displayPowerMatch[1].toUpperCase();
    if (state === 'ON') {
      return true;
    }
    if (state === 'OFF' || state === 'DOZE' || state === 'DOZE_SUSPEND') {
      return false;
    }
  }

  return null;
}

/**
 * Parse Android `cmd media_session volume --stream 3 --get` output.
 * Example line: `[v] volume is 8 in range [0..15]`
 */
export function parseMediaSessionVolumeOutput(
  output: string,
): { raw: number; min: number; max: number } | null {
  const match = output.match(/volume\s+is\s+(-?\d+)\s+in\s+range\s+\[(-?\d+)\.\.(-?\d+)\]/i);
  if (!match) {
    return null;
  }
  const raw = Number.parseInt(match[1], 10);
  const min = Number.parseInt(match[2], 10);
  const max = Number.parseInt(match[3], 10);
  if (!Number.isFinite(raw) || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    return null;
  }
  return { raw, min, max };
}

/**
 * Parse Android `dumpsys audio` `STREAM_MUSIC` section for mute state and fallback volume bounds.
 */
export function parseDumpsysAudioMusicSection(output: string): {
  muted?: boolean;
  min?: number;
  max?: number;
  raw?: number;
} {
  const sectionMatch = output.match(/-\s*STREAM_MUSIC:[\s\S]*?(?=\n-\s*STREAM_|$)/);
  const section = sectionMatch ? sectionMatch[0] : output;

  const mutedMatch = section.match(/Muted:\s*(true|false)/i);
  const minMatch = section.match(/Min:\s*(-?\d+)/i);
  const maxMatch = section.match(/Max:\s*(-?\d+)/i);
  const currentMatch = section.match(/Current:\s*[^:\n]+:\s*(\d+)/i);

  return {
    muted: mutedMatch ? mutedMatch[1].toLowerCase() === 'true' : undefined,
    min: minMatch ? Number.parseInt(minMatch[1], 10) : undefined,
    max: maxMatch ? Number.parseInt(maxMatch[1], 10) : undefined,
    raw: currentMatch ? Number.parseInt(currentMatch[1], 10) : undefined,
  };
}

/**
 * Parse an ambient light reading (lux) from `dumpsys sensorservice` snippet lines.
 * Requires explicit `lux`/`lx` units or `values=[...]` / `last=...` syntax so timestamps
 * and event indices are never misparsed as illuminance values.
 */
export function parseLuminanceOutput(output: string): number | null {
  const unitMatch = output.match(/(\d+(?:\.\d+)?)\s*(?:lux|lx)\b/i);
  const explicitMatch =
    unitMatch
    ?? output.match(/(?:values\s*=\s*\[|last\s*=\s*)(\d+(?:\.\d+)?)/i);

  if (explicitMatch && explicitMatch[1]) {
    const parsed = Number.parseFloat(explicitMatch[1]);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 200000) {
      return Math.round(parsed);
    }
  }

  return null;
}

/**
 * Controls display power, brightness, audio, apps, system reboot, screenshots,
 * and optional hardware sensors on an iiyama Android 14 display over ADB.
 *
 * Intentionally decoupled from future companion HTTP integrations (e.g. Fully Kiosk / WallPanel
 * `CompanionApiClient` for webcam snapshots or motion detection).
 */
export class DisplayController {
  private readonly adb: AdbShellExecutor;
  private readonly log: (...args: unknown[]) => void;

  private volumeMin = 0;
  private volumeMax = 15;
  private volumeRangeInitialized = false;
  private lastUnmutedRawVolume: number | null = null;

  constructor(adb: AdbShellExecutor, options: DisplayControllerOptions = {}) {
    this.adb = adb;
    this.log = options.log ?? (() => undefined);
  }

  /**
   * Turn the display on (KEYCODE_WAKEUP = 224) or standby (KEYCODE_SLEEP = 223).
   */
  public async setScreenPower(on: boolean): Promise<void> {
    const keycode = on ? 224 : 223;
    const res = await this.adb.shell(`input keyevent ${keycode}`);
    if (res.exitCode !== 0) {
      throw new Error(`Failed to set screen power (${on ? 'ON' : 'OFF'}): ${res.stderr.trim()}`);
    }
  }

  /**
   * Query screen wakefulness state from `dumpsys power`.
   */
  public async getScreenPower(): Promise<boolean | null> {
    const res = await this.adb.shell(
      "dumpsys power | grep -iE 'mWakefulness=|Display Power: state=' || true",
    );
    return parseScreenPowerOutput(res.stdout);
  }

  /**
   * Set Android screen brightness (`0.0` - `1.0` mapped to `0` - `255`).
   */
  public async setScreenBrightness(level: number): Promise<void> {
    const normalized = clampUnit(level);
    const value = clampByte(normalized * 255);
    const res = await this.adb.shell(
      `settings put system screen_brightness_mode 0 && settings put system screen_brightness ${value}`,
    );
    if (res.exitCode !== 0) {
      throw new Error(`Failed to set screen brightness (${value}): ${res.stderr.trim()}`);
    }
  }

  /**
   * Read Android screen brightness (`0` - `255`) normalized to `0.0` - `1.0`.
   */
  public async getScreenBrightness(): Promise<number | null> {
    const res = await this.adb.shell('settings get system screen_brightness');
    const raw = Number.parseInt(res.stdout.trim(), 10);
    if (!Number.isFinite(raw) || raw < 0 || raw > 255) {
      return null;
    }
    return Math.round((raw / 255) * 100) / 100;
  }

  /**
   * Read Android `STREAM_MUSIC` (stream 3) volume level, bounds, and mute status.
   */
  public async getVolumeStatus(): Promise<VolumeStatus | null> {
    const mediaRes = await this.adb.shell('cmd media_session volume --stream 3 --get 2>&1 || true');
    let parsed = parseMediaSessionVolumeOutput(mediaRes.stdout);

    const audioRes = await this.adb.shell("dumpsys audio | grep -A 8 -E '^- STREAM_MUSIC:' || true");
    const audioInfo = parseDumpsysAudioMusicSection(audioRes.stdout);

    if (!parsed && audioInfo.raw !== undefined && audioInfo.min !== undefined && audioInfo.max !== undefined && audioInfo.max > audioInfo.min) {
      parsed = { raw: audioInfo.raw, min: audioInfo.min, max: audioInfo.max };
    }

    if (!parsed) {
      return null;
    }

    this.volumeMin = parsed.min;
    this.volumeMax = parsed.max;
    this.volumeRangeInitialized = true;

    const span = parsed.max - parsed.min;
    const level = clampUnit((parsed.raw - parsed.min) / span);
    const muted = audioInfo.muted === true || parsed.raw <= parsed.min;

    if (!muted && parsed.raw > parsed.min) {
      this.lastUnmutedRawVolume = parsed.raw;
    }

    return {
      level: Math.round(level * 100) / 100,
      raw: parsed.raw,
      min: parsed.min,
      max: parsed.max,
      muted,
    };
  }

  /**
   * Set Android `STREAM_MUSIC` volume (`0.0` - `1.0` mapped to the device's min..max range).
   */
  public async setVolume(level: number): Promise<void> {
    const normalized = clampUnit(level);
    if (!this.volumeRangeInitialized) {
      await this.getVolumeStatus().catch(() => undefined);
    }

    const raw = Math.round(
      clamp(
        this.volumeMin + normalized * (this.volumeMax - this.volumeMin),
        this.volumeMin,
        this.volumeMax,
      ),
    );

    if (raw > this.volumeMin) {
      this.lastUnmutedRawVolume = raw;
    }

    await this.setRawMusicVolume(raw);
  }

  /**
   * Step Android `STREAM_MUSIC` volume up (`+1`) or down (`-1`) by one native hardware increment.
   * Uses `cmd media_session volume --stream 3 --adj raise|lower` with deterministic fallback.
   */
  public async stepVolume(delta: 1 | -1): Promise<VolumeStatus | null> {
    const adj = delta > 0 ? 'raise' : 'lower';
    const res = await this.adb.shell(`cmd media_session volume --stream 3 --adj ${adj} 2>&1`);
    const combined = `${res.stdout}\n${res.stderr}`.trim();

    if (res.exitCode !== 0 || /error:|usage:|unknown option/i.test(combined)) {
      const current = await this.getVolumeStatus();
      if (!current) {
        throw new Error(`Failed to adjust STREAM_MUSIC volume (${adj}): ${combined || 'unknown error'}`);
      }
      if (delta > 0 && current.muted) {
        const audioRes = await this.adb.shell("dumpsys audio | grep -A 4 -E '^- STREAM_MUSIC:' || true");
        const audioInfo = parseDumpsysAudioMusicSection(audioRes.stdout);
        if (audioInfo.muted === true) {
          await this.adb.shell('input keyevent 164').catch(() => undefined);
        }
      }
      const nextRaw = Math.round(clamp(current.raw + delta, current.min, current.max));
      await this.setRawMusicVolume(nextRaw);
    }

    const updated = await this.getVolumeStatus().catch(() => null);
    if (updated && !updated.muted && updated.raw > updated.min) {
      this.lastUnmutedRawVolume = updated.raw;
    }
    return updated;
  }

  /**
   * Mute or unmute `STREAM_MUSIC` deterministically.
   */
  public async setMute(muted: boolean): Promise<void> {
    const current = await this.getVolumeStatus().catch(() => null);

    if (muted) {
      if (current && current.raw > current.min) {
        this.lastUnmutedRawVolume = current.raw;
      }
      await this.setRawMusicVolume(this.volumeMin);
      return;
    }

    // Check if Android audio stream itself has the hardware mute flag set
    const audioRes = await this.adb.shell("dumpsys audio | grep -A 4 -E '^- STREAM_MUSIC:' || true");
    const audioInfo = parseDumpsysAudioMusicSection(audioRes.stdout);
    if (audioInfo.muted === true) {
      await this.adb.shell('input keyevent 164').catch(() => undefined);
    }

    const fallbackHalf = Math.max(
      this.volumeMin + 1,
      Math.round((this.volumeMin + this.volumeMax) / 2),
    );
    const targetRaw =
      this.lastUnmutedRawVolume !== null && this.lastUnmutedRawVolume > this.volumeMin
        ? this.lastUnmutedRawVolume
        : fallbackHalf;

    await this.setRawMusicVolume(targetRaw);
  }

  /**
   * Poll display power, screen brightness, and media volume in sequence.
   */
  public async pollDisplayStatus(): Promise<DisplayStatusSnapshot> {
    const [screenOn, screenBrightness, volume] = [
      await this.getScreenPower().catch((err: unknown) => {
        this.log('Poll screen power failed:', err);
        return null;
      }),
      await this.getScreenBrightness().catch((err: unknown) => {
        this.log('Poll screen brightness failed:', err);
        return null;
      }),
      await this.getVolumeStatus().catch((err: unknown) => {
        this.log('Poll volume status failed:', err);
        return null;
      }),
    ];

    return {
      screenOn,
      screenBrightness,
      volume,
    };
  }

  /**
   * Launch an Android application by package name.
   */
  public async launchApp(packageName: string): Promise<void> {
    const pkg = validatePackageName(packageName);
    const quotedPkg = shellQuote(pkg);

    // Resolve default launcher component cleanly first; fall back to monkey if needed
    const resolved = await this.adb.shell(
      `cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${quotedPkg} 2>/dev/null | tail -n 1`,
    );
    const component = resolved.stdout.trim();

    if (component && component.includes('/') && !component.startsWith('No activity')) {
      const startRes = await this.adb.shell(`am start -n ${shellQuote(component)}`);
      if (startRes.exitCode === 0) {
        return;
      }
    }

    const monkeyRes = await this.adb.shell(
      `monkey -p ${quotedPkg} -c android.intent.category.LAUNCHER 1`,
    );
    if (monkeyRes.exitCode !== 0 || monkeyRes.stdout.includes('No activities found')) {
      throw new Error(
        `Could not launch app "${pkg}": ${monkeyRes.stderr.trim() || monkeyRes.stdout.trim()}`,
      );
    }
  }

  /**
   * Open an HTTP(S) URL on the display via Android VIEW intent.
   */
  public async openUrl(url: string): Promise<void> {
    const safeUrl = validateOpenUrl(url);
    const res = await this.adb.shell(
      `am start -a android.intent.action.VIEW -d ${shellQuote(safeUrl)}`,
    );
    if (res.exitCode !== 0) {
      throw new Error(`Failed to open URL "${safeUrl}": ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  /**
   * Force-stop and relaunch an Android application.
   */
  public async restartApp(packageName: string): Promise<void> {
    const pkg = validatePackageName(packageName);
    const stopRes = await this.adb.shell(`am force-stop ${shellQuote(pkg)}`);
    if (stopRes.exitCode !== 0) {
      throw new Error(`Failed to force-stop "${pkg}": ${stopRes.stderr.trim()}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 350);
    });
    await this.launchApp(pkg);
  }

  /**
   * Reboot the Android display.
   */
  public async reboot(): Promise<void> {
    await this.adb.reboot();
  }

  /**
   * Send a validated Android keyevent code (0 - 400), e.g. Home (3), Back (4), Play/Pause (85).
   */
  public async sendKeyEvent(keycode: number): Promise<void> {
    const code = Math.trunc(Number(keycode));
    if (!Number.isFinite(code) || code < 0 || code > 400) {
      throw new Error(`Invalid Android keycode: ${keycode} (must be 0 - 400)`);
    }
    const res = await this.adb.shell(`input keyevent ${code}`);
    if (res.exitCode !== 0) {
      throw new Error(`Failed to send keyevent ${code}: ${res.stderr.trim() || res.stdout.trim()}`);
    }
  }

  /**
   * Set display rotation via Android system settings:
   * - `'auto'`: enable accelerometer auto-rotation (`accelerometer_rotation = 1`)
   * - `'0' | '90' | '180' | '270'`: lock orientation (`accelerometer_rotation = 0`, `user_rotation = 0..3`)
   */
  public async setOrientation(orientation: DisplayOrientation): Promise<void> {
    if (orientation === 'auto') {
      const res = await this.adb.shell('settings put system accelerometer_rotation 1');
      if (res.exitCode !== 0) {
        throw new Error(`Failed to enable auto-rotation: ${res.stderr.trim() || res.stdout.trim()}`);
      }
      return;
    }

    const rotationMap: Record<Exclude<DisplayOrientation, 'auto'>, number> = {
      '0': 0,
      '90': 1,
      '180': 2,
      '270': 3,
    };
    const userRotation = rotationMap[orientation];
    if (userRotation === undefined) {
      throw new Error(`Invalid display orientation: "${String(orientation)}"`);
    }

    const res = await this.adb.shell(
      `settings put system accelerometer_rotation 0 && settings put system user_rotation ${userRotation}`,
    );
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to set orientation to ${orientation} deg: ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
  }

  /**
   * Set Android screen standby timeout (`screen_off_timeout`).
   * Pass `0` for never/stay awake (`2147483647` ms), or `15` - `86400` seconds.
   */
  public async setScreenTimeout(seconds: number): Promise<void> {
    const secs = Math.round(Number(seconds));
    if (!Number.isFinite(secs) || secs < 0 || secs > 86400) {
      throw new Error(`Invalid screen timeout: ${seconds} (must be 0 for never, or 15 - 86400 seconds)`);
    }

    const timeoutMs = secs === 0 ? 2147483647 : Math.max(15, secs) * 1000;
    const res = await this.adb.shell(`settings put system screen_off_timeout ${timeoutMs}`);
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to set screen timeout (${secs}s): ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
  }

  /**
   * Capture a PNG screenshot on-demand via `screencap -p`.
   * Never poll this continuously; invoke only on-demand (e.g. Flow card or Homey Image fetch).
   */
  public async takeScreenshot(timeoutMs = 20000): Promise<Buffer> {
    const pngBuffer = await this.adb.shellRaw('screencap -p', timeoutMs);
    if (pngBuffer.byteLength < PNG_MAGIC.byteLength || !pngBuffer.subarray(0, 8).equals(PNG_MAGIC)) {
      throw new Error(
        `Invalid PNG data received from screencap -p (${pngBuffer.byteLength} bytes)`,
      );
    }
    return pngBuffer;
  }

  /**
   * Attempt to read CPU / SoC temperature (°C) from `/sys/class/thermal/thermal_zone*`.
   * Returns `null` if no readable or plausible thermal zone is available.
   */
  public async readTemperature(): Promise<number | null> {
    const res = await this.adb.shell(
      'for z in /sys/class/thermal/thermal_zone*; do '
      + 'if [ -r "$z/temp" ]; then '
      + 't=$(cat "$z/type" 2>/dev/null || echo unknown); '
      + 'v=$(cat "$z/temp" 2>/dev/null || true); '
      + 'echo "$t:$v"; '
      + 'fi; done',
    );

    const lines = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    let fallbackTemp: number | null = null;

    for (const line of lines) {
      const idx = line.lastIndexOf(':');
      if (idx === -1) {
        continue;
      }
      const zoneType = line.slice(0, idx).toLowerCase();
      const rawVal = Number.parseFloat(line.slice(idx + 1).trim());
      if (!Number.isFinite(rawVal) || rawVal <= 0) {
        continue;
      }

      // Linux thermal zones typically report millidegrees Celsius (e.g. 42500 -> 42.5°C)
      const celsius = rawVal > 200 ? rawVal / 1000 : rawVal;
      if (celsius < -20 || celsius > 130) {
        continue;
      }
      const rounded = Math.round(celsius * 10) / 10;

      if (zoneType.includes('cpu') || zoneType.includes('soc') || zoneType.includes('tsens')) {
        return rounded;
      }
      if (fallbackTemp === null) {
        fallbackTemp = rounded;
      }
    }

    return fallbackTemp;
  }

  /**
   * Attempt to read ambient light level (lux) if the display exposes a light sensor.
   * Returns `null` if unavailable or unsupported.
   */
  public async readLuminance(): Promise<number | null> {
    // Try sysfs IIO illuminance nodes first (fast and low overhead)
    const sysfsRes = await this.adb.shell(
      'cat /sys/bus/iio/devices/iio:device*/in_illuminance_input 2>/dev/null | head -n 1 || true',
    );
    const sysfsVal = Number.parseFloat(sysfsRes.stdout.trim());
    if (Number.isFinite(sysfsVal) && sysfsVal >= 0 && sysfsVal <= 200000) {
      return Math.round(sysfsVal);
    }

    // Fallback: inspect recent light sensor event in `dumpsys sensorservice`
    const dumpRes = await this.adb.shell(
      "dumpsys sensorservice | grep -iE -A 3 'light|als' | grep -iE 'last\\s*=|\\[[0-9.]+\\]|values=|lux|lx' | head -n 3 || true",
    );
    return parseLuminanceOutput(dumpRes.stdout);
  }

  private async setRawMusicVolume(raw: number): Promise<void> {
    const safeRaw = Math.round(clamp(raw, this.volumeMin, this.volumeMax));
    const res = await this.adb.shell(`cmd media_session volume --stream 3 --set ${safeRaw}`);
    if (res.exitCode !== 0) {
      throw new Error(
        `Failed to set STREAM_MUSIC volume to ${safeRaw}: ${res.stderr.trim() || res.stdout.trim()}`,
      );
    }
  }
}
