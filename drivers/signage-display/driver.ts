import Homey from 'homey';
import type PairSession from 'homey/lib/PairSession';
import { AdbClient, validateHost, validatePort } from '../../lib/adb/AdbClient.js';
import type { KeyStore } from '../../lib/adb/KeyStore.js';
import {
  scanLocalNetworkForAdbDevices,
  type DiscoveredAdbDevice,
  type PairedDeviceMetadata,
  type ScanProgress,
} from '../../lib/adb/NetworkScanner.js';
import type { DisplayOrientation } from '../../lib/display/DisplayController.js';
import type { LedEffectType } from '../../lib/led/LedController.js';
import type IiyamaSignageApp = require('../../app.js');
import type SignageDisplayDevice = require('./device.js');

interface PairConnectPayload {
  ip?: string;
  port?: number | string;
  name?: string;
}

interface PairScanPayload {
  port?: number | string;
  subnet?: string;
}

const PAIR_AUTH_TIMEOUT_MS = 60000;
const PAIR_CONNECT_TIMEOUT_MS = 10000;

class SignageDisplayDriver extends Homey.Driver {
  async onInit(): Promise<void> {
    this.registerFlowCards();
    this.log('SignageDisplayDriver initialized');
  }

  private registerFlowCards(): void {
    // Action: led_set_effect
    this.homey.flow.getActionCard('led_set_effect').registerRunListener(
      async (args: {
        device: SignageDisplayDevice;
        effect: LedEffectType;
        color: string;
        speed?: number;
      }) => {
        const speedMs = typeof args.speed === 'number' && Number.isFinite(args.speed)
          ? args.speed
          : undefined;
        await args.device.setLedEffect(args.effect, args.color, speedMs);
      },
    );

    // Action: led_notify
    this.homey.flow.getActionCard('led_notify').registerRunListener(
      async (args: {
        device: SignageDisplayDevice;
        color: string;
        count: number;
        duration?: number;
      }) => {
        const durationMs = typeof args.duration === 'number' && Number.isFinite(args.duration)
          ? args.duration
          : 300;
        await args.device.notifyLed(args.color, args.count, durationMs);
      },
    );

    // Action: screen_launch_app
    this.homey.flow.getActionCard('screen_launch_app').registerRunListener(
      async (args: { device: SignageDisplayDevice; package_name: string }) => {
        await args.device.launchApp(args.package_name);
      },
    );

    // Action: screen_open_url
    this.homey.flow.getActionCard('screen_open_url').registerRunListener(
      async (args: { device: SignageDisplayDevice; url: string }) => {
        await args.device.openUrl(args.url);
      },
    );

    // Action: screen_restart_app
    this.homey.flow.getActionCard('screen_restart_app').registerRunListener(
      async (args: { device: SignageDisplayDevice; package_name: string }) => {
        await args.device.restartApp(args.package_name);
      },
    );

    // Action: screen_reboot
    this.homey.flow.getActionCard('screen_reboot').registerRunListener(
      async (args: { device: SignageDisplayDevice }) => {
        await args.device.rebootDisplay();
      },
    );

    // Action: screen_take_screenshot
    this.homey.flow.getActionCard('screen_take_screenshot').registerRunListener(
      async (args: { device: SignageDisplayDevice }) => {
        await args.device.refreshScreenshot();
      },
    );

    // Action: camera_take_snapshot
    this.homey.flow.getActionCard('camera_take_snapshot').registerRunListener(
      async (args: { device: SignageDisplayDevice }) => {
        await args.device.refreshWebcamSnapshot();
      },
    );

    // Action: led_stop_effect
    this.homey.flow.getActionCard('led_stop_effect').registerRunListener(
      async (args: { device: SignageDisplayDevice }) => {
        await args.device.stopLedEffect();
      },
    );

    // Action: screen_send_keyevent
    this.homey.flow.getActionCard('screen_send_keyevent').registerRunListener(
      async (args: { device: SignageDisplayDevice; keycode: number }) => {
        await args.device.sendKeyEvent(args.keycode);
      },
    );

    // Action: screen_set_orientation
    this.homey.flow.getActionCard('screen_set_orientation').registerRunListener(
      async (args: { device: SignageDisplayDevice; orientation: DisplayOrientation }) => {
        await args.device.setOrientation(args.orientation);
      },
    );

    // Action: screen_set_timeout
    this.homey.flow.getActionCard('screen_set_timeout').registerRunListener(
      async (args: { device: SignageDisplayDevice; seconds: number }) => {
        await args.device.setScreenTimeout(args.seconds);
      },
    );

    // Action: kiosk_screensaver
    this.homey.flow.getActionCard('kiosk_screensaver').registerRunListener(
      async (args: { device: SignageDisplayDevice; action: 'start' | 'stop' }) => {
        await args.device.setKioskScreensaver(args.action === 'start');
      },
    );

    // Action: screen_speak
    this.homey.flow.getActionCard('screen_speak').registerRunListener(
      async (args: { device: SignageDisplayDevice; text: string; locale?: string }) => {
        await args.device.speakAnnouncement(args.text, args.locale);
      },
    );

    // Condition: screen_is_on
    this.homey.flow.getConditionCard('screen_is_on').registerRunListener(
      async (args: { device: SignageDisplayDevice }) => {
        return args.device.isScreenOn();
      },
    );

    // Condition: motion_is_detected
    this.homey.flow.getConditionCard('motion_is_detected').registerRunListener(
      async (args: { device: SignageDisplayDevice }) => {
        return args.device.isMotionDetected();
      },
    );

    // Condition: app_is_foreground
    this.homey.flow.getConditionCard('app_is_foreground').registerRunListener(
      async (args: { device: SignageDisplayDevice; package_name: string }) => {
        return args.device.isAppInForeground(args.package_name);
      },
    );
  }

