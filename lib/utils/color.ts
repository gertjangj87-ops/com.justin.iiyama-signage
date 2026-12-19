export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface HsvColor {
  hue: number;
  saturation: number;
  value: number;
}

/**
 * Clamp a numeric value into [min, max]. Non-finite values default to min.
 */
export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  if (value < min) {
    return min;
  }
  if (value > max) {
    return max;
  }
  return value;
}

/**
 * Clamp and round a channel value to an integer in [0, 255].
 */
export function clampByte(value: number): number {
  return Math.round(clamp(value, 0, 255));
}

/**
 * Clamp a normalized value into [0, 1].
 */
export function clampUnit(value: number): number {
  return clamp(value, 0, 1);
}

/**
 * Clamp and round a percentage value to an integer in [0, 100].
 */
export function clampPercent(value: number): number {
  return Math.round(clamp(value, 0, 100));
}

/**
 * Convert Homey HSV values (hue, saturation, value each in 0.0 - 1.0)
 * into 8-bit RGB channels (0 - 255).
 */
export function hsvToRgb(hue: number, saturation: number, value = 1): RgbColor {
  const hUnit = clampUnit(hue);
  const s = clampUnit(saturation);
  const v = clampUnit(value);

  // Treat hue 1.0 identically to 0.0 (full circle back to red)
  const h = (hUnit >= 1 ? 0 : hUnit) * 6;
  const sector = Math.floor(h);
  const fraction = h - sector;

  const p = v * (1 - s);
  const q = v * (1 - s * fraction);
  const t = v * (1 - s * (1 - fraction));

  let rFloat = 0;
  let gFloat = 0;
  let bFloat = 0;

  switch (sector % 6) {
    case 0:
      rFloat = v;
      gFloat = t;
      bFloat = p;
      break;
    case 1:
      rFloat = q;
      gFloat = v;
      bFloat = p;
      break;
    case 2:
      rFloat = p;
      gFloat = v;
      bFloat = t;
      break;
    case 3:
      rFloat = p;
      gFloat = q;
      bFloat = v;
      break;
    case 4:
      rFloat = t;
      gFloat = p;
      bFloat = v;
      break;
    case 5:
      rFloat = v;
      gFloat = p;
      bFloat = q;
      break;
    default:
      break;
  }

  return {
    r: clampByte(rFloat * 255),
    g: clampByte(gFloat * 255),
    b: clampByte(bFloat * 255),
  };
}

/**
 * Convert 8-bit RGB (0 - 255) into normalized HSV (0.0 - 1.0).
 */
export function rgbToHsv(r: number, g: number, b: number): HsvColor {
  const rn = clampByte(r) / 255;
  const gn = clampByte(g) / 255;
  const bn = clampByte(b) / 255;

  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;

  let hue = 0;
  if (delta > 0) {
    if (max === rn) {
      hue = ((gn - bn) / delta) % 6;
    } else if (max === gn) {
      hue = (bn - rn) / delta + 2;
    } else {
      hue = (rn - gn) / delta + 4;
    }
    hue /= 6;
    if (hue < 0) {
      hue += 1;
    }
  }

  const saturation = max === 0 ? 0 : delta / max;
  const value = max;

  return {
    hue: clampUnit(hue),
    saturation: clampUnit(saturation),
    value: clampUnit(value),
  };
}

/**
 * Convert 8-bit RGB channels (0 - 255) to an uppercase hexadecimal string.
 * Returns `RRGGBB` by default, or `#RRGGBB` when `includeHash` is true.
 */
export function rgbToHex(r: number, g: number, b: number, includeHash = false): string {
  const toHexByte = (n: number): string => clampByte(n).toString(16).padStart(2, '0').toUpperCase();
  const hex = `${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
  return includeHash ? `#${hex}` : hex;
}

/**
 * Parse a hex color string (`#RRGGBB`, `RRGGBB`, `#RGB`, or `RGB`) into RGB (0 - 255).
 * Throws an Error if the input is not a valid hex color.
 */
export function hexToRgb(input: string): RgbColor {
  if (typeof input !== 'string') {
    throw new Error('Hex color must be a string');
  }

  const trimmed = input.trim();
  const normalized = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;

  if (/^[0-9a-fA-F]{3}$/.test(normalized)) {
    const r = parseInt(normalized[0] + normalized[0], 16);
    const g = parseInt(normalized[1] + normalized[1], 16);
    const b = parseInt(normalized[2] + normalized[2], 16);
    return { r, g, b };
  }

  if (/^[0-9a-fA-F]{6}$/.test(normalized)) {
    const r = parseInt(normalized.slice(0, 2), 16);
    const g = parseInt(normalized.slice(2, 4), 16);
    const b = parseInt(normalized.slice(4, 6), 16);
    return { r, g, b };
  }

  throw new Error(`Invalid hex color: "${input}"`);
}

/**
 * Scale an RGB color by a brightness percentage (0 - 100).
 */
export function scaleRgbByPercent(rgb: RgbColor, brightnessPercent: number): RgbColor {
  const factor = clampPercent(brightnessPercent) / 100;
  return {
    r: clampByte(rgb.r * factor),
    g: clampByte(rgb.g * factor),
    b: clampByte(rgb.b * factor),
  };
}
