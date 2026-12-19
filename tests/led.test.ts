import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AdbClient, shellQuote, type AdbShellExecutor, type AdbShellResult } from '../lib/adb/AdbClient.js';
import { KeyStore } from '../lib/adb/KeyStore.js';
import {
  DisplayController,
  parseDumpsysAudioMusicSection,
  parseLuminanceOutput,
  parseMediaSessionVolumeOutput,
  parseScreenPowerOutput,
  validateOpenUrl,
  validatePackageName,
} from '../lib/display/DisplayController.js';
import {
  CommandLedController,
  renderLedCommandTemplate,
  validateCommandTemplate,
} from '../lib/led/CommandLedController.js';
import {
  ELC_LEDJNI_HELPER_BASE64,
  ELC_LEDJNI_HELPER_SIZE,
  ElcLedJniController,
  scaleByteToElcLevel,
} from '../lib/led/ElcLedJniController.js';
import { BaseLedController, type LedState } from '../lib/led/LedController.js';
import { SysfsLedController, validateSysfsPath } from '../lib/led/SysfsLedController.js';

class MockAdbExecutor implements AdbShellExecutor {
  public readonly commands: string[] = [];
  public nextExitCode = 0;
  public nextStdout = '';
  public nextStderr = '';

  async shell(command: string): Promise<AdbShellResult> {
    this.commands.push(command);
    return {
      stdout: this.nextStdout,
      stderr: this.nextStderr,
      exitCode: this.nextExitCode,
    };
  }

  async shellRaw(): Promise<Buffer> {
    return Buffer.alloc(0);
  }

  async getProp(): Promise<string> {
    return '';
  }

  async reboot(): Promise<void> {
    this.commands.push('__reboot__');
  }
}

class RecordingLedController extends BaseLedController {
  public readonly events: string[] = [];

  protected async applyPower(on: boolean, state: LedState): Promise<void> {
    this.events.push(on ? `POWER:ON(${state.r},${state.g},${state.b}@${state.brightness})` : 'POWER:OFF');
  }

  protected async applyColor(r: number, g: number, b: number, brightness: number): Promise<void> {
    this.events.push(`COLOR:${r},${g},${b}@${brightness}`);
  }
}

