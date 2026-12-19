import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clamp,
  clampByte,
  clampPercent,
  clampUnit,
  hexToRgb,
  hsvToRgb,
  rgbToHex,
  rgbToHsv,
  scaleRgbByPercent,
} from '../lib/utils/color.js';

describe('color utilities', () => {
  describe('clamping helpers', () => {
    it('clamps out-of-range and non-finite values safely', () => {
      assert.equal(clamp(-10, 0, 100), 0);
      assert.equal(clamp(250, 0, 100), 100);
      assert.equal(clamp(Number.NaN, 5, 10), 5);
      assert.equal(clamp(Number.POSITIVE_INFINITY, 0, 10), 0);

      assert.equal(clampByte(-5), 0);
      assert.equal(clampByte(255.6), 255);
      assert.equal(clampByte(127.4), 127);

      assert.equal(clampUnit(-0.5), 0);
      assert.equal(clampUnit(1.5), 1);
      assert.equal(clampUnit(0.42), 0.42);

      assert.equal(clampPercent(-1), 0);
      assert.equal(clampPercent(150), 100);
      assert.equal(clampPercent(49.6), 50);
    });
  });

  describe('hsvToRgb', () => {
    it('converts primary colors accurately', () => {
      assert.deepEqual(hsvToRgb(0, 1, 1), { r: 255, g: 0, b: 0 });
      assert.deepEqual(hsvToRgb(1, 1, 1), { r: 255, g: 0, b: 0 });
      assert.deepEqual(hsvToRgb(1 / 3, 1, 1), { r: 0, g: 255, b: 0 });
      assert.deepEqual(hsvToRgb(2 / 3, 1, 1), { r: 0, g: 0, b: 255 });
    });

    it('converts secondary colors accurately', () => {
      assert.deepEqual(hsvToRgb(1 / 6, 1, 1), { r: 255, g: 255, b: 0 });
      assert.deepEqual(hsvToRgb(0.5, 1, 1), { r: 0, g: 255, b: 255 });
      assert.deepEqual(hsvToRgb(5 / 6, 1, 1), { r: 255, g: 0, b: 255 });
    });

    it('handles white, black, and dimmed values', () => {
      assert.deepEqual(hsvToRgb(0, 0, 1), { r: 255, g: 255, b: 255 });
      assert.deepEqual(hsvToRgb(0.4, 0.8, 0), { r: 0, g: 0, b: 0 });
      assert.deepEqual(hsvToRgb(0, 0, 0.5), { r: 128, g: 128, b: 128 });
      assert.deepEqual(hsvToRgb(0, 1, 0.5), { r: 128, g: 0, b: 0 });
    });

    it('clamps invalid inputs instead of returning NaN', () => {
      assert.deepEqual(hsvToRgb(Number.NaN, Number.NaN, 1), { r: 255, g: 255, b: 255 });
      assert.deepEqual(hsvToRgb(-10, 5, 2), { r: 255, g: 0, b: 0 });
    });
  });

  describe('rgbToHex & hexToRgb', () => {
    it('formats RGB to uppercase hex with and without leading hash', () => {
      assert.equal(rgbToHex(255, 136, 0), 'FF8800');
      assert.equal(rgbToHex(255, 136, 0, true), '#FF8800');
      assert.equal(rgbToHex(0, 15, 255), '000FFF');
      assert.equal(rgbToHex(-10, 300, 128), '00FF80');
    });

    it('parses 6-digit and 3-digit hex strings with or without #', () => {
      assert.deepEqual(hexToRgb('#FF8800'), { r: 255, g: 136, b: 0 });
      assert.deepEqual(hexToRgb('00aaff'), { r: 0, g: 170, b: 255 });
      assert.deepEqual(hexToRgb('  #f80  '), { r: 255, g: 136, b: 0 });
      assert.deepEqual(hexToRgb('0f8'), { r: 0, g: 255, b: 136 });
    });

    it('rejects invalid hex strings', () => {
      assert.throws(() => hexToRgb(''), /Invalid hex color/);
      assert.throws(() => hexToRgb('#GGGGGG'), /Invalid hex color/);
      assert.throws(() => hexToRgb('#12345'), /Invalid hex color/);
      assert.throws(() => hexToRgb('#FF0000; rm -rf /'), /Invalid hex color/);
    });
  });

  describe('rgbToHsv & scaleRgbByPercent', () => {
    it('round-trips RGB -> HSV -> RGB cleanly', () => {
      const original = { r: 30, g: 144, b: 255 };
      const hsv = rgbToHsv(original.r, original.g, original.b);
      const restored = hsvToRgb(hsv.hue, hsv.saturation, hsv.value);
      assert.deepEqual(restored, original);
    });

    it('scales RGB channels by brightness percentage', () => {
      assert.deepEqual(scaleRgbByPercent({ r: 200, g: 100, b: 50 }, 50), { r: 100, g: 50, b: 25 });
      assert.deepEqual(scaleRgbByPercent({ r: 255, g: 255, b: 255 }, 0), { r: 0, g: 0, b: 0 });
      assert.deepEqual(scaleRgbByPercent({ r: 255, g: 128, b: 0 }, 150), { r: 255, g: 128, b: 0 });
    });
  });
});
