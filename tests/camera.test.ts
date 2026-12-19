import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import jpeg from 'jpeg-js';
import type { AdbShellExecutor, AdbShellResult } from '../lib/adb/AdbClient.js';
import {
  AdbCameraController,
  CameraBusyError,
  extractValidJpeg,
  parseCameraResolution,
  parseForegroundPackage,
  parseUserActivityPresence,
  selectBestVideoDevice,
  validateVideoDevicePath,
} from '../lib/camera/AdbCameraController.js';
import {
  MotionDetector,
  compareLumaGrids,
  extractLumaGridFromJpeg,
  extractLumaGridFromYuyv,
} from '../lib/camera/MotionDetector.js';
import {
  CompanionApiClient,
  extractFirstCompleteJpeg,
} from '../lib/companion/CompanionApiClient.js';

function makeTestJpeg(
  width: number,
  height: number,
  fillGray: number,
  box?: { x0: number; y0: number; x1: number; y1: number; gray: number },
): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let val = fillGray;
      if (box && x >= box.x0 && x < box.x1 && y >= box.y0 && y < box.y1) {
        val = box.gray;
      }
      const idx = (y * width + x) * 4;
      data[idx] = val;
      data[idx + 1] = val;
      data[idx + 2] = val;
      data[idx + 3] = 255;
    }
  }
  return jpeg.encode({ data, width, height }, 85).data;
}

describe('MotionDetector & pure-JS image analysis', () => {
  it('extracts luma grids from JPEG and ignores uniform illumination drift', () => {
    const frameA = makeTestJpeg(128, 96, 80);
    const frameB = makeTestJpeg(128, 96, 100); // Uniform +20 ambient light shift
    const frameC = makeTestJpeg(128, 96, 80, { x0: 20, y0: 20, x1: 90, y1: 80, gray: 230 });

    const gridA = extractLumaGridFromJpeg(frameA, 32, 24);
    const gridB = extractLumaGridFromJpeg(frameB, 32, 24);
    const gridC = extractLumaGridFromJpeg(frameC, 32, 24);

    const ambientDiff = compareLumaGrids(gridA, gridB, 25);
    assert.equal(ambientDiff.changedRatio, 0);

    const motionDiff = compareLumaGrids(gridA, gridC, 25);
    assert.ok(motionDiff.changedRatio > 0.25);
  });

  it('extracts luma grids directly from raw YUYV buffers', () => {
    const w = 16;
    const h = 12;
    const yuyv = Buffer.alloc(w * h * 2);
    for (let i = 0; i < w * h; i += 1) {
      yuyv[i * 2] = 180;
      yuyv[i * 2 + 1] = 128;
    }
    const grid = extractLumaGridFromYuyv(yuyv, w, h, 8, 6);
    assert.equal(grid.length, 48);
    assert.equal(grid[0], 180);
  });

  it('triggers motion on localized change and expires cleanly after cooldown', () => {
    const detector = new MotionDetector({ sensitivity: 50, cooldownMs: 10000 });
    const quiet = makeTestJpeg(128, 96, 70);
    const moving = makeTestJpeg(128, 96, 70, { x0: 16, y0: 16, x1: 96, y1: 80, gray: 240 });

    const t0 = 100000;
    const r1 = detector.processJpegFrame(quiet, t0);
    assert.equal(r1.triggered, false);
    assert.equal(r1.active, false);

    const r2 = detector.processJpegFrame(quiet, t0 + 1000);
    assert.equal(r2.triggered, false);
    assert.equal(r2.active, false);

    const r3 = detector.processJpegFrame(moving, t0 + 2000);
    assert.equal(r3.triggered, true);
    assert.equal(r3.active, true);

    // Still active within cooldown even with static frames
    const r4 = detector.processJpegFrame(moving, t0 + 8000);
    assert.equal(r4.triggered, false);
    assert.equal(r4.active, true);

    // Cooldown expired after 10s
    const r5 = detector.processJpegFrame(moving, t0 + 13000);
    assert.equal(r5.triggered, false);
    assert.equal(r5.active, false);
  });

  it('evaluates Android dumpsys power user-activity presence with cooldown', () => {
    const detector = new MotionDetector({ cooldownMs: 30000 });
    const now = 500000;

    // 120 seconds idle -> inactive
    const idleRes = detector.processUserActivity(100000, 120000, now);
    assert.equal(idleRes.active, false);

    // User touched screen 2 seconds ago -> active
    const touchedRes = detector.processUserActivity(218000, 2000, now + 5000);
    assert.equal(touchedRes.triggered, true);
    assert.equal(touchedRes.active, true);

    // 40 seconds later without new touch -> expired
    const expiredRes = detector.processUserActivity(218000, 42000, now + 45000);
    assert.equal(expiredRes.active, false);
  });
});

