import { Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { AdbCredentialStore } from '@yume-chan/adb' with { 'resolution-mode': 'import' };
import { AdbClient, validatePort } from './AdbClient.js';

export type DiscoveredDeviceStatus = 'authorized' | 'unauthorized';

export interface DiscoveredAdbDevice {
  host: string;
  port: number;
  status: DiscoveredDeviceStatus;
  manufacturer?: string;
  model?: string;
  serial?: string;
  androidVersion?: string;
  isIiyama: boolean;
  alreadyPaired: boolean;
}

export interface ScanProgress {
  scanned: number;
  total: number;
  found: number;
  subnets: string[];
}

export interface PairedDeviceMetadata {
  model?: string;
  serial?: string;
  androidVersion?: string;
  manufacturer?: string;
}

export interface NetworkScanOptions {
  /** ADB TCP port to scan. Default: 5555. */
  port?: number;
  /** Optional explicit subnet(s) like `192.168.1` or `192.168.1.0/24` or single IP. */
  subnet?: string;
  /** Optional Homey local address (from `homey.cloud.getLocalAddress()`), e.g. `192.168.1.10:80`. */
  homeyLocalAddress?: string;
  /** Persistent RSA keyStore used to passively recognize already-authorized displays. */
  keyStore: AdbCredentialStore;
  /** Known already-paired device IPs or serial IDs for UI badging (and skipping intrusive probing). */
  pairedHosts?: ReadonlySet<string>;
  pairedSerials?: ReadonlySet<string>;
  /** Optional cached metadata for already-paired hosts so they can be listed without kicking active ADB sessions. */
  pairedDeviceInfo?: ReadonlyMap<string, PairedDeviceMetadata>;
  /** Concurrent TCP probe limit. Default: 40. */
  concurrency?: number;
  /** TCP connect timeout per host in milliseconds. Default: 450. */
  tcpTimeoutMs?: number;
  /** ADB handshake verification timeout per open port in milliseconds. Default: 2500. */
  adbTimeoutMs?: number;
  /** AbortSignal to cancel scanning cleanly when pairing closes. */
  signal?: AbortSignal;
  /** Optional progress callback. */
  onProgress?: (progress: ScanProgress) => void;
  /** Optional callback fired immediately when a suitable ADB device is found. */
  onDeviceFound?: (device: DiscoveredAdbDevice) => void;
  /** Optional logger. */
  log?: (...args: unknown[]) => void;
}

interface AdbProbePacket {
  command: number;
  arg0: number;
  arg1: number;
  payload: Uint8Array;
}

const ADB_HEADER_SIZE = 24;
const ADB_CMD_CNXN = 0x4e584e43;
const ADB_CMD_AUTH = 0x48545541;
const ADB_AUTH_TOKEN = 1;
const ADB_AUTH_SIGNATURE = 2;
const ADB_VERSION = 0x01000001;
const ADB_MAX_PAYLOAD = 1024 * 1024;
const MAX_PACKET_PAYLOAD = 256 * 1024;

const IPV4_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const SUBNET_PREFIX_REGEX = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\.0\/24|\.\*)?$/;
const IIYAMA_MODEL_HINT_REGEX = /^(TW|TE|LH|TF)\d{4}|prolite|iiyama/i;

function isValidOctet(n: number): boolean {
  return Number.isInteger(n) && n >= 0 && n <= 255;
}

/**
 * Extract IPv4 host from strings like `192.168.1.10:80` or `http://192.168.1.10`.
 */
export function extractIpv4(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
  const match = raw.trim().match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/);
  if (!match) {
    return null;
  }
  const parts = match[1].split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || !parts.every(isValidOctet)) {
    return null;
  }
  return parts.join('.');
}

function isUsableLanIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || !parts.every(isValidOctet)) {
    return false;
  }
  // Exclude loopback (127.x), link-local (169.254.x), multicast/reserved (224+)
  if (parts[0] === 0 || parts[0] === 127 || parts[0] >= 224) {
    return false;
  }
  if (parts[0] === 169 && parts[1] === 254) {
    return false;
  }
  return true;
}

function subnetScore(prefix: string): number {
  if (prefix.startsWith('192.168.')) {
    return 0;
  }
  if (prefix.startsWith('10.')) {
    return 1;
  }
  // Deprioritize default Docker bridge 172.17.0 compared to real LAN subnets
  if (prefix === '172.17.0') {
    return 3;
  }
  if (prefix.startsWith('172.')) {
    return 2;
  }
  return 4;
}

/**
 * Detect local IPv4 `/24` subnet prefixes (e.g. `["192.168.1"]`) from Homey's local address
 * and Node's `os.networkInterfaces()`.
 */
export function detectLocalSubnets(
  homeyLocalAddress?: string,
  ifaceMap: ReturnType<typeof networkInterfaces> = networkInterfaces(),
): { subnets: string[]; ownIps: Set<string> } {
  const ownIps = new Set<string>();
  const prefixSet = new Set<string>();

  const homeyIp = extractIpv4(homeyLocalAddress);
  if (homeyIp && isUsableLanIpv4(homeyIp)) {
    ownIps.add(homeyIp);
    prefixSet.add(homeyIp.split('.').slice(0, 3).join('.'));
  }

  for (const entries of Object.values(ifaceMap)) {
    if (!entries) {
      continue;
    }
    for (const entry of entries) {
      if (entry.internal || entry.family !== 'IPv4') {
        continue;
      }
      if (!isUsableLanIpv4(entry.address)) {
        continue;
      }
      ownIps.add(entry.address);
      prefixSet.add(entry.address.split('.').slice(0, 3).join('.'));
    }
  }

  const allPrefixes = Array.from(prefixSet).sort((a, b) => subnetScore(a) - subnetScore(b));

  // If we have non-Docker LAN subnets, avoid wasting scan time on Docker's 172.17.0.0/24 bridge
  const nonDocker = allPrefixes.filter((p) => p !== '172.17.0');
  const subnets = (nonDocker.length > 0 ? nonDocker : allPrefixes).slice(0, 3);

  return { subnets, ownIps };
}

/**
 * Parse a user-supplied subnet or IP input (`192.168.1`, `192.168.1.0/24`, `192.168.1.*`, or `192.168.1.203`)
 * into a list of concrete IPv4 target addresses.
 */
export function buildTargetHosts(
  subnetInput: string | undefined,
  homeyLocalAddress?: string,
): { hosts: string[]; subnets: string[] } {
  if (subnetInput && subnetInput.trim().length > 0) {
    const trimmed = subnetInput.trim();

    // Check /24 prefix forms first (`192.168.1`, `192.168.1.0/24`, `192.168.1.*`)
    const prefixMatch = trimmed.match(SUBNET_PREFIX_REGEX);
    if (prefixMatch) {
      const octets = [
        Number.parseInt(prefixMatch[1], 10),
        Number.parseInt(prefixMatch[2], 10),
        Number.parseInt(prefixMatch[3], 10),
      ];
      if (!octets.every(isValidOctet)) {
        throw new Error(`Invalid subnet: "${subnetInput}"`);
      }
      const prefix = octets.join('.');
      const hosts: string[] = [];
      for (let i = 1; i <= 254; i += 1) {
        hosts.push(`${prefix}.${i}`);
      }
      return { hosts, subnets: [`${prefix}.0/24`] };
    }

    // Check single IPv4 host
    const ipMatch = trimmed.match(IPV4_REGEX);
    if (ipMatch) {
      const octets = ipMatch.slice(1, 5).map((p) => Number.parseInt(p, 10));
      if (!octets.every(isValidOctet)) {
        throw new Error(`Invalid IP address: "${subnetInput}"`);
      }
      const ip = octets.join('.');
      return { hosts: [ip], subnets: [ip] };
    }

    throw new Error(`Invalid subnet format "${subnetInput}" (use e.g. 192.168.1 or 192.168.1.0/24)`);
  }

  const { subnets, ownIps } = detectLocalSubnets(homeyLocalAddress);
  const hosts: string[] = [];

  for (const prefix of subnets) {
    for (let i = 1; i <= 254; i += 1) {
      const candidate = `${prefix}.${i}`;
      if (!ownIps.has(candidate)) {
        hosts.push(candidate);
      }
    }
  }

  return {
    hosts,
    subnets: subnets.map((p) => `${p}.0/24`),
  };
}

