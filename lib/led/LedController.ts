import { clamp, clampByte, clampPercent, rgbToHex } from '../utils/color.js';

export type LedBackendType = 'dryrun' | 'elc_ledjni' | 'sysfs' | 'command';
export type LedEffectType = 'solid' | 'blink' | 'pulse';

export interface LedState {
  on: boolean;
  /** Red channel 0 - 255 */
  r: number;
  /** Green channel 0 - 255 */
  g: number;
  /** Blue channel 0 - 255 */
  b: number;
  /** Brightness percentage 0 - 100 */
  brightness: number;
  /** Currently active effect */
  effect: LedEffectType;
}

export interface LedEffectOptions {
  r?: number;
  g?: number;
  b?: number;
  brightness?: number;
  /** Effect cycle/step speed in milliseconds. */
  speedMs?: number;
}

export interface LedController {
  setPower(on: boolean): Promise<void>;
  setColor(r: number, g: number, b: number, brightness: number): Promise<void>;
  setEffect(effect: LedEffectType, options?: LedEffectOptions): Promise<void>;
  notify(r: number, g: number, b: number, count: number, durationMs: number): Promise<void>;
  stopEffect(): Promise<void>;
  getState(): LedState;
  destroy(): Promise<void>;
}

export interface BaseLedControllerOptions {
  initialState?: Partial<LedState>;
  log?: (...args: unknown[]) => void;
}

interface EffectSnapshot {
  state: LedState;
  effectOptions?: LedEffectOptions;
}

const MIN_BLINK_SPEED_MS = 150;
const MAX_BLINK_SPEED_MS = 5000;
const DEFAULT_BLINK_SPEED_MS = 500;

const MIN_PULSE_CYCLE_MS = 800;
const MAX_PULSE_CYCLE_MS = 10000;
const DEFAULT_PULSE_CYCLE_MS = 2400;
const PULSE_STEPS = 8;

const MIN_NOTIFY_COUNT = 1;
const MAX_NOTIFY_COUNT = 20;
const MIN_NOTIFY_DURATION_MS = 100;
const MAX_NOTIFY_DURATION_MS = 5000;

/**
 * Abstract base implementation of `LedController` providing:
 * - Strict RGB (0-255) and brightness (0-100) validation/clamping
 * - Software-driven `solid`, `blink`, and `pulse` effects with sequential non-overlapping timers
 * - `notify()` flash sequence that cleanly restores previous power/color/brightness/effect state
 * - Clean teardown of active timers in `stopEffect()` and `destroy()`
 */
export abstract class BaseLedController implements LedController {
  protected readonly log: (...args: unknown[]) => void;
  protected state: LedState;
  private lastNonZeroBrightness: number;

  private activeEffectOptions: LedEffectOptions | undefined;
  private preNotifySnapshot: EffectSnapshot | null = null;
  private operationToken = 0;
  private activeTimer: ReturnType<typeof setTimeout> | null = null;
  private activeTimerResolve: (() => void) | null = null;
  private destroyed = false;

  constructor(options: BaseLedControllerOptions = {}) {
    this.log = options.log ?? (() => undefined);
    this.state = {
      on: options.initialState?.on ?? false,
      r: clampByte(options.initialState?.r ?? 255),
      g: clampByte(options.initialState?.g ?? 255),
      b: clampByte(options.initialState?.b ?? 255),
      brightness: clampPercent(options.initialState?.brightness ?? 100),
      effect: options.initialState?.effect ?? 'solid',
    };
    this.lastNonZeroBrightness = this.state.brightness > 0 ? this.state.brightness : 100;
  }

  public getState(): LedState {
    return { ...this.state };
  }

  public async setPower(on: boolean): Promise<void> {
    this.assertNotDestroyed();
    const powerOn = Boolean(on);

    this.cancelActiveLoop(true);
    this.state.on = powerOn;
    this.state.effect = 'solid';
    this.activeEffectOptions = undefined;

    // Restore last non-zero brightness when turning back on after dimming to 0
    if (powerOn && this.state.brightness <= 0) {
      this.state.brightness = this.lastNonZeroBrightness > 0 ? this.lastNonZeroBrightness : 100;
    }

    await this.applyPower(powerOn, this.getState());
  }