describe('CommandLedController & template rendering', () => {
  it('renders {r}, {g}, {b}, {hex}, and {brightness} placeholders accurately', () => {
    const rendered = renderLedCommandTemplate(
      'am broadcast -a com.iiyama.LED --ei r {r} --ei g {g} --ei b {b} --es hex {hex} --ei level {brightness}',
      { r: 255, g: 128, b: 15, brightness: 75 },
    );

    assert.equal(
      rendered,
      'am broadcast -a com.iiyama.LED --ei r 255 --ei g 128 --ei b 15 --es hex FF800F --ei level 75',
    );
  });

  it('clamps out-of-range, negative, and NaN values safely', () => {
    const rendered = renderLedCommandTemplate(
      'ledctl {r} {g} {b} #{hex} {brightness}',
      { r: 999, g: -42, b: Number.NaN, brightness: 250 },
    );

    assert.equal(rendered, 'ledctl 255 0 0 #FF0000 100');
  });

  it('prevents injection via malformed numeric inputs coerced at runtime', () => {
    const hostileValue = '255; rm -rf /' as unknown as number;
    const rendered = renderLedCommandTemplate(
      'ledctl --r {r} --hex {hex} --bri {brightness}',
      { r: hostileValue, g: 10, b: 20, brightness: hostileValue },
    );

    // Non-numeric strings become NaN -> clamped safely to 0
    assert.equal(rendered, 'ledctl --r 0 --hex 000A14 --bri 0');
    assert.ok(!rendered.includes(';'));
    assert.ok(!rendered.includes('rm'));
  });

  it('rejects templates containing NUL bytes, newlines, or empty strings', () => {
    assert.throws(() => validateCommandTemplate(''), /must not be empty/);
    assert.throws(() => validateCommandTemplate('echo 1\nrm -rf /'), /single line/);
    assert.throws(() => validateCommandTemplate('echo 1\r\necho 2'), /single line/);
    assert.throws(() => validateCommandTemplate('echo \0'), /single line/);
  });

  it('executes cmdOn, cmdOff, and cmdRgb through AdbShellExecutor', async () => {
    const adb = new MockAdbExecutor();
    const ctrl = new CommandLedController(adb, {
      cmdOn: 'led-cli on --hex {hex} --bri {brightness}',
      cmdOff: 'led-cli off',
      cmdRgb: 'led-cli rgb {r} {g} {b} {brightness}',
    });

    await ctrl.setColor(10, 20, 30, 80);
    await ctrl.setPower(false);
    await ctrl.setPower(true);

    assert.deepEqual(adb.commands, [
      'led-cli rgb 10 20 30 80',
      'led-cli off',
      'led-cli on --hex 0A141E --bri 80',
    ]);

    await ctrl.destroy();
  });

  it('falls back to cmdRgb when cmdOn or cmdOff are not set', async () => {
    const adb = new MockAdbExecutor();
    const ctrl = new CommandLedController(adb, {
      cmdRgb: 'setled {hex} {brightness}',
    });

    await ctrl.setColor(255, 0, 128, 50);
    await ctrl.setPower(false);
    await ctrl.setPower(true);

    assert.deepEqual(adb.commands, [
      'setled FF0080 50',
      'setled 000000 0',
      'setled FF0080 50',
    ]);

    await ctrl.destroy();
  });

  it('throws on non-zero shell exit code', async () => {
    const adb = new MockAdbExecutor();
    adb.nextExitCode = 1;
    adb.nextStderr = 'permission denied';
    const ctrl = new CommandLedController(adb, { cmdRgb: 'setled {hex}' });

    await assert.rejects(() => ctrl.setColor(255, 255, 255, 100), /permission denied/);
    await ctrl.destroy();
  });
});

describe('SysfsLedController & path validation', () => {
  it('writes scaled RGB values in one shell command with safely quoted paths', async () => {
    const adb = new MockAdbExecutor();
    const ctrl = new SysfsLedController(adb, {
      pathR: '/sys/class/leds/red/brightness',
      pathG: '/sys/class/leds/green/brightness',
      pathB: '/sys/class/leds/blue/brightness',
    });

    await ctrl.setColor(200, 100, 50, 50);
    await ctrl.setPower(false);

    assert.deepEqual(adb.commands, [
      "echo 100 > '/sys/class/leds/red/brightness' && echo 50 > '/sys/class/leds/green/brightness' && echo 25 > '/sys/class/leds/blue/brightness'",
      "echo 0 > '/sys/class/leds/red/brightness' && echo 0 > '/sys/class/leds/green/brightness' && echo 0 > '/sys/class/leds/blue/brightness'",
    ]);

    await ctrl.destroy();
  });

  it('rejects unsafe or non-sysfs paths while allowing standard Linux LED colon names', () => {
    assert.equal(validateSysfsPath('/sys/class/leds/rgb:red/brightness'), '/sys/class/leds/rgb:red/brightness');
    assert.throws(() => validateSysfsPath('/etc/passwd'), /Invalid sysfs LED path/);
    assert.throws(() => validateSysfsPath('/sys/class/leds/../../etc/shadow'), /Invalid sysfs LED path/);
    assert.throws(() => validateSysfsPath('/sys/class/leds/red/brightness; id'), /Invalid sysfs LED path/);
  });
});

