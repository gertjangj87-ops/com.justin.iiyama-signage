import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import Homey from 'homey';
import type HomeyImage from 'homey/lib/Image';
import { AdbClient, validateHost, validatePort } from '../../lib/adb/AdbClient.js';
import type { KeyStore } from '../../lib/adb/KeyStore.js';
import {
  AdbCameraController,
  CameraBusyError,
  validateVideoDevicePath,
} from '../../lib/camera/AdbCameraController.js';
import { MotionDetector } from '../../lib/camera/MotionDetector.js';
import { CompanionApiClient } from '../../lib/companion/CompanionApiClient.js';
import {
  DisplayController,
  type DisplayOrientation,
  validatePackageName,
} from '../../lib/display/DisplayController.js';
import { CommandLedController, validateCommandTemplate } from '../../lib/led/CommandLedController.js';
import { DryRunLedController } from '../../lib/led/DryRunLedController.js';
import { ElcLedJniController } from '../../lib/led/ElcLedJniController.js';
import type {
  LedBackendType,
  LedController,
  LedEffectType,
  LedState,
} from '../../lib/led/LedController.js';
import { SysfsLedController, validateSysfsPath } from '../../lib/led/SysfsLedController.js';
import {
  clampPercent,
  clampUnit,
  hexToRgb,
  hsvToRgb,
  rgbToHsv,
} from '../../lib/utils/color.js';
import type IiyamaSignageApp = require('../../app.js');

type CameraBackendType =
  | 'auto'
  | 'adb_v4l2'
  | 'adb_activity'
  | 'companion_fully'
  | 'companion_wallpanel'
  | 'disabled';

interface SignageDeviceSettings {
  ip: string;
  port: number;
  poll_interval: number;
  led_backend: LedBackendType;
  sysfs_path_r: string;
  sysfs_path_g: string;
  sysfs_path_b: string;
  cmd_led_on: string;
  cmd_led_off: string;
  cmd_led_rgb: string;
  camera_backend: CameraBackendType;
  camera_device: string;
  camera_resolution: string;
  presence_enabled: boolean;
  presence_interval: number;
  motion_sensitivity: number;
  motion_cooldown: number;
  companion_port: number;
  companion_password: string;
}

const COLOR_DEBOUNCE_MS = 200;
const SLIDER_DEBOUNCE_MS = 150;
const IMAGE_CACHE_TTL_MS = 3000;
const MAX_MISSING_SENSOR_PROBES = 3;

const REQUIRED_CAPABILITIES = [
  'onoff',
  'dim',
  'light_hue',
  'light_saturation',
  'onoff.screen',
  'dim.screen',
  'volume_set',
  'volume_up',
  'volume_down',
  'volume_mute',
  'alarm_motion',
] as const;

class SignageDisplayDevice extends Homey.Device {
  protected adbClient: AdbClient | null = null;
  protected ledController: LedController | null = null;
  protected displayController: DisplayController | null = null;
  protected cameraController: AdbCameraController | null = null;
  protected companionClient: CompanionApiClient | null = null;
  protected motionDetector: MotionDetector | null = null;

  protected screenshotImage: HomeyImage | null = null;
  protected lastScreenshotBuffer: Buffer | null = null;
  protected lastScreenshotAt = 0;
  protected inFlightScreenshot: Promise<Buffer> | null = null;

  protected webcamImage: HomeyImage | null = null;
  protected lastWebcamBuffer: Buffer | null = null;
  protected lastWebcamAt = 0;
  protected inFlightWebcam: Promise<Buffer> | null = null;

  protected pollTimer: ReturnType<typeof setTimeout> | null = null;
  protected pollInProgress = false;
  protected pollIntervalMs = 30000;

  protected presenceTimer: ReturnType<typeof setTimeout> | null = null;
  protected presenceInProgress = false;
  protected loggedCameraBusyFallback = false;
  protected lastCompanionMotionTimestamp: number | null = null;
  protected lastForegroundApp: string | null = null;

  protected currentSettings!: SignageDeviceSettings;
  protected isUninitializing = false;

  // Avoid repeatedly querying sensors that do not exist on a particular display model
  private temperatureMisses = 0;
  private luminanceMisses = 0;

  async onInit(): Promise<void> {
    this.isUninitializing = false;
    this.temperatureMisses = 0;
    this.luminanceMisses = 0;
    this.loggedCameraBusyFallback = false;
    this.lastCompanionMotionTimestamp = null;
    this.lastForegroundApp = null;
    this.log(`Initializing device "${this.getName()}" (${this.getData().id})`);

    const settings = this.readSettings();
    this.currentSettings = settings;
    this.pollIntervalMs = settings.poll_interval * 1000;

    this.motionDetector = new MotionDetector({
      sensitivity: settings.motion_sensitivity,
      cooldownMs: settings.motion_cooldown * 1000,
    });

    await this.ensureRequiredCapabilities();
    await this.initializeDefaultCapabilities();
    this.registerCapabilityListeners();
    await this.initializeScreenshotImage();
    await this.initializeWebcamImage();

    if (this.isUninitializing) {
      return;
    }

    if (!settings.ip) {
      await this.setUnavailable(this.homey.__('device.unavailable_no_ip')).catch(() => undefined);
      this.ledController = this.createLedControllerSafe(settings, null);
      return;
    }

    try {
      validateHost(settings.ip);
      validatePort(settings.port);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.error('Invalid persisted ADB endpoint settings:', msg);
      await this.setUnavailable(msg).catch(() => undefined);
      this.ledController = new DryRunLedController({
        initialState: this.getLedStateFromCapabilities(),
        log: (...args: unknown[]) => this.log(...args),
      });
      return;
    }

    const client = this.setupAdbClient(settings);
    this.displayController = new DisplayController(client, {
      log: (...args: unknown[]) => this.log(...args),
    });

    let safeCameraDevice = settings.camera_device;
    try {
      validateVideoDevicePath(safeCameraDevice);
    } catch (err) {
      this.error('Invalid persisted camera_device setting; falling back to auto-detect:', err);
      safeCameraDevice = '';
    }

    this.cameraController = new AdbCameraController(client, {
      devicePath: safeCameraDevice,
      resolution: settings.camera_resolution,
      log: (...args: unknown[]) => this.log(...args),
    });
    this.companionClient = this.createCompanionClient(settings);
    this.ledController = this.createLedControllerSafe(settings, client);
    client.start();

    if (this.canRunPresenceLoop()) {
      this.restartPresenceLoop(true);
    }
  }