  public async setColor(r: number, g: number, b: number, brightness: number): Promise<void> {
    this.assertNotDestroyed();

    const safeR = clampByte(r);
    const safeG = clampByte(g);
    const safeB = clampByte(b);
    const safeBrightness = clampPercent(brightness);

    this.cancelActiveLoop(true);

    this.state.r = safeR;
    this.state.g = safeG;
    this.state.b = safeB;
    this.state.brightness = safeBrightness;
    this.state.effect = 'solid';
    this.activeEffectOptions = undefined;

    if (safeBrightness > 0) {
      this.lastNonZeroBrightness = safeBrightness;
    }

    if (safeBrightness <= 0) {
      this.state.on = false;
      await this.applyPower(false, this.getState());
      return;
    }

    this.state.on = true;
    await this.applyColor(safeR, safeG, safeB, safeBrightness);
  }

  public async setEffect(effect: LedEffectType, options: LedEffectOptions = {}): Promise<void> {
    this.assertNotDestroyed();

    if (effect !== 'solid' && effect !== 'blink' && effect !== 'pulse') {
      throw new Error(`Unsupported LED effect: "${String(effect)}"`);
    }

    const safeR = options.r !== undefined ? clampByte(options.r) : this.state.r;
    const safeG = options.g !== undefined ? clampByte(options.g) : this.state.g;
    const safeB = options.b !== undefined ? clampByte(options.b) : this.state.b;
    const safeBrightness = options.brightness !== undefined
      ? clampPercent(options.brightness)
      : (this.state.brightness > 0 ? this.state.brightness : 100);

    this.cancelActiveLoop(true);

    this.state.r = safeR;
    this.state.g = safeG;
    this.state.b = safeB;
    this.state.brightness = safeBrightness;
    this.state.on = safeBrightness > 0;
    this.state.effect = effect;
    if (safeBrightness > 0) {
      this.lastNonZeroBrightness = safeBrightness;
    }
    this.activeEffectOptions = {
      r: safeR,
      g: safeG,
      b: safeB,
      brightness: safeBrightness,
      speedMs: options.speedMs,
    };

    if (safeBrightness <= 0) {
      await this.applyPower(false, this.getState());
      return;
    }

    if (effect === 'solid') {
      await this.applyColor(safeR, safeG, safeB, safeBrightness);
      return;
    }

    const token = this.operationToken;
    if (effect === 'blink') {
      const intervalMs = Math.round(
        clamp(options.speedMs ?? DEFAULT_BLINK_SPEED_MS, MIN_BLINK_SPEED_MS, MAX_BLINK_SPEED_MS),
      );
      await this.applyColor(safeR, safeG, safeB, safeBrightness);
      void this.runBlinkLoop(token, safeR, safeG, safeB, safeBrightness, intervalMs);
      return;
    }

    // Pulse effect
    const cycleMs = Math.round(
      clamp(options.speedMs ?? DEFAULT_PULSE_CYCLE_MS, MIN_PULSE_CYCLE_MS, MAX_PULSE_CYCLE_MS),
    );
    await this.applyColor(safeR, safeG, safeB, safeBrightness);
    void this.runPulseLoop(token, safeR, safeG, safeB, safeBrightness, cycleMs);
  }

  public async notify(
    r: number,
    g: number,
    b: number,
    count: number,
    durationMs: number,
  ): Promise<void> {
    this.assertNotDestroyed();

    const safeR = clampByte(r);
    const safeG = clampByte(g);
    const safeB = clampByte(b);
    const safeCount = Math.round(clamp(count, MIN_NOTIFY_COUNT, MAX_NOTIFY_COUNT));
    const safeDurationMs = Math.round(clamp(durationMs, MIN_NOTIFY_DURATION_MS, MAX_NOTIFY_DURATION_MS));

    // Preserve the original baseline state if another notification was already running
    if (!this.preNotifySnapshot) {
      this.preNotifySnapshot = {
        state: this.getState(),
        effectOptions: this.activeEffectOptions ? { ...this.activeEffectOptions } : undefined,
      };
    }

    // Cancel running effect / previous notify without discarding baseline snapshot
    this.cancelActiveLoop(false);
    const token = this.operationToken;

    this.log(
      `LED notify: #${rgbToHex(safeR, safeG, safeB)} x${safeCount} (${safeDurationMs}ms)`,
    );

    for (let i = 0; i < safeCount; i += 1) {
      if (!this.isTokenActive(token)) {
        return;
      }

      await this.applyColor(safeR, safeG, safeB, 100);
      await this.sleep(safeDurationMs, token);

      if (!this.isTokenActive(token)) {
        return;
      }

      await this.applyPower(false, {
        ...this.state,
        on: false,
      });

      if (i < safeCount - 1) {
        await this.sleep(safeDurationMs, token);
      } else {
        // Brief pause before restoring previous state so the final flash is clearly visible
        await this.sleep(Math.min(safeDurationMs, 250), token);
      }
    }

    if (!this.isTokenActive(token)) {
      return;
    }

    const snapshot = this.preNotifySnapshot;
    this.preNotifySnapshot = null;

    if (snapshot) {
      await this.restoreSnapshot(snapshot);
    }
  }