/**
 * Determine whether a discovered device appears to be an iiyama display.
 */
export function isLikelyIiyamaDevice(manufacturer?: string, model?: string): boolean {
  if (manufacturer && manufacturer.toLowerCase().includes('iiyama')) {
    return true;
  }
  if (model && IIYAMA_MODEL_HINT_REGEX.test(model)) {
    return true;
  }
  return false;
}

/**
 * Parse key=value fields from an ADB `CNXN` banner string.
 * Example: `device::ro.product.name=rk3576;ro.product.model=TW1625LASC-B3PNR;ro.product.device=...`
 */
export function parseAdbBanner(bannerText: string): {
  model?: string;
  product?: string;
  device?: string;
} {
  const clean = bannerText.replace(/\0+$/, '');
  const parts = clean.split('::');
  const kvSection = parts.length >= 2 ? parts.slice(1).join('::') : clean;

  let model: string | undefined;
  let product: string | undefined;
  let device: string | undefined;

  for (const token of kvSection.split(';')) {
    const eq = token.indexOf('=');
    if (eq === -1) {
      continue;
    }
    const key = token.slice(0, eq).trim();
    const value = token.slice(eq + 1).trim();
    if (!value) {
      continue;
    }
    if (key === 'ro.product.model') {
      model = value;
    } else if (key === 'ro.product.name') {
      product = value;
    } else if (key === 'ro.product.device') {
      device = value;
    }
  }

  return { model, product, device };
}

function encodeAdbPacket(
  command: number,
  arg0: number,
  arg1: number,
  payload: Uint8Array,
): Buffer {
  let checksum = 0;
  for (let i = 0; i < payload.length; i += 1) {
    checksum = (checksum + payload[i]) >>> 0;
  }
  const magic = (command ^ 0xffffffff) >>> 0;
  const header = Buffer.alloc(ADB_HEADER_SIZE);
  header.writeUInt32LE(command >>> 0, 0);
  header.writeUInt32LE(arg0 >>> 0, 4);
  header.writeUInt32LE(arg1 >>> 0, 8);
  header.writeUInt32LE(payload.length >>> 0, 12);
  header.writeUInt32LE(checksum >>> 0, 16);
  header.writeUInt32LE(magic >>> 0, 20);
  return Buffer.concat([header, Buffer.from(payload)]);
}

/**
 * Fast TCP port reachability test with strict timeout and AbortSignal support.
 */
function isTcpPortOpen(
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.resolve(false);
  }

  return new Promise<boolean>((resolve) => {
    const socket = new Socket();
    let settled = false;

    const finish = (open: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeAllListeners();
      socket.on('error', () => undefined);
      socket.destroy();
      resolve(open);
    };

    const onAbort = (): void => finish(false);

    const timer = setTimeout(() => finish(false), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });

    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('close', () => finish(false));
    socket.connect(port, host);
  });
}

/**
 * Perform a non-intrusive ADB daemon handshake probe over raw TCP:
 * - Verifies the open port actually speaks the ADB daemon protocol (`CNXN` / `AUTH`).
 * - If `keyStore` already has a stored RSA key, attempts signature auth ONLY (never sends a public key,
 *   so unauthorized devices will NOT show an unwanted USB debugging popup during network scanning).
 */