describe('BaseLedController notify() & state restoration', () => {
  it('flashes requested color and restores previous solid color afterward', async () => {
    const ctrl = new RecordingLedController();
    await ctrl.setColor(0, 100, 200, 60);
    ctrl.events.length = 0;

    await ctrl.notify(255, 0, 0, 2, 100);

    assert.deepEqual(ctrl.events, [
      'COLOR:255,0,0@100',
      'POWER:OFF',
      'COLOR:255,0,0@100',
      'POWER:OFF',
      'COLOR:0,100,200@60',
    ]);
    assert.deepEqual(ctrl.getState(), {
      on: true,
      r: 0,
      g: 100,
      b: 200,
      brightness: 60,
      effect: 'solid',
    });

    await ctrl.destroy();
  });

  it('restores off state after notify() when LED was originally off', async () => {
    const ctrl = new RecordingLedController({ initialState: { on: false, r: 10, g: 20, b: 30, brightness: 50 } });
    await ctrl.notify(0, 255, 0, 1, 100);

    assert.equal(ctrl.events[0], 'COLOR:0,255,0@100');
    assert.equal(ctrl.events[ctrl.events.length - 1], 'POWER:OFF');
    assert.equal(ctrl.getState().on, false);

    await ctrl.destroy();
  });

  it('restores last non-zero brightness when turning back on after dimming to 0%', async () => {
    const ctrl = new RecordingLedController({ initialState: { on: true, r: 255, g: 120, b: 0, brightness: 75 } });
    await ctrl.setColor(255, 120, 0, 0);
    assert.equal(ctrl.getState().on, false);
    assert.equal(ctrl.getState().brightness, 0);

    ctrl.events.length = 0;
    await ctrl.setPower(true);
    assert.equal(ctrl.getState().on, true);
    assert.equal(ctrl.getState().brightness, 75);
    assert.deepEqual(ctrl.events, ['POWER:ON(255,120,0@75)']);

    await ctrl.destroy();
  });

  it('updates lastNonZeroBrightness via setEffect() and restores baseline when stopEffect() cancels notify()', async () => {
    const ctrl = new RecordingLedController({ initialState: { on: true, r: 0, g: 128, b: 255, brightness: 90 } });
    await ctrl.setEffect('solid', { r: 10, g: 20, b: 30, brightness: 40 });
    await ctrl.setColor(10, 20, 30, 0);
    await ctrl.setPower(true);
    assert.equal(ctrl.getState().brightness, 40);

    ctrl.events.length = 0;
    const notifyPromise = ctrl.notify(255, 0, 0, 5, 500);
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    await ctrl.stopEffect();
    await notifyPromise;

    assert.equal(ctrl.events[0], 'COLOR:255,0,0@100');
    assert.equal(ctrl.events[ctrl.events.length - 1], 'COLOR:10,20,30@40');
    assert.deepEqual(ctrl.getState(), {
      on: true,
      r: 10,
      g: 20,
      b: 30,
      brightness: 40,
      effect: 'solid',
    });

    await ctrl.destroy();
  });
});