  public async stopEffect(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const notifySnapshot = this.preNotifySnapshot;
    const wasDynamic = this.state.effect !== 'solid' || notifySnapshot !== null;
    this.cancelActiveLoop(true);
    if (notifySnapshot) {
      this.state = { ...notifySnapshot.state };
    }
    this.state.effect = 'solid';
    this.activeEffectOptions = undefined;

    if (wasDynamic) {
      if (this.state.on && this.state.brightness > 0) {
        await this.applyColor(this.state.r, this.state.g, this.state.b, this.state.brightness);
      } else {
        await this.applyPower(false, this.getState());
      }
    }
  }

  public async destroy(): Promise<void> {
    this.destroyed = true;
    this.cancelActiveLoop(true);
  }

  /**
   * Backend hook to apply LED power state (on/off).
   */
  protected abstract applyPower(on: boolean, state: LedState): Promise<void>;

  /**
   * Backend hook to apply validated RGB (0-255) and brightness (0-100).
   */
  protected abstract applyColor(
    r: number,
    g: number,
    b: number,
    brightness: number,
  ): Promise<void>;

  private async runBlinkLoop(
    token: number,
    r: number,
    g: number,
    b: number,
    brightness: number,
    intervalMs: number,
  ): Promise<void> {
    let lit = true; // First lit frame was already written in setEffect()

    while (this.isTokenActive(token)) {
      await this.sleep(intervalMs, token);
      if (!this.isTokenActive(token)) {
        return;
      }

      lit = !lit;
      try {
        if (lit) {
          await this.applyColor(r, g, b, brightness);
        } else {
          await this.applyPower(false, { ...this.state, on: false });
        }
      } catch (err) {
        this.log('LED blink step failed:', err);
      }
    }
  }

  private async runPulseLoop(
    token: number,
    r: number,
    g: number,
    b: number,
    maxBrightness: number,
    cycleMs: number,
  ): Promise<void> {
    const stepDelayMs = Math.max(200, Math.round(cycleMs / PULSE_STEPS));
    const minBrightness = Math.max(5, Math.round(maxBrightness * 0.15));
    let step = 1;

    while (this.isTokenActive(token)) {
      await this.sleep(stepDelayMs, token);
      if (!this.isTokenActive(token)) {
        return;
      }

      // Smooth cosine wave oscillating between maxBrightness and minBrightness
      const phase = (step / PULSE_STEPS) * Math.PI * 2;
      const factor = 0.5 * (1 + Math.cos(phase));
      const level = clampPercent(minBrightness + (maxBrightness - minBrightness) * factor);
      step = (step + 1) % PULSE_STEPS;

      try {
        await this.applyColor(r, g, b, level);
      } catch (err) {
        this.log('LED pulse step failed:', err);
      }
    }
  }

  private async restoreSnapshot(snapshot: EffectSnapshot): Promise<void> {
    const { state, effectOptions } = snapshot;
    this.state = { ...state };
    this.activeEffectOptions = effectOptions ? { ...effectOptions } : undefined;

    if (!state.on || state.brightness <= 0) {
      await this.applyPower(false, this.getState());
      return;
    }

    if (state.effect === 'blink' || state.effect === 'pulse') {
      await this.setEffect(state.effect, {
        r: state.r,
        g: state.g,
        b: state.b,
        brightness: state.brightness,
        speedMs: effectOptions?.speedMs,
      });
      return;
    }

    await this.applyColor(state.r, state.g, state.b, state.brightness);
  }

  private cancelActiveLoop(clearNotifySnapshot: boolean): void {
    this.operationToken += 1;
    if (clearNotifySnapshot) {
      this.preNotifySnapshot = null;
    }
    if (this.activeTimer !== null) {
      clearTimeout(this.activeTimer);
      this.activeTimer = null;
    }
    if (this.activeTimerResolve !== null) {
      const resolve = this.activeTimerResolve;
      this.activeTimerResolve = null;
      resolve();
    }
  }

  private isTokenActive(token: number): boolean {
    return !this.destroyed && this.operationToken === token;
  }

  private sleep(ms: number, token: number): Promise<void> {
    if (!this.isTokenActive(token)) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      this.activeTimerResolve = resolve;
      this.activeTimer = setTimeout(() => {
        this.activeTimer = null;
        this.activeTimerResolve = null;
        resolve();
      }, ms);
    });
  }

  private assertNotDestroyed(): void {
    if (this.destroyed) {
      throw new Error('LedController has been destroyed');
    }
  }
}