async function probeAdbDaemonPassive(
  host: string,
  port: number,
  keyStore: AdbCredentialStore,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{
  status: DiscoveredDeviceStatus;
  bannerModel?: string;
} | null> {
  if (signal?.aborted) {
    return null;
  }

  const adbMod = await import('@yume-chan/adb');

  return new Promise((resolve) => {
    const socket = new Socket();
    let settled = false;
    let buffer: Buffer = Buffer.alloc(0);
    let triedSignature = false;

    const finish = (result: { status: DiscoveredDeviceStatus; bannerModel?: string } | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeAllListeners();
      socket.on('error', () => undefined);
      socket.destroy();
      resolve(result);
    };

    const onAbort = (): void => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });

    const tryConsumePacket = (): AdbProbePacket | 'invalid' | null => {
      if (buffer.length < ADB_HEADER_SIZE) {
        return null;
      }
      const command = buffer.readUInt32LE(0);
      const arg0 = buffer.readUInt32LE(4);
      const arg1 = buffer.readUInt32LE(8);
      const payloadLength = buffer.readUInt32LE(12);
      const magic = buffer.readUInt32LE(20);

      if (((command ^ 0xffffffff) >>> 0) !== magic || payloadLength > MAX_PACKET_PAYLOAD) {
        return 'invalid';
      }

      const totalLen = ADB_HEADER_SIZE + payloadLength;
      if (buffer.length < totalLen) {
        return null;
      }

      const payload = new Uint8Array(buffer.subarray(ADB_HEADER_SIZE, totalLen));
      buffer = buffer.subarray(totalLen);
      return { command, arg0, arg1, payload };
    };

    const handlePacket = async (pkt: AdbProbePacket): Promise<void> => {
      if (pkt.command === ADB_CMD_CNXN) {
        const bannerText = Buffer.from(pkt.payload).toString('utf8');
        const parsed = parseAdbBanner(bannerText);
        finish({ status: 'authorized', bannerModel: parsed.model ?? parsed.product });
        return;
      }

      if (pkt.command === ADB_CMD_AUTH && pkt.arg0 === ADB_AUTH_TOKEN) {
        if (!triedSignature) {
          triedSignature = true;
          let storedKey: Uint8Array | null = null;
          for await (const key of keyStore.iterateKeys()) {
            storedKey = key.buffer;
            break;
          }

          if (storedKey && !settled && !socket.destroyed) {
            try {
              const signature = adbMod.rsaSign(storedKey, pkt.payload);
              socket.write(encodeAdbPacket(ADB_CMD_AUTH, ADB_AUTH_SIGNATURE, 0, signature));
              return;
            } catch {
              // Fall through to report unauthorized ADB device
            }
          }
        }

        // Confirmed genuine ADB daemon, needs user authorization on display
        finish({ status: 'unauthorized' });
        return;
      }

      // Unexpected ADB command (stale packet from previous session); wait for CNXN/AUTH
    };

    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (!settled) {
        const pkt = tryConsumePacket();
        if (pkt === 'invalid') {
          finish(null);
          return;
        }
        if (pkt === null) {
          return;
        }
        void handlePacket(pkt);
      }
    });

    socket.once('connect', () => {
      socket.setNoDelay(true);
      const cnxnPayload = Buffer.from('host::features=shell_v2,cmd\0', 'utf8');
      socket.write(encodeAdbPacket(ADB_CMD_CNXN, ADB_VERSION, ADB_MAX_PAYLOAD, cnxnPayload));
    });

    socket.once('error', () => finish(null));
    socket.once('close', () => finish(null));
    socket.connect(port, host);
  });
}

/**
 * When a discovered device is already authorized with our persistent RSA key,
 * briefly query its manufacturer, model, serial, and Android version for rich pairing UI display.
 */
