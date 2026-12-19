import { validateHost, validatePort } from '../adb/AdbClient.js';
import { extractValidJpeg } from '../camera/AdbCameraController.js';
import { validateOpenUrl } from '../display/DisplayController.js';

export type CompanionApiType = 'fully' | 'wallpanel';

export interface CompanionApiOptions {
  type: CompanionApiType;
  host: string;
  port?: number;
  password?: string;
  timeoutMs?: number;
  log?: (...args: unknown[]) => void;
}

export interface CompanionStatus {
  screenOn?: boolean;
  isInScreensaver?: boolean;
  currentPage?: string;
  motionDetected?: boolean;
  lastMotionMs?: number;
  batteryLevel?: number;
  appVersion?: string;
}

/**
 * Optional local HTTP Companion API client for Fully Kiosk Browser (default port 2323)
 * and WallPanel (default port 2971).
 *
 * Enables live webcam snapshots (`getCamshot`) and motion/screensaver telemetry even when
 * the kiosk app holds an exclusive lock on the Android camera (`/dev/video*`).
 */
export class CompanionApiClient {
  private readonly type: CompanionApiType;
  private readonly host: string;
  private readonly port: number;
  private readonly password: string;
  private readonly timeoutMs: number;
  private readonly log: (...args: unknown[]) => void;

  constructor(options: CompanionApiOptions) {
    this.type = options.type;
    this.host = validateHost(options.host);
    this.port = validatePort(options.port ?? (options.type === 'wallpanel' ? 2971 : 2323));
    // Preserve password verbatim (do not trim leading/trailing spaces)
    this.password = typeof options.password === 'string' ? options.password : '';
    this.timeoutMs = Math.max(1000, Math.min(30000, options.timeoutMs ?? 8000));
    this.log = options.log ?? (() => undefined);
  }

  public getType(): CompanionApiType {
    return this.type;
  }

  private getBaseOrigin(): string {
    const formattedHost =
      this.host.includes(':') && !this.host.startsWith('[')
        ? `[${this.host}]`
        : this.host;
    return `http://${formattedHost}:${this.port}`;
  }

  /**
   * Fetch a live webcam JPEG snapshot from Fully Kiosk Browser or WallPanel.
   */
  public async getCamshot(): Promise<Buffer> {
    if (this.type === 'fully') {
      return this.fetchFullyCamshot();
    }
    return this.fetchWallPanelCamshot();
  }

  /**
   * Query current device / motion / screensaver telemetry from the companion HTTP API.
   */
  public async getDeviceInfo(): Promise<CompanionStatus> {
    if (this.type === 'fully') {
      return this.fetchFullyDeviceInfo();
    }
    return this.fetchWallPanelState();
  }

  /**
   * Load an HTTP(S) URL directly inside the kiosk browser (Fully Kiosk `loadURL` / WallPanel `/api/command`).
   */
  public async loadUrl(url: string): Promise<void> {
    const safeUrl = validateOpenUrl(url);
    if (this.type === 'fully') {
      await this.executeFullyCommand('loadURL', { url: safeUrl });
      return;
    }
    await this.executeWallPanelCommand({ url: safeUrl });
  }

  /**
   * Start or stop the kiosk screensaver (Fully Kiosk `startScreensaver` / `stopScreensaver`).
   */
  public async setScreensaver(active: boolean): Promise<void> {
    if (this.type === 'fully') {
      await this.executeFullyCommand(active ? 'startScreensaver' : 'stopScreensaver');
      return;
    }
    await this.executeWallPanelCommand({ wake: !active });
  }

  /**
   * Speak a text announcement on the display via Companion Text-to-Speech.
   */
  public async speak(text: string, locale?: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      throw new Error('Speech text must not be empty');
    }
    if (trimmed.length > 500) {
      throw new Error('Speech text must not exceed 500 characters');
    }

    if (this.type === 'fully') {
      const params: Record<string, string> = { text: trimmed };
      if (locale && /^[a-zA-Z]{2,3}(?:[_-][a-zA-Z]{2})?$/.test(locale.trim())) {
        params.locale = locale.trim();
      }
      await this.executeFullyCommand('textToSpeech', params);
      return;
    }

