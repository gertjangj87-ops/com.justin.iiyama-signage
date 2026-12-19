import type { AdbShellExecutor } from '../adb/AdbClient.js';
import { clampByte, clampPercent, rgbToHex } from '../utils/color.js';
import { BaseLedController, type BaseLedControllerOptions, type LedState } from './LedController.js';

export interface CommandLedConfig {
  cmdOn?: string;
  cmdOff?: string;
  cmdRgb?: string;
}

export interface CommandTemplateValues {
  r: number;
  g: number;
  b: number;
  brightness: number;
}

const VALID_HEX_REGEX = /^[0-9A-F]{6}$/;

/**
 * Validate a user-configured shell template string.
 * Rejects NUL bytes and multi-line control characters.
 */
export function validateCommandTemplate(template: string): string {
  if (typeof template !== 'string') {
    throw new Error('Command template must be a string');
  }
  if (template.includes('\0') || template.includes('\r') || template.includes('\n')) {
    throw new Error('Command template must be a single line without NUL or newline characters');
  }
  const trimmed = template.trim();
  if (!trimmed) {
    throw new Error('Command template must not be empty');
  }
  return trimmed;
}

/**
 * Render an ADB shell command template replacing `{r}`, `{g}`, `{b}`, `{hex}`, and `{brightness}`
 * with strictly clamped, validated values so dynamic color/brightness inputs can never cause
 * command injection.
 *
 * - `{r}`, `{g}`, `{b}` -> clamped integer `0` - `255`
 * - `{hex}` -> uppercase 6-char hex `RRGGBB` (no leading `#` to avoid shell comment truncation)
 * - `{brightness}` -> clamped integer `0` - `100`
 */
export function renderLedCommandTemplate(
  template: string,
  values: CommandTemplateValues,
): string {
  const safeTemplate = validateCommandTemplate(template);

  const r = clampByte(values.r);
  const g = clampByte(values.g);
  const b = clampByte(values.b);
  const brightness = clampPercent(values.brightness);
  const hex = rgbToHex(r, g, b, false);

  if (!VALID_HEX_REGEX.test(hex)) {
    throw new Error(`Rendered hex value "${hex}" failed validation`);
  }

  const replacements: Record<string, string> = {
    '{r}': String(r),
    '{g}': String(g),
    '{b}': String(b),
    '{hex}': hex,
    '{brightness}': String(brightness),
  };

  return safeTemplate.replace(/\{(r|g|b|hex|brightness)\}/g, (token) => replacements[token] ?? token);
}

/**
 * LED backend executing user-configured ADB shell command templates
 * (e.g. `am broadcast`, `service call`, or vendor CLI tools) with strict placeholder sanitization.
 */
export class CommandLedController extends BaseLedController {
  private readonly adb: AdbShellExecutor;
  private readonly cmdOn: string;
  private readonly cmdOff: string;
  private readonly cmdRgb: string;

  constructor(
    adb: AdbShellExecutor,
    config: CommandLedConfig,
    options: BaseLedControllerOptions = {},
  ) {
    super(options);
    this.adb = adb;
    this.cmdOn = (config.cmdOn ?? '').trim();
    this.cmdOff = (config.cmdOff ?? '').trim();
    this.cmdRgb = (config.cmdRgb ?? '').trim();
  }

  protected async applyPower(on: boolean, state: LedState): Promise<void> {
    if (on) {
      if (this.cmdOn) {
        const rendered = renderLedCommandTemplate(this.cmdOn, {
          r: state.r,
          g: state.g,
          b: state.b,
          brightness: state.brightness,
        });
        await this.execCommand(rendered);
        return;
      }
      if (this.cmdRgb) {
        await this.applyColor(state.r, state.g, state.b, state.brightness);
        return;
      }
      throw new Error('Command LED backend has neither cmd_led_on nor cmd_led_rgb configured');
    }

    if (this.cmdOff) {
      const rendered = renderLedCommandTemplate(this.cmdOff, {
        r: 0,
        g: 0,
        b: 0,
        brightness: 0,
      });
      await this.execCommand(rendered);
      return;
    }

    if (this.cmdRgb) {
      const rendered = renderLedCommandTemplate(this.cmdRgb, {
        r: 0,
        g: 0,
        b: 0,
        brightness: 0,
      });
      await this.execCommand(rendered);
      return;
    }

    throw new Error('Command LED backend has neither cmd_led_off nor cmd_led_rgb configured');
  }

  protected async applyColor(
    r: number,
    g: number,
    b: number,
    brightness: number,
  ): Promise<void> {
    if (!this.cmdRgb) {
      throw new Error('Command LED backend is selected, but cmd_led_rgb is not configured');
    }

    const rendered = renderLedCommandTemplate(this.cmdRgb, { r, g, b, brightness });
    await this.execCommand(rendered);
  }

  private async execCommand(command: string): Promise<void> {
    const result = await this.adb.shell(command);
    if (result.exitCode !== 0) {
      throw new Error(
        `LED shell command failed (exit ${result.exitCode}): ${result.stderr.trim() || result.stdout.trim() || 'unknown error'}`,
      );
    }
  }
}