async function enrichAuthorizedDevice(
  host: string,
  port: number,
  keyStore: AdbCredentialStore,
  timeoutMs: number,
  log: (...args: unknown[]) => void,
): Promise<{
  manufacturer?: string;
  model?: string;
  serial?: string;
  androidVersion?: string;
}> {
  const client = new AdbClient({
    host,
    port,
    keyStore,
    connectTimeoutMs: timeoutMs,
    authTimeoutMs: timeoutMs,
    commandTimeoutMs: timeoutMs,
    autoReconnect: false,
    log,
  });

  try {
    await client.connect({ connectTimeoutMs: timeoutMs, authTimeoutMs: timeoutMs });
    const [manufacturer, model, androidVersion, rawSerial] = await Promise.all([
      client.getProp('ro.product.manufacturer').catch(() => ''),
      client.getProp('ro.product.model').catch(() => ''),
      client.getProp('ro.build.version.release').catch(() => ''),
      client.getProp('ro.serialno').catch(() => ''),
    ]);

    let serial = rawSerial.trim();
    if (!serial || serial.toLowerCase() === 'unknown') {
      const idRes = await client.shell('settings get secure android_id', timeoutMs).catch(() => null);
      const androidId = idRes?.stdout.trim() ?? '';
      if (androidId && androidId.toLowerCase() !== 'null') {
        serial = `android-${androidId}`;
      }
    }

    return {
      manufacturer: manufacturer.trim() || undefined,
      model: model.trim() || undefined,
      serial: serial || undefined,
      androidVersion: androidVersion.trim() || undefined,
    };
  } catch {
    return {};
  } finally {
    await client.destroy().catch(() => undefined);
  }
}

/**
 * Scan the local network for Android devices exposing ADB over TCP/IP (default port 5555).
 *
 * - Pure Node.js (`node:net` + `@yume-chan/adb`), zero native binaries.
 * - Filters out non-ADB services by verifying the ADB daemon protocol handshake.
 * - Never triggers unwanted USB debugging popups on unauthorized displays during scanning.
 * - Identifies already-authorized iiyama displays automatically.
 */