describe('AdbCameraController parsers & capture flow', () => {
  it('selects USB Camera video25 (index 0) over Rockchip ISP nodes and metadata index 1', () => {
    const listing = [
      'video0|0|stream_cif_mipi_id0',
      'video11|0|rkisp_mainpath',
      'video20|0|rkvpss-offline',
      'video25|0|USB Camera: Back Facing Camera',
      'video26|1|USB Camera: Back Facing Camera',
    ].join('\n');

    assert.equal(selectBestVideoDevice(listing), '/dev/video25');
    assert.equal(selectBestVideoDevice('video0|0|rkisp_mainpath'), null);
  });

  it('validates V4L2 paths, resolutions, user activity, and foreground apps', () => {
    assert.equal(validateVideoDevicePath('/dev/video25'), '/dev/video25');
    assert.equal(validateVideoDevicePath(''), null);
    assert.throws(() => validateVideoDevicePath('/dev/sda1'), /Invalid V4L2/);
    assert.throws(() => validateVideoDevicePath('/dev/video0; reboot'), /Invalid V4L2/);

    assert.deepEqual(parseCameraResolution('1280x720'), { width: 1280, height: 720 });
    assert.deepEqual(parseCameraResolution('invalid'), { width: 640, height: 480 });

    const act = parseUserActivityPresence(
      '4031.71 24335.35',
      ' mLastUserActivityTime(excludingAttention)=3907467',
    );
    assert.deepEqual(act, { lastActivityMs: 3907467, uptimeMs: 4031710, idleMs: 124243 });

    assert.equal(
      parseForegroundPackage('    topResumedActivity=ActivityRecord{ccb529e u0 de.ozerov.fully/.MainActivity t399}'),
      'de.ozerov.fully',
    );
  });

  it('throws CameraBusyError with active holder package when V4L2 reports EBUSY', async () => {
    const adb: AdbShellExecutor = {
      async shell(cmd: string): Promise<AdbShellResult> {
        if (cmd.includes('/sys/class/video4linux')) {
          return { stdout: 'video25|0|USB Camera: Back Facing Camera\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('/vendor/bin/v4l2-ctl') && cmd.includes('echo MISSING')) {
          return { stdout: '/vendor/bin/v4l2-ctl\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('--stream-mmap')) {
          return { stdout: 'VIDIOC_STREAMON returned -1 (Device or resource busy)', stderr: '', exitCode: 1 };
        }
        if (cmd.includes('dumpsys media.camera')) {
          return { stdout: '    Client package: de.ozerov.fully\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async shellRaw() { return Buffer.alloc(0); },
      async getProp() { return ''; },
      async reboot() { return undefined; },
    };

    const cam = new AdbCameraController(adb);
    await assert.rejects(
      () => cam.captureJpeg(),
      (err: unknown) => err instanceof CameraBusyError && err.holderPackage === 'de.ozerov.fully',
    );
  });

  it('captures and validates a JPEG snapshot over ADB V4L2', async () => {
    const sampleJpeg = makeTestJpeg(64, 48, 120);
    const adb: AdbShellExecutor = {
      async shell(cmd: string): Promise<AdbShellResult> {
        if (cmd.includes('/sys/class/video4linux')) {
          return { stdout: 'video25|0|USB Camera: Back Facing Camera\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('echo MISSING')) {
          return { stdout: '/vendor/bin/v4l2-ctl\n', stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async shellRaw() { return sampleJpeg; },
      async getProp() { return ''; },
      async reboot() { return undefined; },
    };

    const cam = new AdbCameraController(adb);
    const out = await cam.captureJpeg();
    assert.ok(extractValidJpeg(out) !== null);
    assert.equal(out[0], 0xff);
    assert.equal(out[1], 0xd8);
  });

  it('coalesces concurrent captureJpeg() calls single-flight to prevent temp-file races', async () => {
    const sampleJpeg = makeTestJpeg(64, 48, 120);
    let v4l2CaptureCalls = 0;

    const adb: AdbShellExecutor = {
      async shell(cmd: string): Promise<AdbShellResult> {
        await new Promise<void>((resolve) => setTimeout(resolve, 15));
        if (cmd.includes('/sys/class/video4linux')) {
          return { stdout: 'video25|0|USB Camera: Back Facing Camera\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('echo MISSING')) {
          return { stdout: '/vendor/bin/v4l2-ctl\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('--stream-mmap')) {
          v4l2CaptureCalls += 1;
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
      async shellRaw() {
        await new Promise<void>((resolve) => setTimeout(resolve, 15));
        return sampleJpeg;
      },
      async getProp() { return ''; },
      async reboot() { return undefined; },
    };

    const cam = new AdbCameraController(adb);
    const [a, b] = await Promise.all([cam.captureJpeg(), cam.captureJpeg()]);
    assert.equal(v4l2CaptureCalls, 1);
    assert.deepEqual(a, b);
  });
});

describe('CompanionApiClient (Fully Kiosk & WallPanel)', () => {
  it('fetches deviceInfo and JPEG camshot with RFC3986-encoded special-char password and handles 401', async () => {
    const sampleJpeg = makeTestJpeg(64, 48, 150);
    const seenRawUrls: string[] = [];
    const expectedPw = 'my p@ss#1&2+3!';

    const server = createServer((req, res) => {
      seenRawUrls.push(req.url ?? '');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.searchParams.get('password') !== expectedPw) {
        if (url.searchParams.get('cmd') === 'getCamshot') {
          res.writeHead(401, { 'Content-Type': 'text/plain' });
          res.end('Unauthorized');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'Error', statustext: 'Wrong password' }));
        return;
      }
      if (url.searchParams.get('cmd') === 'deviceInfo') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          screenOn: true,
          isInScreensaver: false,
          currentPage: 'https://my.homey.app',
          motionDetected: true,
          batteryLevel: 100,
          appVersionName: '1.56',
        }));
        return;
      }
      if (url.searchParams.get('cmd') === 'getCamshot') {
        res.writeHead(200, { 'Content-Type': 'image/jpeg' });
        res.end(sampleJpeg);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;

    try {
      const client = new CompanionApiClient({
        type: 'fully',
        host: '127.0.0.1',
        port,
        password: expectedPw,
      });

      const info = await client.getDeviceInfo();
      assert.equal(info.screenOn, true);
      assert.equal(info.motionDetected, true);
      assert.equal(info.currentPage, 'https://my.homey.app');

      const shot = await client.getCamshot();
      assert.equal(shot[0], 0xff);
      assert.equal(shot[1], 0xd8);
      // Verify %20 encoding (not +) and type=json on getCamshot
      assert.ok(seenRawUrls.some((u) => u.includes('password=my%20p%40ss%231%262%2B3!')));
      assert.ok(seenRawUrls.some((u) => u.includes('cmd=getCamshot&type=json')));

      const badClient = new CompanionApiClient({
        type: 'fully',
        host: '127.0.0.1',
        port,
        password: 'wrong',
      });
      await assert.rejects(() => badClient.getDeviceInfo(), /Wrong password/);
      await assert.rejects(() => badClient.getCamshot(), /HTTP 401/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('extracts a complete JPEG frame from an MJPEG multipart chunk', () => {
    const sampleJpeg = makeTestJpeg(32, 24, 90);
    const multipart = Buffer.concat([
      Buffer.from('--frame\r\nContent-Type: image/jpeg\r\n\r\n'),
      sampleJpeg,
      Buffer.from('\r\n--frame\r\n'),
    ]);
    const extracted = extractFirstCompleteJpeg(multipart);
    assert.ok(extracted !== null);
    assert.equal(extracted[0], 0xff);
    assert.equal(extracted[1], 0xd8);
    assert.equal(extracted[extracted.length - 2], 0xff);
    assert.equal(extracted[extracted.length - 1], 0xd9);
  });

  it('executes Fully Kiosk loadUrl, setScreensaver, and speak commands with input validation', async () => {
    const received: Array<{ cmd: string | null; url: string | null; text: string | null; locale: string | null }> = [];
    const server = createServer((req, res) => {
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      received.push({
        cmd: parsed.searchParams.get('cmd'),
        url: parsed.searchParams.get('url'),
        text: parsed.searchParams.get('text'),
        locale: parsed.searchParams.get('locale'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'OK', statustext: 'Done' }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;

    try {
      const client = new CompanionApiClient({
        type: 'fully',
        host: '127.0.0.1',
        port,
        password: 'secret',
      });

      await client.loadUrl('https://my.homey.app/dashboards/1');
      await client.setScreensaver(true);
      await client.setScreensaver(false);
      await client.speak('Welcome home!', 'en_US');
      await client.speak('Invalid locale ignored', 'en;rm -rf /');

      await assert.rejects(() => client.loadUrl('file:///etc/passwd'), /Unsupported URL scheme/);
      await assert.rejects(() => client.speak('   '), /must not be empty/);
      await assert.rejects(() => client.speak('x'.repeat(501)), /500 characters/);

      assert.deepEqual(received, [
        { cmd: 'loadURL', url: 'https://my.homey.app/dashboards/1', text: null, locale: null },
        { cmd: 'startScreensaver', url: null, text: null, locale: null },
        { cmd: 'stopScreensaver', url: null, text: null, locale: null },
        { cmd: 'textToSpeech', url: null, text: 'Welcome home!', locale: 'en_US' },
        { cmd: 'textToSpeech', url: null, text: 'Invalid locale ignored', locale: null },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('executes WallPanel POST /api/command actions and extracts MJPEG stream snapshot cleanly', async () => {
    const sampleJpeg = makeTestJpeg(48, 36, 130);
    const postedPayloads: Array<{ auth: string | undefined; body: unknown }> = [];

    const server = createServer((req, res) => {
      if (req.url === '/api/command' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          postedPayloads.push({
            auth: req.headers.authorization,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        });
        return;
      }
      if (req.url === '/api/camera/snapshot') {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.url === '/api/camera/stream') {
        res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame' });
        res.write('--frame\r\nContent-Type: image/jpeg\r\n\r\n');
        res.write(sampleJpeg);
        res.write('\r\n--frame\r\n');
        // Intentionally leave stream open briefly; client must cancel reader cleanly
        const t = setTimeout(() => res.end(), 1500);
        res.on('close', () => clearTimeout(t));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;

    try {
      const client = new CompanionApiClient({
        type: 'wallpanel',
        host: '127.0.0.1',
        port,
        password: 'wp-token',
      });

      await client.loadUrl('https://homey.app');
      await client.setScreensaver(true);
      await client.setScreensaver(false);
      await client.speak('Motion detected');

      assert.deepEqual(postedPayloads, [
        { auth: 'Bearer wp-token', body: { url: 'https://homey.app/' } },
        { auth: 'Bearer wp-token', body: { wake: false } },
        { auth: 'Bearer wp-token', body: { wake: true } },
        { auth: 'Bearer wp-token', body: { speak: 'Motion detected' } },
      ]);

      const shot = await client.getCamshot();
      assert.equal(shot[0], 0xff);
      assert.equal(shot[1], 0xd8);
      assert.equal(shot[shot.length - 2], 0xff);
      assert.equal(shot[shot.length - 1], 0xd9);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('brackets IPv6 hosts properly in Companion HTTP URLs', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ screenOn: true, appVersionName: '1.56' }));
    });

    await new Promise<void>((resolve) => server.listen(0, '::1', () => resolve()));
    const port = (server.address() as AddressInfo).port;

    try {
      const client = new CompanionApiClient({
        type: 'fully',
        host: '::1',
        port,
        password: 'pw',
      });
      const info = await client.getDeviceInfo();
      assert.equal(info.screenOn, true);
      assert.equal(info.appVersion, '1.56');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
