import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type AddressInfo } from 'node:net';
import { KeyStore } from '../lib/adb/KeyStore.js';
import {
  buildTargetHosts,
  detectLocalSubnets,
  extractIpv4,
  isLikelyIiyamaDevice,
  parseAdbBanner,
  scanLocalNetworkForAdbDevices,
} from '../lib/adb/NetworkScanner.js';

function makeAdbPacket(command: number, arg0: number, arg1: number, payload: Buffer): Buffer {
  let checksum = 0;
  for (let i = 0; i < payload.length; i += 1) {
    checksum = (checksum + payload[i]) >>> 0;
  }
  const header = Buffer.alloc(24);
  header.writeUInt32LE(command >>> 0, 0);
  header.writeUInt32LE(arg0 >>> 0, 4);
  header.writeUInt32LE(arg1 >>> 0, 8);
  header.writeUInt32LE(payload.length >>> 0, 12);
  header.writeUInt32LE(checksum >>> 0, 16);
  header.writeUInt32LE((command ^ 0xffffffff) >>> 0, 20);
  return Buffer.concat([header, payload]);
}

describe('NetworkScanner helpers', () => {
  it('extracts valid IPv4 addresses and ignores invalid strings', () => {
    assert.equal(extractIpv4('192.168.1.203:80'), '192.168.1.203');
    assert.equal(extractIpv4('http://10.0.0.5:5555'), '10.0.0.5');
    assert.equal(extractIpv4('999.1.1.1'), null);
    assert.equal(extractIpv4(''), null);
  });

  it('detects LAN subnets prioritizing real LAN ranges over Docker bridge 172.17.0', () => {
    const mockIfaces = {
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
      docker0: [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4' as const, mac: '00:00:00:00:00:01', internal: false, cidr: '172.17.0.1/16' }],
      eth0: [{ address: '192.168.1.10', netmask: '255.255.255.0', family: 'IPv4' as const, mac: '00:00:00:00:00:02', internal: false, cidr: '192.168.1.10/24' }],
    };

    const { subnets, ownIps } = detectLocalSubnets('192.168.1.10:80', mockIfaces);
    assert.deepEqual(subnets, ['192.168.1']);
    assert.ok(ownIps.has('192.168.1.10'));
  });

  it('builds target hosts from subnet prefix, CIDR, and single IP inputs', () => {
    const cidr = buildTargetHosts('192.168.1.0/24');
    assert.equal(cidr.hosts.length, 254);
    assert.equal(cidr.hosts[0], '192.168.1.1');
    assert.equal(cidr.hosts[253], '192.168.1.254');
    assert.deepEqual(cidr.subnets, ['192.168.1.0/24']);

    const prefix = buildTargetHosts('10.20.30');
    assert.equal(prefix.hosts.length, 254);
    assert.deepEqual(prefix.subnets, ['10.20.30.0/24']);

    const single = buildTargetHosts('192.168.1.203');
    assert.deepEqual(single.hosts, ['192.168.1.203']);
    assert.deepEqual(single.subnets, ['192.168.1.203']);

    assert.throws(() => buildTargetHosts('not-a-subnet'), /Invalid subnet format/);
  });

  it('parses ADB CNXN banner and identifies iiyama models', () => {
    const parsed = parseAdbBanner(
      'device::ro.product.name=rk3576;ro.product.model=TW1625LASC-B3PNR;ro.product.device=TW1625LASC\0',
    );
    assert.equal(parsed.model, 'TW1625LASC-B3PNR');
    assert.equal(parsed.product, 'rk3576');
    assert.equal(parsed.device, 'TW1625LASC');

    assert.equal(isLikelyIiyamaDevice('iiyama', 'TW1625LASC-B3PNR'), true);
    assert.equal(isLikelyIiyamaDevice(undefined, 'TW1625LASC-B3PNR'), true);
    assert.equal(isLikelyIiyamaDevice('Google', 'Pixel 8'), false);
  });
});

describe('scanLocalNetworkForAdbDevices live TCP probe', () => {
  it('discovers a mock ADB daemon awaiting authorization without sending a public key', async () => {
    const receivedAuthTypes: number[] = [];
    const server = createServer((socket) => {
      socket.on('data', (chunk) => {
        if (chunk.length < 24) {
          return;
        }
        const cmd = chunk.readUInt32LE(0);
        if (cmd === 0x4e584e43) {
          // Respond to CNXN with AUTH(TOKEN)
          socket.write(makeAdbPacket(0x48545541, 1, 0, Buffer.alloc(20, 0x55)));
        } else if (cmd === 0x48545541) {
          const authType = chunk.readUInt32LE(4);
          receivedAuthTypes.push(authType);
          // Reject signature with another AUTH(TOKEN)
          socket.write(makeAdbPacket(0x48545541, 1, 0, Buffer.alloc(20, 0x66)));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;

    try {
      const ks = new KeyStore();
      ks.generateKey();

      const res = await scanLocalNetworkForAdbDevices({
        subnet: '127.0.0.1',
        port,
        keyStore: ks,
        tcpTimeoutMs: 500,
        adbTimeoutMs: 1000,
      });

      assert.equal(res.devices.length, 1);
      assert.equal(res.devices[0].host, '127.0.0.1');
      assert.equal(res.devices[0].port, port);
      assert.equal(res.devices[0].status, 'unauthorized');
      // Must try signature (2) at most, NEVER public key (3) during passive scan
      assert.deepEqual(receivedAuthTypes, [2]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('filters out non-ADB TCP services listening on the scanned port', async () => {
    const server = createServer((socket) => {
      socket.once('data', () => {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;

    try {
      const ks = new KeyStore();
      const res = await scanLocalNetworkForAdbDevices({
        subnet: '127.0.0.1',
        port,
        keyStore: ks,
        tcpTimeoutMs: 500,
        adbTimeoutMs: 800,
      });

      assert.equal(res.devices.length, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('skips active TCP/ADB probing for already-paired hosts so live ADB sessions are never interrupted', async () => {
    let incomingConnections = 0;
    const server = createServer((socket) => {
      incomingConnections += 1;
      socket.destroy();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;

    try {
      const ks = new KeyStore();
      const res = await scanLocalNetworkForAdbDevices({
        subnet: '127.0.0.1',
        port,
        keyStore: ks,
        pairedHosts: new Set(['127.0.0.1']),
        pairedDeviceInfo: new Map([
          ['127.0.0.1', { model: 'TW1625LASC-B3PNR', serial: '1256954710536', androidVersion: '14' }],
        ]),
        tcpTimeoutMs: 500,
        adbTimeoutMs: 800,
      });

      assert.equal(incomingConnections, 0);
      assert.equal(res.devices.length, 1);
      assert.equal(res.devices[0].alreadyPaired, true);
      assert.equal(res.devices[0].isIiyama, true);
      assert.equal(res.devices[0].model, 'TW1625LASC-B3PNR');
      assert.equal(res.devices[0].androidVersion, '14');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