export async function scanLocalNetworkForAdbDevices(
  options: NetworkScanOptions,
): Promise<{ devices: DiscoveredAdbDevice[]; subnets: string[]; cancelled: boolean }> {
  const port = validatePort(options.port ?? 5555);
  const concurrency = Math.max(1, Math.min(80, Math.round(options.concurrency ?? 40)));
  const tcpTimeoutMs = Math.max(150, Math.min(3000, Math.round(options.tcpTimeoutMs ?? 450)));
  const adbTimeoutMs = Math.max(500, Math.min(10000, Math.round(options.adbTimeoutMs ?? 2500)));
  const log = options.log ?? (() => undefined);

  const { hosts: allTargetHosts, subnets } = buildTargetHosts(options.subnet, options.homeyLocalAddress);
  if (allTargetHosts.length === 0) {
    return { devices: [], subnets: [], cancelled: Boolean(options.signal?.aborted) };
  }

  // Skip active TCP/ADB probing on already-paired hosts so scanning for a 2nd display never
  // disconnects an active Homey ADB session on Android's single-client adbd daemon.
  const discovered: DiscoveredAdbDevice[] = [];
  const hosts: string[] = [];
  for (const host of allTargetHosts) {
    if (options.pairedHosts?.has(host)) {
      const meta = options.pairedDeviceInfo?.get(host);
      const pairedDevice: DiscoveredAdbDevice = {
        host,
        port,
        status: 'authorized',
        manufacturer: meta?.manufacturer,
        model: meta?.model,
        serial: meta?.serial,
        androidVersion: meta?.androidVersion,
        isIiyama: isLikelyIiyamaDevice(meta?.manufacturer, meta?.model),
        alreadyPaired: true,
      };
      discovered.push(pairedDevice);
      options.onDeviceFound?.(pairedDevice);
      continue;
    }
    hosts.push(host);
  }

  log(`NetworkScanner: scanning ${hosts.length} hosts across [${subnets.join(', ')}] on port ${port}`);

  const total = hosts.length;
  let scanned = 0;
  let nextIndex = 0;
  const openHosts: string[] = [];

  options.onProgress?.({ scanned: 0, total, found: discovered.length, subnets });

  // Phase 1: Fast bounded-concurrency TCP port scan
  const tcpWorkers = Array.from({ length: Math.min(concurrency, hosts.length) }, async () => {
    while (nextIndex < hosts.length && !options.signal?.aborted) {
      const currentIdx = nextIndex;
      nextIndex += 1;
      const host = hosts[currentIdx];

      const open = await isTcpPortOpen(host, port, tcpTimeoutMs, options.signal);
      if (open) {
        openHosts.push(host);
      }

      scanned += 1;
      if (scanned === total || scanned % 16 === 0) {
        options.onProgress?.({ scanned, total, found: discovered.length + openHosts.length, subnets });
      }
    }
  });

  await Promise.all(tcpWorkers);

  if (options.signal?.aborted) {
    return { devices: discovered, subnets, cancelled: true };
  }

  if (openHosts.length > 0) {
    log(`NetworkScanner: ${openHosts.length} host(s) with open port ${port}; verifying ADB daemon...`);

    // Phase 2: Passive ADB daemon verification & enrichment (bounded concurrency 6)
    let verifyIndex = 0;

    const adbWorkers = Array.from({ length: Math.min(6, openHosts.length) }, async () => {
      while (verifyIndex < openHosts.length && !options.signal?.aborted) {
        const idx = verifyIndex;
        verifyIndex += 1;
        const host = openHosts[idx];

        const probe = await probeAdbDaemonPassive(
          host,
          port,
          options.keyStore,
          adbTimeoutMs,
          options.signal,
        );
        if (!probe || options.signal?.aborted) {
          continue;
        }

        let manufacturer: string | undefined;
        let model = probe.bannerModel;
        let serial: string | undefined;
        let androidVersion: string | undefined;

        if (probe.status === 'authorized') {
          // Give Android adbd a brief moment to release the passive probe socket
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 120);
          });
          if (options.signal?.aborted) {
            continue;
          }
          const details = await enrichAuthorizedDevice(
            host,
            port,
            options.keyStore,
            adbTimeoutMs,
            log,
          );
          manufacturer = details.manufacturer;
          model = details.model ?? model;
          serial = details.serial;
          androidVersion = details.androidVersion;
        }

        const alreadyPaired = Boolean(
          options.pairedHosts?.has(host)
          || (serial && options.pairedSerials?.has(serial)),
        );

        const device: DiscoveredAdbDevice = {
          host,
          port,
          status: probe.status,
          manufacturer,
          model,
          serial,
          androidVersion,
          isIiyama: isLikelyIiyamaDevice(manufacturer, model),
          alreadyPaired,
        };

        discovered.push(device);
        options.onDeviceFound?.(device);
        options.onProgress?.({ scanned: total, total, found: discovered.length, subnets });
      }
    });

    await Promise.all(adbWorkers);
  }

  // Sort: iiyama first, then authorized, then unpaired, then IP order
  discovered.sort((a, b) => {
    if (a.isIiyama !== b.isIiyama) {
      return a.isIiyama ? -1 : 1;
    }
    if (a.alreadyPaired !== b.alreadyPaired) {
      return a.alreadyPaired ? 1 : -1;
    }
    if (a.status !== b.status) {
      return a.status === 'authorized' ? -1 : 1;
    }
    return a.host.localeCompare(b.host, undefined, { numeric: true });
  });

  log(`NetworkScanner: found ${discovered.length} ADB device(s)`);
  return { devices: discovered, subnets, cancelled: Boolean(options.signal?.aborted) };
}