  async onPair(session: PairSession): Promise<void> {
    let activeScanAbort: AbortController | null = null;
    let activeConnectClient: AdbClient | null = null;
    let sessionClosed = false;

    const abortActiveScan = (): void => {
      if (activeScanAbort) {
        activeScanAbort.abort();
        activeScanAbort = null;
      }
    };

    const abortActiveConnect = (): void => {
      if (activeConnectClient) {
        const client = activeConnectClient;
        activeConnectClient = null;
        void client.destroy().catch(() => undefined);
      }
    };

    session.setHandler('disconnect', async () => {
      sessionClosed = true;
      abortActiveScan();
      abortActiveConnect();
    });

    session.setHandler('cancel_scan', async () => {
      abortActiveScan();
      return { cancelled: true };
    });

    session.setHandler('scan_network', async (payload?: PairScanPayload) => {
      abortActiveScan();

      const port = validatePort(Number(payload?.port ?? 5555));
      const subnet = typeof payload?.subnet === 'string' ? payload.subnet.trim() : '';

      const app = this.homey.app as unknown as IiyamaSignageApp;
      const keyStore: KeyStore = app.getKeyStore();

      const homeyLocalAddress = await this.homey.cloud.getLocalAddress().catch(() => undefined);

      const pairedHosts = new Set<string>();
      const pairedSerials = new Set<string>();
      const pairedDeviceInfo = new Map<string, PairedDeviceMetadata>();
      for (const existing of this.getDevices()) {
        const ip = existing.getSetting('ip');
        const id = existing.getData()?.id;
        const modelRaw = existing.getStoreValue('model');
        const androidRaw = existing.getStoreValue('androidVersion');
        if (typeof id === 'string' && id.trim()) {
          pairedSerials.add(id.trim());
        }
        if (typeof ip === 'string' && ip.trim()) {
          const cleanIp = ip.trim();
          pairedHosts.add(cleanIp);
          pairedDeviceInfo.set(cleanIp, {
            model: typeof modelRaw === 'string' && modelRaw !== 'unknown' ? modelRaw : existing.getName(),
            serial: typeof id === 'string' ? id.trim() : undefined,
            androidVersion: typeof androidRaw === 'string' && androidRaw !== 'unknown' ? androidRaw : undefined,
          });
        }
      }

      const controller = new AbortController();
      activeScanAbort = controller;

      try {
        const result = await scanLocalNetworkForAdbDevices({
          port,
          subnet: subnet || undefined,
          homeyLocalAddress,
          keyStore,
          pairedHosts,
          pairedSerials,
          pairedDeviceInfo,
          signal: controller.signal,
          onProgress: (progress: ScanProgress) => {
            if (!controller.signal.aborted) {
              void session.emit('scan_progress', progress).catch(() => undefined);
            }
          },
          onDeviceFound: (device: DiscoveredAdbDevice) => {
            if (!controller.signal.aborted) {
              void session.emit('scan_device', device).catch(() => undefined);
            }
          },
          log: (...args: unknown[]) => this.log('[Scan]', ...args),
        });

        return {
          devices: result.devices,
          subnets: result.subnets,
          cancelled: result.cancelled,
          port,
        };
      } finally {
        if (activeScanAbort === controller) {
          activeScanAbort = null;
        }
      }
    });

    session.setHandler('connect', async (payload: PairConnectPayload) => {
      // Stop any ongoing network scan or previous connect attempt before opening the pairing ADB connection
      abortActiveScan();
      abortActiveConnect();

      const host = validateHost(String(payload?.ip ?? ''));
      const port = validatePort(Number(payload?.port ?? 5555));
      const customName = typeof payload?.name === 'string' ? payload.name.trim() : '';

      const app = this.homey.app as unknown as IiyamaSignageApp;
      const keyStore: KeyStore = app.getKeyStore();

      const client = new AdbClient({
        host,
        port,
        keyStore,
        connectTimeoutMs: PAIR_CONNECT_TIMEOUT_MS,
        authTimeoutMs: PAIR_AUTH_TIMEOUT_MS,
        autoReconnect: false,
        log: (...args: unknown[]) => this.log('[Pair]', ...args),
      });
      activeConnectClient = client;

      try {
        await client.connect({
          connectTimeoutMs: PAIR_CONNECT_TIMEOUT_MS,
          authTimeoutMs: PAIR_AUTH_TIMEOUT_MS,
        });
        if (sessionClosed) {
          throw new Error('Pairing session closed');
        }

        const model = (await client.getProp('ro.product.model')).trim();
        const androidVersion = (await client.getProp('ro.build.version.release')).trim();
        let serial = (await client.getProp('ro.serialno')).trim();

        // Fallback to Android ID if ro.serialno is unavailable or placeholder
        if (!serial || serial.toLowerCase() === 'unknown') {
          const androidIdRes = await client.shell('settings get secure android_id');
          const androidId = androidIdRes.stdout.trim();
          if (androidId && androidId.toLowerCase() !== 'null') {
            serial = `android-${androidId}`;
          }
        }

        if (!serial) {
          throw new Error('Could not read device serial number or Android ID over ADB');
        }

        const deviceName = customName || model || 'iiyama Signage Display';

        // Auto-detect native iiyama/ELC /dev/ledjni hardware LED ring interface during pairing
        const ledJniCheck = await client
          .shell('[ -e /dev/ledjni ] && echo yes || echo no')
          .catch(() => ({ stdout: 'no', stderr: '', exitCode: 1 }));
        const detectedBackend = ledJniCheck.stdout.trim() === 'yes' ? 'elc_ledjni' : 'dryrun';

        this.log(
          `Paired display: name="${deviceName}", model="${model}", serial="${serial}", android="${androidVersion}", led_backend="${detectedBackend}"`,
        );

        return {
          name: deviceName,
          data: {
            id: serial,
          },
          store: {
            model: model || 'unknown',
            androidVersion: androidVersion || 'unknown',
          },
          settings: {
            ip: host,
            port,
            poll_interval: 30,
            led_backend: detectedBackend,
            sysfs_path_r: '',
            sysfs_path_g: '',
            sysfs_path_b: '',
            cmd_led_on: '',
            cmd_led_off: '',
            cmd_led_rgb: '',
            camera_backend: 'auto',
            camera_device: '',
            camera_resolution: '640x480',
            presence_enabled: false,
            presence_interval: 5,
            motion_sensitivity: 50,
            motion_cooldown: 60,
            companion_port: 2323,
            companion_password: '',
          },
        };
      } finally {
        if (activeConnectClient === client) {
          activeConnectClient = null;
        }
        await client.destroy().catch(() => undefined);
      }
    });
  }