    await this.executeWallPanelCommand({ speak: trimmed });
  }

  private buildFullyUrl(cmd: string, extraParams: Record<string, string> = {}): string {
    // Use encodeURIComponent (RFC 3986, %20 for spaces) instead of URLSearchParams (+ for spaces)
    // so special characters and spaces in Fully Kiosk Remote Admin passwords work reliably.
    const parts: string[] = [`cmd=${encodeURIComponent(cmd)}`];
    for (const [key, value] of Object.entries(extraParams)) {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
    }
    if (this.password.length > 0) {
      parts.push(`password=${encodeURIComponent(this.password)}`);
    }
    return `${this.getBaseOrigin()}/?${parts.join('&')}`;
  }

  private async fetchFullyCamshot(): Promise<Buffer> {
    const url = this.buildFullyUrl('getCamshot', { type: 'json' });
    const res = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    const bytes = Buffer.from(await res.arrayBuffer());

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Fully Kiosk authentication failed (HTTP ${res.status}): check your Remote Admin password.`,
      );
    }

    if (!res.ok) {
      const text = bytes.toString('utf8').slice(0, 180).trim();
      throw new Error(`Fully Kiosk getCamshot HTTP ${res.status}${text ? `: ${text}` : ''}`);
    }

    if (contentType.includes('application/json') || contentType.includes('text/plain') || contentType.includes('text/html')) {
      const text = bytes.toString('utf8').trim();
      let detail = text.slice(0, 180);
      if (text.startsWith('{')) {
        try {
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (typeof parsed.statustext === 'string' && parsed.statustext.trim()) {
            detail = parsed.statustext.trim();
          }
        } catch {
          // Keep raw snippet
        }
      } else if (/please login|fully remote admin/i.test(text)) {
        detail = 'Not authorized (check your Remote Admin password)';
      }
      throw new Error(`Fully Kiosk getCamshot failed: ${detail}`);
    }

    const jpeg = extractValidJpeg(bytes);
    if (!jpeg) {
      throw new Error(`Fully Kiosk getCamshot did not return valid JPEG data (${bytes.byteLength} bytes)`);
    }
    return jpeg;
  }

  private async fetchFullyDeviceInfo(): Promise<CompanionStatus> {
    const url = this.buildFullyUrl('deviceInfo', { type: 'json' });
    const res = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Fully Kiosk authentication failed (HTTP ${res.status}): check your Remote Admin password.`,
      );
    }
    if (!res.ok) {
      throw new Error(`Fully Kiosk deviceInfo HTTP ${res.status}`);
    }

    const text = (await res.text()).trim();
    if (!text.startsWith('{')) {
      throw new Error('Fully Kiosk deviceInfo returned HTML instead of JSON (check Remote Admin password)');
    }

    const data = JSON.parse(text) as Record<string, unknown>;
    if (data.status === 'Error') {
      throw new Error(`Fully Kiosk API error: ${String(data.statustext ?? 'check password')}`);
    }

    const screenOn = typeof data.screenOn === 'boolean'
      ? data.screenOn
      : (typeof data.isScreenOn === 'boolean' ? data.isScreenOn : undefined);

    const isInScreensaver = typeof data.isInScreensaver === 'boolean'
      ? data.isInScreensaver
      : undefined;

    const lastMotionRaw = Number(data.lastMotionTime ?? data.motionDetectorLastEventTime ?? NaN);
    const lastMotionMs = Number.isFinite(lastMotionRaw) && lastMotionRaw > 0
      ? lastMotionRaw
      : undefined;

    const motionDetected = typeof data.motionDetected === 'boolean'
      ? data.motionDetected
      : undefined;

    return {
      screenOn,
      isInScreensaver,
      currentPage: typeof data.currentPage === 'string' ? data.currentPage : undefined,
      motionDetected,
      lastMotionMs,
      batteryLevel: typeof data.batteryLevel === 'number' ? data.batteryLevel : undefined,
      appVersion: typeof data.appVersionName === 'string' ? data.appVersionName : undefined,
    };
  }

  private async executeFullyCommand(cmd: string, extraParams: Record<string, string> = {}): Promise<void> {
    const url = this.buildFullyUrl(cmd, { ...extraParams, type: 'json' });
    const res = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Fully Kiosk authentication failed (HTTP ${res.status}): check your Remote Admin password.`,
      );
    }
    if (!res.ok) {
      throw new Error(`Fully Kiosk ${cmd} HTTP ${res.status}`);
    }
    const text = (await res.text()).trim();
    if (text.startsWith('{')) {
      const data = JSON.parse(text) as Record<string, unknown>;
      if (data.status === 'Error') {
        throw new Error(`Fully Kiosk ${cmd} error: ${String(data.statustext ?? 'unknown error')}`);
      }
    } else if (/please login|fully remote admin/i.test(text)) {
      throw new Error('Fully Kiosk authentication failed: check your Remote Admin password.');
    }
  }

  private async executeWallPanelCommand(payload: Record<string, unknown>): Promise<void> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.password) {
      headers.Authorization = `Bearer ${this.password}`;
    }

    const res = await fetch(`${this.getBaseOrigin()}/api/command`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`WallPanel command HTTP ${res.status}`);
    }
  }

  private async fetchWallPanelCamshot(): Promise<Buffer> {
    const headers: Record<string, string> = {};
    if (this.password) {
      headers.Authorization = `Bearer ${this.password}`;
    }

    // Try snapshot endpoint first, then extract first JPEG frame from MJPEG stream
    const snapshotUrl = `${this.getBaseOrigin()}/api/camera/snapshot`;
    try {
      const snapRes = await fetch(snapshotUrl, {
        headers,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (snapRes.ok) {
        const buf = Buffer.from(await snapRes.arrayBuffer());
        const jpeg = extractValidJpeg(buf);
        if (jpeg) {
          return jpeg;
        }
      }
    } catch {
      // Fall back to MJPEG stream endpoint
    }

    const streamUrl = `${this.getBaseOrigin()}/api/camera/stream`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const streamRes = await fetch(streamUrl, { headers, signal: controller.signal });
      if (!streamRes.ok || !streamRes.body) {
        throw new Error(`WallPanel camera stream HTTP ${streamRes.status}`);
      }

      const reader = streamRes.body.getReader();
      try {
        let chunks: Buffer = Buffer.alloc(0);
        const maxBytes = 1024 * 1024; // 1 MB safety cap

        while (chunks.length < maxBytes) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          chunks = Buffer.concat([chunks, Buffer.from(value)]);
          const frame = extractFirstCompleteJpeg(chunks);
          if (frame) {
            return frame;
          }
        }

        throw new Error('No complete JPEG frame received from WallPanel MJPEG stream');
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  private async fetchWallPanelState(): Promise<CompanionStatus> {
    const headers: Record<string, string> = {};
    if (this.password) {
      headers.Authorization = `Bearer ${this.password}`;
    }

    const res = await fetch(`${this.getBaseOrigin()}/api/state`, {
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`WallPanel state HTTP ${res.status}`);
    }

    const data = (await res.json()) as Record<string, unknown>;
    this.log('WallPanel state fetched');

    return {
      screenOn: typeof data.screenOn === 'boolean' ? data.screenOn : undefined,
      currentPage: typeof data.currentUrl === 'string' ? data.currentUrl : undefined,
      motionDetected: typeof data.motion === 'boolean' ? data.motion : undefined,
    };
  }
}

/**
 * Extract the first complete JPEG image (`FF D8 ... FF D9`) from an MJPEG byte buffer.
 */
export function extractFirstCompleteJpeg(buf: Buffer): Buffer | null {
  let soi = -1;
  for (let i = 0; i < buf.length - 2; i += 1) {
    if (buf[i] === 0xff && buf[i + 1] === 0xd8 && buf[i + 2] === 0xff) {
      soi = i;
      break;
    }
  }
  if (soi === -1) {
    return null;
  }

  for (let j = soi + 3; j < buf.length - 1; j += 1) {
    if (buf[j] === 0xff && buf[j + 1] === 0xd9) {
      return Buffer.from(buf.subarray(soi, j + 2));
    }
  }
  return null;
}