  async onSettings({
    newSettings,
    changedKeys,
  }: {
    oldSettings: Record<string, unknown>;
    newSettings: Record<string, unknown>;
    changedKeys: string[];
  }): Promise<string | void> {
    const settings = this.parseSettings(newSettings);
    // Validate ALL inputs atomically BEFORE mutating currentSettings or destroying live controllers
    this.validateSettings(settings);

    this.currentSettings = settings;
    this.log(`Settings updated: ${changedKeys.join(', ')}`);

    const connectionChanged = changedKeys.includes('ip') || changedKeys.includes('port');
    const pollChanged = changedKeys.includes('poll_interval');
    const ledChanged = changedKeys.some((key) =>
      key === 'led_backend'
      || key.startsWith('sysfs_path_')
      || key.startsWith('cmd_led_'),
    );
    const cameraOrPresenceChanged = changedKeys.some((key) =>
      key.startsWith('camera_')
      || key.startsWith('presence_')
      || key.startsWith('motion_')
      || key.startsWith('companion_'),
    );

    if (pollChanged) {
      this.pollIntervalMs = settings.poll_interval * 1000;
      if (this.adbClient?.isConnected()) {
        this.restartPolling();
      }
    }

    if (connectionChanged) {
      this.stopPolling();
      this.stopPresenceLoop();
      this.temperatureMisses = 0;
      this.luminanceMisses = 0;

      if (!settings.ip) {
        await this.adbClient?.destroy().catch(() => undefined);
        this.adbClient = null;
        this.displayController = null;
        this.cameraController = null;
        this.companionClient = null;
        await this.setUnavailable(this.homey.__('device.unavailable_no_ip')).catch(() => undefined);
      } else if (this.adbClient) {
        void this.adbClient.updateEndpoint(settings.ip, settings.port).catch((err: unknown) => {
          this.error('Failed to reconnect after endpoint change:', err);
        });
      } else {
        const client = this.setupAdbClient(settings);
        this.displayController = new DisplayController(client, {
          log: (...args: unknown[]) => this.log(...args),
        });
        this.cameraController = new AdbCameraController(client, {
          devicePath: settings.camera_device,
          resolution: settings.camera_resolution,
          log: (...args: unknown[]) => this.log(...args),
        });
        client.start();
      }
    }

    if (ledChanged || connectionChanged) {
      const previousState = this.ledController?.getState();
      await this.ledController?.destroy().catch(() => undefined);
      this.ledController = this.createLedController(settings, this.adbClient, previousState);
    }

    if (cameraOrPresenceChanged || connectionChanged) {
      this.loggedCameraBusyFallback = false;
      this.lastCompanionMotionTimestamp = null;
      this.lastWebcamBuffer = null;
      this.lastWebcamAt = 0;
      await this.unsetWarning().catch(() => undefined);

      this.motionDetector?.updateConfig({
        sensitivity: settings.motion_sensitivity,
        cooldownMs: settings.motion_cooldown * 1000,
      });
      this.motionDetector?.reset();

      this.cameraController?.updateOptions({
        devicePath: settings.camera_device,
        resolution: settings.camera_resolution,
      });
      if (connectionChanged) {
        this.cameraController?.resetCache();
      }
      this.companionClient = this.createCompanionClient(settings);

      if (this.canRunPresenceLoop()) {
        this.restartPresenceLoop(true);
      } else {
        this.stopPresenceLoop();
        await this.syncCapability('alarm_motion', false);
      }

      // Immediately verify Companion API credentials when Companion settings were modified
      const companionTouched =
        changedKeys.includes('companion_password')
        || changedKeys.includes('companion_port')
        || (changedKeys.includes('camera_backend')
          && (settings.camera_backend === 'companion_fully' || settings.camera_backend === 'companion_wallpanel'));

      if (companionTouched && this.companionClient && (settings.companion_password || settings.camera_backend === 'companion_wallpanel')) {
        try {
          const info = await this.companionClient.getDeviceInfo();
          this.log(`Companion API verified (${this.companionClient.getType()}, version=${info.appVersion ?? 'unknown'})`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.error('Companion API verification failed:', msg);
          await this.setWarning(msg).catch(() => undefined);
          return msg;
        }
      }
    }
  }

  async onUninit(): Promise<void> {
    this.isUninitializing = true;
    await this.cleanup();
  }

  async onDeleted(): Promise<void> {
    this.isUninitializing = true;
    await this.cleanup();
    this.log(`Device "${this.getName()}" deleted`);
  }

  // --- Flow Card Action / Condition Methods ---

  public async setLedEffect(
    effect: LedEffectType,
    hexColor: string,
    speedMs?: number,
  ): Promise<void> {
    const led = this.requireLedController();
    const rgb = hexToRgb(hexColor);
    const currentDim = clampUnit(Number(this.getCapabilityValue('dim') ?? 1));
    const brightness = currentDim > 0 ? clampPercent(currentDim * 100) : 100;

    await led.setEffect(effect, {
      r: rgb.r,
      g: rgb.g,
      b: rgb.b,
      brightness,
      speedMs,
    });

    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    await this.syncCapability('onoff', true);
    await this.syncCapability('light_hue', Math.round(hsv.hue * 1000) / 1000);
    await this.syncCapability('light_saturation', Math.round(hsv.saturation * 1000) / 1000);
    if (currentDim <= 0) {
      await this.syncCapability('dim', 1);
    }
  }

  public async stopLedEffect(): Promise<void> {
    const led = this.requireLedController();
    await led.stopEffect();
  }

  public async notifyLed(
    hexColor: string,
    count: number,
    durationMs = 300,
  ): Promise<void> {
    const led = this.requireLedController();
    const rgb = hexToRgb(hexColor);
    await led.notify(rgb.r, rgb.g, rgb.b, count, durationMs);
  }

  public async launchApp(packageName: string): Promise<void> {
    const display = this.requireDisplayController();
    await display.launchApp(packageName);
  }

  public async openUrl(url: string): Promise<void> {
    const backend = this.currentSettings.camera_backend;
    const useCompanion =
      this.companionClient !== null
      && (backend === 'companion_fully'
        || backend === 'companion_wallpanel'
        || this.currentSettings.companion_password.length > 0);

    if (useCompanion && this.companionClient) {
      try {
        await this.companionClient.loadUrl(url);
        return;
      } catch (err) {
        this.log('Companion loadUrl failed, falling back to ADB VIEW intent:', err);
      }
    }

    const display = this.requireDisplayController();
    await display.openUrl(url);
  }

  public async restartApp(packageName: string): Promise<void> {
    const display = this.requireDisplayController();
    await display.restartApp(packageName);
  }

  public async rebootDisplay(): Promise<void> {
    const display = this.requireDisplayController();
    await display.reboot();
    this.stopPolling();
    if (!this.usesCompanionOnlyPresence()) {
      this.stopPresenceLoop();
    }
  }

  public async sendKeyEvent(keycode: number): Promise<void> {
    const display = this.requireDisplayController();
    await display.sendKeyEvent(keycode);
  }

  public async setOrientation(orientation: DisplayOrientation): Promise<void> {
    const display = this.requireDisplayController();
    await display.setOrientation(orientation);
  }

  public async setScreenTimeout(seconds: number): Promise<void> {
    const display = this.requireDisplayController();
    await display.setScreenTimeout(seconds);
  }

  public async setKioskScreensaver(active: boolean): Promise<void> {
    const companion = this.requireCompanionClient();
    await companion.setScreensaver(active);
  }

  public async speakAnnouncement(text: string, locale?: string): Promise<void> {
    const companion = this.requireCompanionClient();
    await companion.speak(text, locale);
  }

  /**
   * Temporarily pause active ADB connections/timers while a Homey Repair probe connects
   * so Android's single-client adbd daemon does not kick the repair probe during authorization.
   */
  public async pauseForRepair(): Promise<void> {
    this.stopPolling();
    if (!this.usesCompanionOnlyPresence()) {
      this.stopPresenceLoop();
    }
    if (this.adbClient) {
      await this.adbClient.disconnect().catch(() => undefined);
    }
  }

  /**
   * Resume background ADB reconnection if a Homey Repair probe fails or is cancelled.
   */
  public resumeFromRepair(): void {
    if (this.isUninitializing) {
      return;
    }
    if (this.adbClient) {
      this.adbClient.start();
    }
    if (this.canRunPresenceLoop()) {
      this.restartPresenceLoop(true);
    }
  }

  /**
   * Reconnects ADB & Companion clients immediately after a Homey Repair flow updates IP/port.
   */
  public async applyRepairedEndpoint(host: string, port: number): Promise<void> {
    this.currentSettings = { ...this.currentSettings, ip: host, port };
    this.stopPolling();
    this.stopPresenceLoop();
    this.temperatureMisses = 0;
    this.luminanceMisses = 0;
    this.lastForegroundApp = null;
    await this.unsetWarning().catch(() => undefined);

    if (this.adbClient) {
      this.cameraController?.resetCache();
      await this.adbClient.updateEndpoint(host, port);
    } else {
      const client = this.setupAdbClient(this.currentSettings);
      this.displayController = new DisplayController(client, {
        log: (...args: unknown[]) => this.log(...args),
      });
      this.cameraController = new AdbCameraController(client, {
        devicePath: this.currentSettings.camera_device,
        resolution: this.currentSettings.camera_resolution,
        log: (...args: unknown[]) => this.log(...args),
      });
      const prevLed = this.ledController?.getState();
      await this.ledController?.destroy().catch(() => undefined);
      this.ledController = this.createLedController(this.currentSettings, client, prevLed);
      await client.connect();
    }

    this.companionClient = this.createCompanionClient(this.currentSettings);
    if (this.canRunPresenceLoop()) {
      this.restartPresenceLoop(true);
    }
  }

  /**
   * Capture a fresh display screenshot on demand (`screencap -p`) and update Homey's screenshot Image.
   */
  public async refreshScreenshot(): Promise<void> {
    const pngBuffer = await this.captureScreenshotPng();
    this.lastScreenshotBuffer = pngBuffer;
    this.lastScreenshotAt = Date.now();

    if (this.screenshotImage) {
      await this.screenshotImage.update();
    }
  }

  /**
   * Capture a fresh webcam JPEG photo via ADB V4L2 or Companion API and update Homey's webcam Image.
   */
  public async refreshWebcamSnapshot(): Promise<void> {
    try {
      const jpegBuffer = await this.captureWebcamJpeg();
      this.lastWebcamBuffer = jpegBuffer;
      this.lastWebcamAt = Date.now();
      void this.unsetWarning().catch(() => undefined);

      if (this.webcamImage) {
        await this.webcamImage.update();
      }
    } catch (err) {
      const warning = err instanceof CameraBusyError
        ? this.formatCameraBusyWarning(err)
        : (err instanceof Error ? err.message : String(err));
      void this.setWarning(warning).catch(() => undefined);
      throw err;
    }
  }

  public isScreenOn(): boolean {
    return Boolean(this.getCapabilityValue('onoff.screen'));
  }

  public isMotionDetected(): boolean {
    return Boolean(this.getCapabilityValue('alarm_motion'));
  }

  public async isAppInForeground(packageName: string): Promise<boolean> {
    const expected = validatePackageName(packageName);
    if (!this.cameraController) {
      throw new Error('ADB controller is not initialized');
    }
    const current = await this.cameraController.getForegroundApp();
    return current === expected;
  }

  // --- Internal Lifecycle & Capability Handling ---

  protected async cleanup(): Promise<void> {
    this.stopPolling();
    this.stopPresenceLoop();

    if (this.screenshotImage) {
      const img = this.screenshotImage;
      this.screenshotImage = null;
      await img.unregister().catch((err: unknown) => {
        this.error('Error unregistering screenshot image:', err);
      });
    }
    this.lastScreenshotBuffer = null;

    if (this.webcamImage) {
      const img = this.webcamImage;
      this.webcamImage = null;
      await img.unregister().catch((err: unknown) => {
        this.error('Error unregistering webcam image:', err);
      });
    }
    this.lastWebcamBuffer = null;

    if (this.ledController) {
      await this.ledController.destroy().catch((err: unknown) => {
        this.error('Error destroying LedController:', err);
      });
      this.ledController = null;
    }

    this.displayController = null;
    this.cameraController = null;
    this.companionClient = null;
    this.motionDetector?.reset();

    if (this.adbClient) {
      await this.adbClient.destroy().catch((err: unknown) => {
        this.error('Error destroying AdbClient:', err);
      });
      this.adbClient = null;
    }
  }

  protected async initializeScreenshotImage(): Promise<void> {
    try {
      const image = await this.homey.images.createImage();
      image.setStream(async (stream: NodeJS.WritableStream) => {
        const now = Date.now();
        let buffer = this.lastScreenshotBuffer;

        if (!buffer || now - this.lastScreenshotAt > IMAGE_CACHE_TTL_MS) {
          buffer = await this.captureScreenshotPng();
          this.lastScreenshotBuffer = buffer;
          this.lastScreenshotAt = Date.now();
        }

        await pipeline(Readable.from([buffer]), stream);
      });

      this.screenshotImage = image;
      await this.setCameraImage(
        'screenshot',
        this.homey.__('device.screenshot_title'),
        image,
      );
    } catch (err) {
      this.error('Failed to initialize screenshot image:', err);
    }
  }

  protected async initializeWebcamImage(): Promise<void> {
    try {
      const image = await this.homey.images.createImage();
      image.setStream(async (stream: NodeJS.WritableStream) => {
        const now = Date.now();
        let buffer = this.lastWebcamBuffer;

        if (!buffer || now - this.lastWebcamAt > IMAGE_CACHE_TTL_MS) {
          try {
            buffer = await this.captureWebcamJpeg();
            this.lastWebcamBuffer = buffer;
            this.lastWebcamAt = Date.now();
            void this.unsetWarning().catch(() => undefined);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            this.error('Webcam snapshot failed:', msg);
            const warning = err instanceof CameraBusyError
              ? this.formatCameraBusyWarning(err)
              : msg;
            void this.setWarning(warning).catch(() => undefined);
            throw err;
          }
        }

        await pipeline(Readable.from([buffer]), stream);
      });

      this.webcamImage = image;
      await this.setCameraImage(
        'webcam',
        this.homey.__('device.webcam_title'),
        image,
      );
    } catch (err) {
      this.error('Failed to initialize webcam image:', err);
    }
  }

  protected async captureScreenshotPng(): Promise<Buffer> {
    if (this.inFlightScreenshot) {
      return this.inFlightScreenshot;
    }
    const display = this.requireDisplayController();
    const capture = display.takeScreenshot();
    this.inFlightScreenshot = capture;
    try {
      return await capture;
    } finally {
      if (this.inFlightScreenshot === capture) {
        this.inFlightScreenshot = null;
      }
    }
  }

  protected async captureWebcamJpeg(): Promise<Buffer> {
    if (this.inFlightWebcam) {
      return this.inFlightWebcam;
    }
    const capture = this.performCaptureWebcamJpeg();
    this.inFlightWebcam = capture;
    try {
      return await capture;
    } finally {
      if (this.inFlightWebcam === capture) {
        this.inFlightWebcam = null;
      }
    }
  }

  protected async performCaptureWebcamJpeg(): Promise<Buffer> {
    const backend = this.currentSettings.camera_backend;
    if (backend === 'disabled') {
      throw new Error(this.homey.__('device.error_webcam_disabled'));
    }
    if (backend === 'adb_activity') {
      throw new Error(this.homey.__('device.error_webcam_activity_only'));
    }

    if (backend === 'companion_fully' || backend === 'companion_wallpanel') {
      if (!this.companionClient) {
        throw new Error(this.homey.__('device.error_companion_not_configured'));
      }
      return this.companionClient.getCamshot();
    }

    let companionError: Error | null = null;
    if (backend === 'auto' && this.companionClient && this.currentSettings.companion_password.length > 0) {
      try {
        return await this.companionClient.getCamshot();
      } catch (err) {
        companionError = err instanceof Error ? err : new Error(String(err));
        this.log('Auto webcam: Companion getCamshot failed, trying ADB V4L2 fallback:', companionError.message);
      }
    }

    if (!this.cameraController) {
      if (companionError) {
        throw companionError;
      }
      throw new Error('ADB camera controller is not initialized');
    }

    try {
      return await this.cameraController.captureJpeg();
    } catch (adbErr) {
      // If Companion password was already configured and ADB failed with EBUSY,
      // surface the actual Companion API error instead of telling the user to enter a password!
      if (companionError && adbErr instanceof CameraBusyError) {
        throw companionError;
      }
      throw adbErr;
    }
  }

  protected setupAdbClient(settings: SignageDeviceSettings): AdbClient {
    const app = this.homey.app as unknown as IiyamaSignageApp;
    const keyStore: KeyStore = app.getKeyStore();

    const client = new AdbClient({
      host: settings.ip,
      port: settings.port,
      keyStore,
      autoReconnect: true,
      onConnected: () => {
        if (this.isUninitializing) {
          return;
        }
        const endpoint = client.getEndpoint();
        this.log(`ADB connected to ${endpoint.host}:${endpoint.port}`);
        void this.setAvailable().catch((err: unknown) => this.error('setAvailable failed:', err));
        this.restartPolling(true);
        if (this.canRunPresenceLoop()) {
          this.restartPresenceLoop(true);
        }
      },
      onDisconnected: (reason: string) => {
        if (this.isUninitializing) {
          return;
        }
        this.log(`ADB disconnected: ${reason}`);
        this.stopPolling();
        if (!this.canRunPresenceLoop()) {
          this.stopPresenceLoop();
        }
        void this.setUnavailable(reason || this.homey.__('device.unavailable_disconnected'))
          .catch((err: unknown) => this.error('setUnavailable failed:', err));
      },
      log: (...args: unknown[]) => this.log(...args),
    });

    this.adbClient = client;
    return client;
  }

  protected registerCapabilityListeners(): void {
    // Primary LED ring capabilities
    this.registerCapabilityListener('onoff', async (value: boolean) => {
      await this.handleLedPower(Boolean(value));
    });

    this.registerMultipleCapabilityListener(
      ['dim', 'light_hue', 'light_saturation'],
      async (values: Record<string, unknown>) => {
        await this.handleLedColorChange(values);
      },
      COLOR_DEBOUNCE_MS,
    );

    // Sub-capabilities: Screen & Audio (excluded from "turn off all lights")
    this.registerCapabilityListener('onoff.screen', async (value: boolean) => {
      const display = this.requireDisplayController();
      await display.setScreenPower(Boolean(value));
    });

    this.registerMultipleCapabilityListener(
      ['dim.screen'],
      async (values: Record<string, unknown>) => {
        const display = this.requireDisplayController();
        const level = clampUnit(Number(values['dim.screen'] ?? 0.5));
        await display.setScreenBrightness(level);
      },
      SLIDER_DEBOUNCE_MS,
    );

    this.registerMultipleCapabilityListener(
      ['volume_set'],
      async (values: Record<string, unknown>) => {
        const display = this.requireDisplayController();
        const level = clampUnit(Number(values.volume_set ?? 0));
        await display.setVolume(level);
        await this.syncCapability('volume_mute', level <= 0);
      },
      SLIDER_DEBOUNCE_MS,
    );

    this.registerCapabilityListener('volume_up', async () => {
      const display = this.requireDisplayController();
      const updated = await display.stepVolume(1);
      if (updated) {
        await this.syncCapability('volume_set', updated.level);
        await this.syncCapability('volume_mute', updated.muted);
      }
    });

    this.registerCapabilityListener('volume_down', async () => {
      const display = this.requireDisplayController();
      const updated = await display.stepVolume(-1);
      if (updated) {
        await this.syncCapability('volume_set', updated.level);
        await this.syncCapability('volume_mute', updated.muted);
      }
    });

    this.registerCapabilityListener('volume_mute', async (value: boolean) => {
      const display = this.requireDisplayController();
      const muted = Boolean(value);
      await display.setMute(muted);
      const updated = await display.getVolumeStatus().catch(() => null);
      if (updated) {
        await this.syncCapability('volume_set', updated.level);
      }
    });
  }

  // --- Display & Diagnostics Polling Loop ---

  protected restartPolling(runImmediately = false): void {
    this.stopPolling();
    if (this.isUninitializing) {
      return;
    }

    const delayMs = runImmediately ? 500 : this.pollIntervalMs;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.executePollCycle();
    }, delayMs);
  }

  protected stopPolling(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  protected async executePollCycle(): Promise<void> {
    if (this.isUninitializing || this.pollInProgress) {
      return;
    }
    if (!this.displayController || !this.adbClient?.isConnected()) {
      return;
    }

    this.pollInProgress = true;
    try {
      const status = await this.displayController.pollDisplayStatus();

      if (status.screenOn !== null) {
        await this.syncCapability('onoff.screen', status.screenOn);
      }
      if (status.screenBrightness !== null) {
        await this.syncCapability('dim.screen', status.screenBrightness);
      }
      if (status.volume !== null) {
        await this.syncCapability('volume_set', status.volume.level);
        await this.syncCapability('volume_mute', status.volume.muted);
      }

      await this.pollDiagnostics();
      await this.pollForegroundApp();
    } catch (err) {
      this.error('Status poll cycle failed:', err);
    } finally {
      this.pollInProgress = false;
      if (!this.isUninitializing && this.adbClient?.isConnected()) {
        this.restartPolling(false);
      }
    }
  }

  protected async pollDiagnostics(): Promise<void> {
    if (!this.displayController) {
      return;
    }

    if (this.hasCapability('measure_temperature') || this.temperatureMisses < MAX_MISSING_SENSOR_PROBES) {
      const temp = await this.displayController.readTemperature().catch(() => null);
      if (temp !== null) {
        this.temperatureMisses = 0;
        if (!this.hasCapability('measure_temperature')) {
          await this.addCapability('measure_temperature').catch((err: unknown) => {
            this.error('Failed to add measure_temperature capability:', err);
          });
        }
        await this.syncCapability('measure_temperature', temp);
      } else {
        this.temperatureMisses += 1;
      }
    }

    if (this.hasCapability('measure_luminance') || this.luminanceMisses < MAX_MISSING_SENSOR_PROBES) {
      const lux = await this.displayController.readLuminance().catch(() => null);
      if (lux !== null) {
        this.luminanceMisses = 0;
        if (!this.hasCapability('measure_luminance')) {
          await this.addCapability('measure_luminance').catch((err: unknown) => {
            this.error('Failed to add measure_luminance capability:', err);
          });
        }
        await this.syncCapability('measure_luminance', lux);
      } else {
        this.luminanceMisses += 1;
      }
    }
  }

  protected async pollForegroundApp(): Promise<void> {
    if (!this.cameraController) {
      return;
    }

    const current = await this.cameraController.getForegroundApp().catch(() => null);
    if (!current) {
      return;
    }

    const previous = this.lastForegroundApp;
    this.lastForegroundApp = current;

    if (previous !== current) {
      await this.setStoreValue('foregroundApp', current).catch(() => undefined);
    }

    // Only trigger after baseline is established so app startup does not fire spurious Flows
    if (previous !== null && previous !== current) {
      this.log(`Foreground app changed: ${previous} -> ${current}`);
      try {
        await this.homey.flow
          .getDeviceTriggerCard('foreground_app_changed')
          .trigger(this, {
            package_name: current,
            previous_package_name: previous,
          });
      } catch (err) {
        this.error('Failed to trigger foreground_app_changed card:', err);
      }
    }
  }

  protected usesCompanionOnlyPresence(): boolean {
    const backend = this.currentSettings.camera_backend;
    return (
      backend === 'companion_fully'
      || backend === 'companion_wallpanel'
      || (backend === 'auto' && this.currentSettings.companion_password.length > 0)
    );
  }

  protected canRunPresenceLoop(): boolean {
    if (
      this.isUninitializing
      || !this.currentSettings.presence_enabled
      || this.currentSettings.camera_backend === 'disabled'
    ) {
      return false;
    }
    if (this.usesCompanionOnlyPresence()) {
      return this.companionClient !== null;
    }
    return Boolean(this.adbClient?.isConnected());
  }

  // --- Webcam Motion & Presence Detection Loop ---

  protected restartPresenceLoop(runImmediately = false): void {
    this.stopPresenceLoop();
    if (!this.canRunPresenceLoop()) {
      return;
    }

    const delayMs = runImmediately ? 1000 : this.currentSettings.presence_interval * 1000;
    this.presenceTimer = setTimeout(() => {
      this.presenceTimer = null;
      void this.executePresenceCycle();
    }, delayMs);
  }

  protected stopPresenceLoop(): void {
    if (this.presenceTimer !== null) {
      clearTimeout(this.presenceTimer);
      this.presenceTimer = null;
    }
  }

  protected async executePresenceCycle(): Promise<void> {
    if (this.isUninitializing || this.presenceInProgress || !this.motionDetector) {
      return;
    }
    if (!this.currentSettings.presence_enabled || this.currentSettings.camera_backend === 'disabled') {
      return;
    }

    this.presenceInProgress = true;
    try {
      const backend = this.currentSettings.camera_backend;

      if (backend === 'adb_activity') {
        await this.pollAdbActivityPresence();
      } else if (backend === 'companion_fully' || backend === 'companion_wallpanel') {
        await this.pollCompanionPresence();
      } else if (backend === 'adb_v4l2') {
        await this.pollAdbCameraMotion(false);
      } else {
        // Auto mode: Companion API if password configured, else ADB V4L2 with graceful touch fallback
        if (this.companionClient && this.currentSettings.companion_password) {
          await this.pollCompanionPresence();
        } else {
          await this.pollAdbCameraMotion(true);
        }
      }
    } catch (err) {
      this.log('Presence/motion cycle error:', err instanceof Error ? err.message : String(err));
    } finally {
      this.presenceInProgress = false;
      if (this.canRunPresenceLoop()) {
        this.restartPresenceLoop(false);
      }
    }
  }

  protected async pollAdbCameraMotion(fallbackToActivityOnBusy: boolean): Promise<void> {
    if (!this.cameraController || !this.motionDetector) {
      return;
    }

    try {
      const jpeg = await this.cameraController.captureJpeg(10000);
      this.loggedCameraBusyFallback = false;
      this.lastWebcamBuffer = jpeg;
      this.lastWebcamAt = Date.now();

      const evalResult = this.motionDetector.processJpegFrame(jpeg);
      await this.syncCapability('alarm_motion', evalResult.active);

      if (evalResult.triggered) {
        this.log(
          `Motion detected via ADB V4L2 (changed=${(evalResult.changedRatio * 100).toFixed(1)}%, mad=${evalResult.meanAbsDiff.toFixed(1)})`,
        );
      }
    } catch (err) {
      if (err instanceof CameraBusyError && fallbackToActivityOnBusy) {
        if (!this.loggedCameraBusyFallback) {
          this.loggedCameraBusyFallback = true;
          this.log(
            `Presence auto-fallback: ${err.message} — falling back to ADB touch/activity presence.`,
          );
        }
        await this.pollAdbActivityPresence();
        return;
      }
      throw err;
    }
  }

  protected async pollAdbActivityPresence(): Promise<void> {
    if (!this.cameraController || !this.motionDetector) {
      return;
    }

    const activity = await this.cameraController.readUserActivityPresence();
    if (!activity) {
      return;
    }

    const evalResult = this.motionDetector.processUserActivity(
      activity.lastActivityMs,
      activity.idleMs,
    );
    await this.syncCapability('alarm_motion', evalResult.active);
  }

  protected async pollCompanionPresence(): Promise<void> {
    if (!this.companionClient || !this.motionDetector) {
      return;
    }

    // Check companion telemetry first (fast, low CPU)
    const info = await this.companionClient.getDeviceInfo();

    let detectedFromTelemetry = false;
    if (info.motionDetected === true) {
      detectedFromTelemetry = true;
    } else if (info.lastMotionMs !== undefined) {
      if (
        this.lastCompanionMotionTimestamp !== null
        && info.lastMotionMs > this.lastCompanionMotionTimestamp
      ) {
        detectedFromTelemetry = true;
      }
      this.lastCompanionMotionTimestamp = info.lastMotionMs;
    }

    if (detectedFromTelemetry) {
      const evalResult = this.motionDetector.processExternalMotion(true);
      await this.syncCapability('alarm_motion', evalResult.active);
      return;
    }

    // Also run visual frame-diff on Companion camshot if available (sharing in-flight capture)
    try {
      const capture = this.inFlightWebcam ?? this.companionClient.getCamshot();
      const ownsCapture = this.inFlightWebcam === null;
      if (ownsCapture) {
        this.inFlightWebcam = capture;
      }
      let jpeg: Buffer;
      try {
        jpeg = await capture;
      } finally {
        if (ownsCapture && this.inFlightWebcam === capture) {
          this.inFlightWebcam = null;
        }
      }
      this.lastWebcamBuffer = jpeg;
      this.lastWebcamAt = Date.now();
      const evalResult = this.motionDetector.processJpegFrame(jpeg);
      await this.syncCapability('alarm_motion', evalResult.active);
    } catch {
      // If camshot isn't enabled in companion app, still honor cooldown expiry
      const evalResult = this.motionDetector.processExternalMotion(false);
      await this.syncCapability('alarm_motion', evalResult.active);
    }
  }

  // --- Controller Factories & Settings ---

  protected createCompanionClient(settings: SignageDeviceSettings): CompanionApiClient | null {
    if (!settings.ip) {
      return null;
    }
    const hasPassword = settings.companion_password.length > 0;
    const isWallPanel =
      settings.camera_backend === 'companion_wallpanel'
      || (settings.camera_backend !== 'companion_fully' && hasPassword && settings.companion_port === 2971);

    if (isWallPanel) {
      return new CompanionApiClient({
        type: 'wallpanel',
        host: settings.ip,
        port: settings.companion_port || 2971,
        password: settings.companion_password,
        log: (...args: unknown[]) => this.log('[Companion]', ...args),
      });
    }
    if (settings.camera_backend === 'companion_fully' || settings.camera_backend === 'auto' || hasPassword) {
      return new CompanionApiClient({
        type: 'fully',
        host: settings.ip,
        port: settings.companion_port || 2323,
        password: settings.companion_password,
        log: (...args: unknown[]) => this.log('[Companion]', ...args),
      });
    }
    return null;
  }

  protected validateSettings(settings: SignageDeviceSettings): void {
    if (settings.ip) {
      validateHost(settings.ip);
    }
    validatePort(settings.port);
    validatePort(settings.companion_port);

    if (settings.camera_device) {
      validateVideoDevicePath(settings.camera_device);
    }

    if (settings.led_backend === 'sysfs') {
      const r = validateSysfsPath(settings.sysfs_path_r);
      const g = validateSysfsPath(settings.sysfs_path_g);
      const b = validateSysfsPath(settings.sysfs_path_b);
      if (!r && !g && !b) {
        throw new Error(
          'Sysfs LED backend requires at least one valid path under /sys/ (sysfs_path_r, sysfs_path_g, or sysfs_path_b).',
        );
      }
    }

    if (settings.led_backend === 'command') {
      if (settings.cmd_led_on) {
        validateCommandTemplate(settings.cmd_led_on);
      }
      if (settings.cmd_led_off) {
        validateCommandTemplate(settings.cmd_led_off);
      }
      if (settings.cmd_led_rgb) {
        validateCommandTemplate(settings.cmd_led_rgb);
      }
      if (!settings.cmd_led_rgb && (!settings.cmd_led_on || !settings.cmd_led_off)) {
        throw new Error(
          'Custom Command LED backend requires cmd_led_rgb (or both cmd_led_on and cmd_led_off).',
        );
      }
    }
  }

  protected createLedControllerSafe(
    settings: SignageDeviceSettings,
    adb: AdbClient | null,
    previousState?: Partial<LedState>,
  ): LedController {
    try {
      return this.createLedController(settings, adb, previousState);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.error('Invalid persisted LED backend settings; falling back to dryrun:', msg);
      void this.setWarning(msg).catch(() => undefined);
      return new DryRunLedController({
        initialState: previousState ?? this.getLedStateFromCapabilities(),
        log: (...args: unknown[]) => this.log(...args),
      });
    }
  }

  protected createLedController(
    settings: SignageDeviceSettings,
    adb: AdbClient | null,
    previousState?: Partial<LedState>,
  ): LedController {
    const initialState: Partial<LedState> = previousState ?? this.getLedStateFromCapabilities();
    const log = (...args: unknown[]): void => this.log(...args);

    if (settings.led_backend === 'elc_ledjni' && adb) {
      return new ElcLedJniController(adb, { initialState, log });
    }

    if (settings.led_backend === 'sysfs' && adb) {
      return new SysfsLedController(
        adb,
        {
          pathR: settings.sysfs_path_r,
          pathG: settings.sysfs_path_g,
          pathB: settings.sysfs_path_b,
        },
        { initialState, log },
      );
    }

    if (settings.led_backend === 'command' && adb) {
      return new CommandLedController(
        adb,
        {
          cmdOn: settings.cmd_led_on,
          cmdOff: settings.cmd_led_off,
          cmdRgb: settings.cmd_led_rgb,
        },
        { initialState, log },
      );
    }

    return new DryRunLedController({ initialState, log });
  }

  protected async handleLedPower(on: boolean): Promise<void> {
    const led = this.requireLedController();
    await led.setPower(on);

    if (on) {
      const currentDim = clampUnit(Number(this.getCapabilityValue('dim') ?? 0));
      const restoredBrightness = led.getState().brightness;
      if (currentDim <= 0 && restoredBrightness > 0) {
        await this.syncCapability('dim', Math.round(restoredBrightness) / 100);
      }
    }
  }

  protected async handleLedColorChange(values: Record<string, unknown>): Promise<void> {
    const led = this.requireLedController();

    const hue = clampUnit(
      typeof values.light_hue === 'number'
        ? values.light_hue
        : Number(this.getCapabilityValue('light_hue') ?? 0),
    );
    const saturation = clampUnit(
      typeof values.light_saturation === 'number'
        ? values.light_saturation
        : Number(this.getCapabilityValue('light_saturation') ?? 0),
    );
    const dim = clampUnit(
      typeof values.dim === 'number'
        ? values.dim
        : Number(this.getCapabilityValue('dim') ?? 1),
    );

    const rgb = hsvToRgb(hue, saturation, 1);
    const brightness = clampPercent(dim * 100);

    await led.setColor(rgb.r, rgb.g, rgb.b, brightness);
    await this.syncCapability('onoff', brightness > 0);
  }

  protected requireLedController(): LedController {
    if (!this.ledController) {
      throw new Error('LED controller is not initialized');
    }
    return this.ledController;
  }

  protected requireDisplayController(): DisplayController {
    if (!this.displayController) {
      throw new Error('Display controller is not initialized (check IP address in settings)');
    }
    return this.displayController;
  }

  protected requireCompanionClient(): CompanionApiClient {
    if (!this.companionClient) {
      throw new Error(this.homey.__('device.error_companion_not_configured'));
    }
    if (this.companionClient.getType() !== 'wallpanel' && !this.currentSettings.companion_password) {
      throw new Error(this.homey.__('device.error_companion_not_configured'));
    }
    return this.companionClient;
  }

  protected formatCameraBusyWarning(err: CameraBusyError): string {
    return this.homey.__('device.warning_camera_busy', {
      device: err.devicePath,
      holder: err.holderPackage || 'another app',
    });
  }

  protected async syncCapability(capabilityId: string, value: unknown): Promise<void> {
    if (!this.hasCapability(capabilityId)) {
      return;
    }
    if (this.getCapabilityValue(capabilityId) === value) {
      return;
    }
    await this.setCapabilityValue(capabilityId, value).catch((err: unknown) => {
      this.error(`Failed to update capability "${capabilityId}":`, err);
    });
  }

  protected readSettings(): SignageDeviceSettings {
    return this.parseSettings(this.getSettings());
  }

  protected parseSettings(raw: Record<string, unknown>): SignageDeviceSettings {
    const backendRaw = String(raw.led_backend ?? 'dryrun');
    const ledBackend: LedBackendType =
      backendRaw === 'elc_ledjni' || backendRaw === 'sysfs' || backendRaw === 'command'
        ? backendRaw
        : 'dryrun';

    const camBackendRaw = String(raw.camera_backend ?? 'auto');
    const cameraBackend: CameraBackendType =
      camBackendRaw === 'adb_v4l2'
      || camBackendRaw === 'adb_activity'
      || camBackendRaw === 'companion_fully'
      || camBackendRaw === 'companion_wallpanel'
      || camBackendRaw === 'disabled'
        ? camBackendRaw
        : 'auto';

    return {
      ip: typeof raw.ip === 'string' ? raw.ip.trim() : '',
      port: Number(raw.port ?? 5555) || 5555,
      poll_interval: Math.max(10, Math.min(300, Number(raw.poll_interval ?? 30) || 30)),
      led_backend: ledBackend,
      sysfs_path_r: typeof raw.sysfs_path_r === 'string' ? raw.sysfs_path_r.trim() : '',
      sysfs_path_g: typeof raw.sysfs_path_g === 'string' ? raw.sysfs_path_g.trim() : '',
      sysfs_path_b: typeof raw.sysfs_path_b === 'string' ? raw.sysfs_path_b.trim() : '',
      cmd_led_on: typeof raw.cmd_led_on === 'string' ? raw.cmd_led_on.trim() : '',
      cmd_led_off: typeof raw.cmd_led_off === 'string' ? raw.cmd_led_off.trim() : '',
      cmd_led_rgb: typeof raw.cmd_led_rgb === 'string' ? raw.cmd_led_rgb.trim() : '',
      camera_backend: cameraBackend,
      camera_device: typeof raw.camera_device === 'string' ? raw.camera_device.trim() : '',
      camera_resolution: typeof raw.camera_resolution === 'string' ? raw.camera_resolution.trim() : '640x480',
      presence_enabled: Boolean(raw.presence_enabled ?? false),
      presence_interval: Math.max(2, Math.min(60, Number(raw.presence_interval ?? 5) || 5)),
      motion_sensitivity: Math.max(1, Math.min(100, Number(raw.motion_sensitivity ?? 50) || 50)),
      motion_cooldown: Math.max(10, Math.min(600, Number(raw.motion_cooldown ?? 60) || 60)),
      companion_port: Math.max(1, Math.min(65535, Number(raw.companion_port ?? 2323) || 2323)),
      companion_password: typeof raw.companion_password === 'string' ? raw.companion_password : '',
    };
  }

  protected async ensureRequiredCapabilities(): Promise<void> {
    for (const cap of REQUIRED_CAPABILITIES) {
      if (!this.hasCapability(cap)) {
        await this.addCapability(cap).catch((err: unknown) => {
          this.error(`Failed to add capability "${cap}":`, err);
        });
      }
    }
  }

  protected async initializeDefaultCapabilities(): Promise<void> {
    const defaults: Record<string, unknown> = {
      onoff: false,
      dim: 1,
      light_hue: 0,
      light_saturation: 0,
      'onoff.screen': true,
      'dim.screen': 0.5,
      volume_set: 0.5,
      volume_mute: false,
      alarm_motion: false,
    };

    for (const [cap, defaultVal] of Object.entries(defaults)) {
      if (this.hasCapability(cap) && this.getCapabilityValue(cap) === null) {
        await this.setCapabilityValue(cap, defaultVal).catch(() => undefined);
      }
    }
  }

  protected getLedStateFromCapabilities(): Partial<LedState> {
    const on = Boolean(this.getCapabilityValue('onoff') ?? false);
    const dim = clampUnit(Number(this.getCapabilityValue('dim') ?? 1));
    const hue = clampUnit(Number(this.getCapabilityValue('light_hue') ?? 0));
    const saturation = clampUnit(Number(this.getCapabilityValue('light_saturation') ?? 0));
    const rgb = hsvToRgb(hue, saturation, 1);

    return {
      on,
      r: rgb.r,
      g: rgb.g,
      b: rgb.b,
      brightness: clampPercent(dim * 100),
      effect: 'solid',
    };
  }
}

export = SignageDisplayDevice;