describe('KeyStore, shellQuote, and DisplayController parsers', () => {
  it('generates, persists, reloads, and signs with @yume-chan/adb', async () => {
    const backing = new Map<string, unknown>();
    const storage = {
      get: (k: string) => backing.get(k),
      set: (k: string, v: unknown) => {
        backing.set(k, v);
      },
    };

    const ks = new KeyStore({ storage });
    assert.equal(ks.loadKey(), null);

    const generated = ks.generateKey();
    assert.ok(generated.buffer.byteLength > 1000);

    ks.clearCache();
    const reloaded = ks.loadKey();
    assert.ok(reloaded !== null);
    assert.deepEqual(reloaded.buffer, generated.buffer);

    const adbMod = await import('@yume-chan/adb');
    const pubKey = adbMod.adbGeneratePublicKey(reloaded.buffer);
    const sig = adbMod.rsaSign(reloaded.buffer, new Uint8Array(20).fill(0xab));
    assert.equal(pubKey.byteLength, 524);
    assert.equal(sig.byteLength, 256);
  });

  it('quotes shell arguments safely', () => {
    assert.equal(shellQuote("it's a test"), "'it'\\''s a test'");
    assert.throws(() => shellQuote('bad\0arg'), /NUL/);
  });

  it('parses dumpsys power and audio outputs accurately', () => {
    assert.equal(parseScreenPowerOutput('mWakefulness=Awake\nDisplay Power: state=ON'), true);
    assert.equal(parseScreenPowerOutput('mWakefulness=Asleep\nDisplay Power: state=OFF'), false);
    assert.equal(parseScreenPowerOutput('Display Power: state=DOZE'), false);

    assert.deepEqual(
      parseMediaSessionVolumeOutput('[v] volume is 9 in range [0..15]'),
      { raw: 9, min: 0, max: 15 },
    );

    assert.deepEqual(
      parseDumpsysAudioMusicSection('- STREAM_MUSIC:\n   Muted: true\n   Min: 0\n   Max: 25\n   Current: 2 (speaker): 10'),
      { muted: true, min: 0, max: 25, raw: 10 },
    );

    assert.equal(parseLuminanceOutput('Ambient Light: last = 245.6 lux'), 246);
    assert.equal(parseLuminanceOutput('light sensor values=[128.4, 0.0, 0.0]'), 128);
    // Must NOT misparse timestamps or event numbers as lux
    assert.equal(parseLuminanceOutput('1 (ts=2227.796, wall=2026-12-19 14:56:16.221)'), null);
  });

  it('validates Android package names and HTTP(S) URLs strictly', () => {
    assert.equal(validatePackageName('com.android.chrome'), 'com.android.chrome');
    assert.throws(() => validatePackageName('com.bad; reboot'), /Invalid Android package name/);

    assert.equal(validateOpenUrl('https://example.com/kiosk?id=1'), 'https://example.com/kiosk?id=1');
    assert.throws(() => validateOpenUrl('file:///etc/passwd'), /Unsupported URL scheme/);
    assert.throws(() => validateOpenUrl('https://example.com/a b'), /Invalid URL/);
  });

  it('sets display orientation and screen standby timeout via ADB settings', async () => {
    const adb = new MockAdbExecutor();
    const display = new DisplayController(adb);

    await display.setOrientation('auto');
    await display.setOrientation('0');
    await display.setOrientation('90');
    await display.setOrientation('180');
    await display.setOrientation('270');
    await assert.rejects(
      () => display.setOrientation('45' as unknown as '0'),
      /Invalid display orientation/,
    );

    await display.setScreenTimeout(0);
    await display.setScreenTimeout(10); // Clamped up to 15s minimum
    await display.setScreenTimeout(300);
    await assert.rejects(() => display.setScreenTimeout(-1), /Invalid screen timeout/);
    await assert.rejects(() => display.setScreenTimeout(90000), /Invalid screen timeout/);

    assert.deepEqual(adb.commands, [
      'settings put system accelerometer_rotation 1',
      'settings put system accelerometer_rotation 0 && settings put system user_rotation 0',
      'settings put system accelerometer_rotation 0 && settings put system user_rotation 1',
      'settings put system accelerometer_rotation 0 && settings put system user_rotation 2',
      'settings put system accelerometer_rotation 0 && settings put system user_rotation 3',
      'settings put system screen_off_timeout 2147483647',
      'settings put system screen_off_timeout 15000',
      'settings put system screen_off_timeout 300000',
    ]);
  });

  it('steps STREAM_MUSIC volume up/down via --adj and falls back deterministically if unsupported', async () => {
    const commands: string[] = [];
    let currentRaw = 8;
    let rejectAdj = false;

    const adb: AdbShellExecutor = {
      async shell(cmd: string): Promise<AdbShellResult> {
        commands.push(cmd);
        if (cmd.includes('--adj raise')) {
          if (rejectAdj) {
            return { stdout: 'Error: unknown option --adj', stderr: '', exitCode: 1 };
          }
          currentRaw = Math.min(15, currentRaw + 1);
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('--adj lower')) {
          currentRaw = Math.max(0, currentRaw - 1);
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        const setMatch = cmd.match(/--set (\d+)/);
        if (setMatch) {
          currentRaw = Number.parseInt(setMatch[1], 10);
          return { stdout: '', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('--get')) {
          return { stdout: `[V] volume is ${currentRaw} in range [0..15]\n`, stderr: '', exitCode: 0 };
        }
        if (cmd.includes('dumpsys audio')) {
          return { stdout: '- STREAM_MUSIC:\n   Muted: false\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async shellRaw() { return Buffer.alloc(0); },
      async getProp() { return ''; },
      async reboot() { return undefined; },
    };

    const display = new DisplayController(adb);
    const raised = await display.stepVolume(1);
    assert.equal(raised?.raw, 9);
    assert.equal(raised?.muted, false);

    const lowered = await display.stepVolume(-1);
    assert.equal(lowered?.raw, 8);

    // Simulate ROM without --adj support -> falls back cleanly to --set
    rejectAdj = true;
    const fallbackRaised = await display.stepVolume(1);
    assert.equal(fallbackRaised?.raw, 9);
    assert.ok(commands.some((c) => c === 'cmd media_session volume --stream 3 --set 9'));
  });

  it('rejects AdbClient command queue overflow cleanly once MAX_QUEUE_SIZE is reached', async () => {
    const ks = new KeyStore();
    const client = new AdbClient({
      host: '127.0.0.1',
      port: 1,
      keyStore: ks,
      connectTimeoutMs: 2000,
      autoReconnect: false,
    });

    const pending: Array<Promise<unknown>> = [];
    // First command starts draining immediately; next 50 fill the queue to MAX_QUEUE_SIZE (50)
    for (let i = 0; i < 51; i += 1) {
      pending.push(client.shell('echo test').catch(() => undefined));
    }

    await assert.rejects(() => client.shell('echo overflow'), /ADB command queue full/);

    await client.destroy();
    await Promise.all(pending);
  });

  it('aborts in-flight TCP connect immediately on disconnect() and preserves autoReconnect after failed connect()', async () => {
    const ks = new KeyStore();
    const logs: string[] = [];
    const client = new AdbClient({
      host: '127.0.0.1',
      port: 1,
      keyStore: ks,
      connectTimeoutMs: 5000,
      initialBackoffMs: 5000,
      autoReconnect: true,
      log: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
    });

    // Direct connect() failure while autoReconnect=true must still schedule background reconnect
    await assert.rejects(() => client.connect());
    assert.ok(logs.some((line) => line.includes('scheduling reconnect')));

    // disconnect() must abort an in-flight connect attempt promptly rather than waiting for timeout
    const slowClient = new AdbClient({
      host: '192.0.2.1', // TEST-NET-1 non-routable IP so TCP SYN stalls
      port: 5555,
      keyStore: ks,
      connectTimeoutMs: 8000,
      autoReconnect: false,
    });
    const t0 = Date.now();
    const connectPromise = slowClient.connect();
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    await slowClient.disconnect();
    await assert.rejects(() => connectPromise);
    assert.ok(Date.now() - t0 < 1500, 'disconnect() should abort in-flight TCP connect immediately');

    // Once manually disconnected (e.g. pauseForRepair), queued shell() must NOT silently reconnect
    await assert.rejects(() => slowClient.shell('echo blocked'), /paused\/disconnected/);

    await client.destroy();
    await slowClient.destroy();
  });
});

describe('ElcLedJniController (/dev/ledjni)', () => {
  it('embeds a valid 1120-byte AArch64 ELF binary with expected SHA-256', () => {
    const raw = Buffer.from(ELC_LEDJNI_HELPER_BASE64, 'base64');
    assert.equal(raw.byteLength, ELC_LEDJNI_HELPER_SIZE);
    assert.equal(raw.subarray(0, 4).toString('latin1'), '\x7fELF');
    assert.equal(raw.readUInt16LE(18), 183); // EM_AARCH64
    const hash = createHash('sha256').update(raw).digest('hex');
    assert.equal(hash, '83a7b37a5a512cb287ee2330cd35e114bf8fc329238f48a6451907dbea9f8dbe');
  });

  it('scales 8-bit RGB channels cleanly to ELC 0..15 levels', () => {
    assert.equal(scaleByteToElcLevel(0), 0);
    assert.equal(scaleByteToElcLevel(1), 1);
    assert.equal(scaleByteToElcLevel(128), 8);
    assert.equal(scaleByteToElcLevel(255), 15);
    assert.equal(scaleByteToElcLevel(300), 15);
    assert.equal(scaleByteToElcLevel(-10), 0);
  });

  it('deploys helper when missing and sends scaled RGB & off commands', async () => {
    const commands: string[] = [];
    const adb: AdbShellExecutor = {
      async shell(command: string): Promise<AdbShellResult> {
        commands.push(command);
        if (command.includes('echo OK || echo MISSING')) {
          return { stdout: 'MISSING\n', stderr: '', exitCode: 0 };
        }
        if (command === 'uname -m') {
          return { stdout: 'aarch64\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async shellRaw() { return Buffer.alloc(0); },
      async getProp() { return ''; },
      async reboot() { return undefined; },
    };

    const ctrl = new ElcLedJniController(adb);
    await ctrl.setColor(255, 128, 0, 100);
    await ctrl.setPower(false);

    assert.ok(commands.some((c) => c.includes('base64 -d >')));
    assert.equal(commands[commands.length - 2], "'/data/local/tmp/iiyama-ledjni' 15 8 0");
    assert.equal(commands[commands.length - 1], "'/data/local/tmp/iiyama-ledjni' off");

    await ctrl.destroy();
  });

  it('falls back to su 0 automatically on EACCES (exit 13)', async () => {
    const commands: string[] = [];
    const adb: AdbShellExecutor = {
      async shell(command: string): Promise<AdbShellResult> {
        commands.push(command);
        if (command.includes('echo OK || echo MISSING')) {
          return { stdout: 'OK\n', stderr: '', exitCode: 0 };
        }
        if (!command.startsWith('su 0 ')) {
          return { stdout: '', stderr: '', exitCode: 13 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async shellRaw() { return Buffer.alloc(0); },
      async getProp() { return ''; },
      async reboot() { return undefined; },
    };

    const ctrl = new ElcLedJniController(adb);
    await ctrl.setColor(0, 0, 255, 100);
    await ctrl.setPower(false);

    assert.deepEqual(commands.slice(1), [
      "'/data/local/tmp/iiyama-ledjni' 0 0 15",
      "su 0 '/data/local/tmp/iiyama-ledjni' 0 0 15",
      "su 0 '/data/local/tmp/iiyama-ledjni' off",
    ]);

    await ctrl.destroy();
  });

  it('coalesces concurrent initial helper deployments single-flight', async () => {
    let deployCount = 0;
    const adb: AdbShellExecutor = {
      async shell(command: string): Promise<AdbShellResult> {
        await new Promise<void>((resolve) => setTimeout(resolve, 15));
        if (command.includes('echo OK || echo MISSING')) {
          return { stdout: 'MISSING\n', stderr: '', exitCode: 0 };
        }
        if (command === 'uname -m') {
          return { stdout: 'aarch64\n', stderr: '', exitCode: 0 };
        }
        if (command.includes('base64 -d >')) {
          deployCount += 1;
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async shellRaw() { return Buffer.alloc(0); },
      async getProp() { return ''; },
      async reboot() { return undefined; },
    };

    const ctrl = new ElcLedJniController(adb);
    await Promise.all([
      ctrl.setColor(255, 0, 0, 100),
      ctrl.setColor(0, 255, 0, 100),
    ]);

    assert.equal(deployCount, 1);
    await ctrl.destroy();
  });
});