  async onRepair(session: PairSession, device: Homey.Device): Promise<void> {
    const targetDevice = device as SignageDisplayDevice;
    let activeScanAbort: AbortController | null = null;
    let activeProbeClient: AdbClient | null = null;
    let pausedForProbe = false;
    let sessionClosed = false;

    const abortActiveScan = (): void => {
      if (activeScanAbort) {
        activeScanAbort.abort();
        activeScanAbort = null;
      }
    };

    const abortActiveProbe = (): void => {
      if (activeProbeClient) {
        const client = activeProbeClient;
        activeProbeClient = null;
        void client.destroy().catch(() => undefined);
      }
    };

    session.setHandler('disconnect', async () => {
      sessionClosed = true;
      abortActiveScan();
      abortActiveProbe();
      if (pausedForProbe) {
        pausedForProbe = false;
        targetDevice.resumeFromRepair();
      }
    });

    session.setHandler('cancel_scan', async () => {
      abortActiveScan();
      return { cancelled: true };
    });

    session.setHandler('get_current_settings', async () => {
      return {
        ip: String(targetDevice.getSetting('ip') ?? ''),
        port: Number(targetDevice.getSetting('port') ?? 5555) || 5555,
      };
    });

    session.setHandler('scan_network', async (payload?: PairScanPayload) => {
      abortActiveScan();

      const port = validatePort(Number(payload?.port ?? 5555));
      const subnet = typeof payload?.subnet === 'string' ? payload.subnet.trim() : '';

      const app = this.homey.app as unknown as IiyamaSignageApp;
      const keyStore: KeyStore = app.getKeyStore();
      const homeyLocalAddress = await this.homey.cloud.getLocalAddress().catch(() => undefined);

      const controller = new AbortController();
      activeScanAbort = controller;

      try {
        const result = await scanLocalNetworkForAdbDevices({
          port,
          subnet: subnet || undefined,
          homeyLocalAddress,
          keyStore,
          signal: controller.signal,
          onProgress: (progress: ScanProgress) => {
            if (!controller.signal.aborted) {
              void session.emit('scan_progress', progress).catch(() => undefined);
            }
          },
          onDeviceFound: (found: DiscoveredAdbDevice) => {
            if (!controller.signal.aborted) {
              void session.emit('scan_device', found).catch(() => undefined);
            }
          },
          log: (...args: unknown[]) => this.log('[Repair Scan]', ...args),
        });

        return {
          devices: result.devices,
          subnets: result.subnets,
          cancelled: result.cancelled,
          port,
        };
      } finally {
        if (activeScanAbort === controller) {
          activeScanAbort = null;
        }
      }
    });

    session.setHandler('repair_connect', async (payload: PairConnectPayload) => {
      abortActiveScan();
      abortActiveProbe();

      const host = validateHost(String(payload?.ip ?? ''));
      const port = validatePort(Number(payload?.port ?? 5555));

      const app = this.homey.app as unknown as IiyamaSignageApp;
      const keyStore: KeyStore = app.getKeyStore();

      // Pause the device's own AdbClient before probing so Android's single-client adbd
      // does not kick our repair probe when re-authorizing on the same IP address.
      await targetDevice.pauseForRepair();
      pausedForProbe = true;

      const probeClient = new AdbClient({
        host,
        port,
        keyStore,
        connectTimeoutMs: PAIR_CONNECT_TIMEOUT_MS,
        authTimeoutMs: PAIR_AUTH_TIMEOUT_MS,
        autoReconnect: false,
        log: (...args: unknown[]) => this.log('[Repair]', ...args),
      });
      activeProbeClient = probeClient;

      let model = '';
      let androidVersion = '';
      try {
        await probeClient.connect({
          connectTimeoutMs: PAIR_CONNECT_TIMEOUT_MS,
          authTimeoutMs: PAIR_AUTH_TIMEOUT_MS,
        });
        if (sessionClosed) {
          throw new Error('Repair session closed');
        }
        model = (await probeClient.getProp('ro.product.model')).trim();
        androidVersion = (await probeClient.getProp('ro.build.version.release')).trim();
      } catch (err) {
        if (pausedForProbe) {
          pausedForProbe = false;
          targetDevice.resumeFromRepair();
        }
        throw err;
      } finally {
        if (activeProbeClient === probeClient) {
          activeProbeClient = null;
        }
        await probeClient.destroy().catch(() => undefined);
      }

      if (sessionClosed) {
        if (pausedForProbe) {
          pausedForProbe = false;
          targetDevice.resumeFromRepair();
        }
        return { repaired: false };
      }

      // Give Android adbd a brief moment to release the repair probe socket before reconnecting
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 150);
      });

      pausedForProbe = false;
      await targetDevice.setSettings({ ip: host, port });
      if (model) {
        await targetDevice.setStoreValue('model', model).catch(() => undefined);
      }
      if (androidVersion) {
        await targetDevice.setStoreValue('androidVersion', androidVersion).catch(() => undefined);
      }

      await targetDevice.applyRepairedEndpoint(host, port);
      this.log(`Repaired device "${targetDevice.getName()}" -> ${host}:${port}`);
      return { repaired: true };
    });
  }
}

export = SignageDisplayDriver;
