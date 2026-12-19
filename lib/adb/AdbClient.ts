import { Socket } from 'node:net';
import type {
  Adb,
  AdbCredentialStore,
  AdbDaemonConnection,
  AdbDaemonTransport,
  AdbPacketData,
  AdbPacketInit,
} from '@yume-chan/adb' with { 'resolution-mode': 'import' };
import type { Consumable } from '@yume-chan/stream-extra' with { 'resolution-mode': 'import' };

export interface AdbShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface AdbShellExecutor {
  shell(command: string, timeoutMs?: number): Promise<AdbShellResult>;
  shellRaw(command: string, timeoutMs?: number): Promise<Buffer>;
  getProp(key: string): Promise<string>;
  reboot(): Promise<void>;
}

export interface AdbClientOptions {
  host: string;
  port?: number;
  keyStore: AdbCredentialStore;
  /** TCP connection timeout in milliseconds. Default: 8000. */
  connectTimeoutMs?: number;
  /** ADB handshake / RSA authorization timeout in milliseconds. Default: 15000. */
  authTimeoutMs?: number;
  /** Default timeout per shell command in milliseconds. Default: 10000. */
  commandTimeoutMs?: number;
  /** Automatically reconnect with exponential backoff on disconnect. Default: true. */
  autoReconnect?: boolean;
  /** Initial reconnect backoff delay in milliseconds. Default: 2000. */
  initialBackoffMs?: number;
  /** Maximum reconnect backoff delay in milliseconds. Default: 60000. */
  maxBackoffMs?: number;
  /** Callback invoked when ADB connection & authentication succeeds. */
  onConnected?: () => void;
  /** Callback invoked when the ADB connection drops or fails. */
  onDisconnected?: (reason: string) => void;
  /** Logger callback. */
  log?: (...args: unknown[]) => void;
}

export interface ConnectOptions {
  /** Override auth timeout (e.g. 60000 ms during first-time pairing). */
  authTimeoutMs?: number;
  /** Override TCP connect timeout. */
  connectTimeoutMs?: number;
}

type AdbModule = typeof import('@yume-chan/adb', { with: { 'resolution-mode': 'import' } });
type StreamExtraModule = typeof import('@yume-chan/stream-extra', { with: { 'resolution-mode': 'import' } });

interface LoadedModules {
  adb: AdbModule;
  streamExtra: StreamExtraModule;
}

interface QueueTask<T> {
  execute: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

const MAX_QUEUE_SIZE = 50;

let cachedModulesPromise: Promise<LoadedModules> | null = null;

async function loadModules(): Promise<LoadedModules> {
  if (!cachedModulesPromise) {
    cachedModulesPromise = Promise.all([
      import('@yume-chan/adb'),
      import('@yume-chan/stream-extra'),
    ])
      .then(([adb, streamExtra]) => ({ adb, streamExtra }))
      .catch((err: unknown) => {
        cachedModulesPromise = null;
        throw err;
      });
  }
  return cachedModulesPromise;
}

/**
 * Safely POSIX-single-quote a string for execution in Android `sh`.
 */
export function shellQuote(value: string): string {
  if (value.includes('\0')) {
    throw new Error('Shell argument must not contain NUL bytes');
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Validate and normalize an IP address or hostname.
 */
export function validateHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || trimmed.length > 255 || !/^[a-zA-Z0-9._:\-]+$/.test(trimmed)) {
    throw new Error(`Invalid host: "${host}"`);
  }
  return trimmed;
}

/**
 * Validate a TCP port number.
 */
export function validatePort(port: number): number {
  const parsed = Math.trunc(Number(port));
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid port: ${port}`);
  }
  return parsed;
}

/**
 * Pure Node.js ADB over TCP/IP client built on `@yume-chan/adb`.
 *
 * Features:
 * - Zero native binaries or `adb` CLI dependency (direct TCP/IP ADB daemon protocol)
 * - Persistent RSA authentication via `KeyStore`
 * - Per-device serialized FIFO command queue
 * - Per-command timeouts with clean stream abort
 * - Automatic reconnect with exponential backoff
 */
export class AdbClient implements AdbShellExecutor {
  private host: string;
  private port: number;
  private readonly keyStore: AdbCredentialStore;
  private readonly connectTimeoutMs: number;
  private readonly authTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly onConnected?: () => void;
  private readonly onDisconnected?: (reason: string) => void;
  private readonly log: (...args: unknown[]) => void;

  private socket: Socket | null = null;
  private abortPendingConnect: (() => void) | null = null;
  private transport: AdbDaemonTransport | null = null;
  private adb: Adb | null = null;

  private connectPromise: Promise<void> | null = null;
  private connectGeneration = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private destroyed = false;
  private manuallyDisconnected = false;

  private readonly queue: QueueTask<unknown>[] = [];
  private processingQueue = false;

  constructor(options: AdbClientOptions) {
    this.host = validateHost(options.host);
    this.port = validatePort(options.port ?? 5555);
    this.keyStore = options.keyStore;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 8000;
    this.authTimeoutMs = options.authTimeoutMs ?? 15000;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 10000;
    this.autoReconnect = options.autoReconnect ?? true;
    this.initialBackoffMs = options.initialBackoffMs ?? 2000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60000;
    this.onConnected = options.onConnected;
    this.onDisconnected = options.onDisconnected;
    this.log = options.log ?? (() => undefined);
  }

  public getEndpoint(): { host: string; port: number } {
    return { host: this.host, port: this.port };
  }

  public isConnected(): boolean {
    return this.adb !== null && this.transport !== null && !this.destroyed;
  }

  /**
   * Update host/port (e.g. from device settings or repair flow) and reconnect if not destroyed.
   * Schedules automatic backoff reconnect if the new endpoint is temporarily unreachable.
   */
  public async updateEndpoint(host: string, port: number): Promise<void> {
    this.host = validateHost(host);
    this.port = validatePort(port);
    this.reconnectAttempts = 0;
    this.manuallyDisconnected = false;
    this.clearReconnectTimer();
    await this.closeActiveConnection('Endpoint updated');
    if (!this.destroyed) {
      try {
        await this.connect();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`AdbClient(${this.host}:${this.port}): reconnect after endpoint update failed: ${msg}`);
        this.onDisconnected?.(msg);
        if (this.autoReconnect) {
          this.scheduleReconnect();
        }
        throw err;
      }
    }
  }

  /**
   * Establish and authenticate the ADB TCP/IP connection.
   * Concurrent calls coalesce onto the same connection attempt.
   */
  public async connect(options: ConnectOptions = {}): Promise<void> {
    if (this.destroyed) {
      throw new Error('AdbClient has been destroyed');
    }
    if (this.adb && this.transport) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.manuallyDisconnected = false;
    this.clearReconnectTimer();

    const gen = this.connectGeneration;
    const attempt = this.performConnect(options, gen);
    this.connectPromise = attempt;

    try {
      await attempt;
    } catch (err) {
      // Never leave autoReconnect stranded if a direct command triggered connect() while offline
      if (
        this.autoReconnect
        && !this.destroyed
        && !this.manuallyDisconnected
        && !this.isConnected()
        && this.connectGeneration === gen
      ) {
        this.scheduleReconnect();
      }
      throw err;
    } finally {
      if (this.connectPromise === attempt) {
        this.connectPromise = null;
      }
    }
  }

  /**
   * Start background connection with automatic retry on failure (never rejects).
   */
  public start(): void {
    if (this.destroyed) {
      return;
    }
    this.manuallyDisconnected = false;
    void this.connect().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`AdbClient(${this.host}:${this.port}): initial connect failed: ${msg}`);
      this.onDisconnected?.(msg);
      this.scheduleReconnect();
    });
  }

  /**
   * Execute an ADB shell command through the serialized command queue and return UTF-8 text output.
   */
  public async shell(command: string, timeoutMs = this.commandTimeoutMs): Promise<AdbShellResult> {
    return this.enqueue(async () => {
      const adb = await this.ensureConnected();
      const { streamExtra } = await loadModules();
      return this.runShellText(adb, streamExtra, command, timeoutMs);
    });
  }

  /**
   * Execute an ADB command through the serialized command queue and return raw binary bytes
   * (used for binary commands like `screencap -p` without `\r\n` mangling).
   */
  public async shellRaw(command: string, timeoutMs = this.commandTimeoutMs): Promise<Buffer> {
    return this.enqueue(async () => {
      const adb = await this.ensureConnected();
      const { streamExtra } = await loadModules();
      return this.runShellBinary(adb, streamExtra, command, timeoutMs);
    });
  }

  /**
   * Read an Android system property via `getprop`.
   */
  public async getProp(key: string): Promise<string> {
    if (!/^[a-zA-Z0-9._\-]+$/.test(key)) {
      throw new Error(`Invalid Android property key: "${key}"`);
    }
    const result = await this.shell(`getprop ${shellQuote(key)}`);
    return result.stdout.trim();
  }

  /**
   * Reboot the connected Android device.
   */
  public async reboot(): Promise<void> {
    await this.enqueue(async () => {
      const adb = await this.ensureConnected();
      await this.withTimeout(
        adb.power.reboot(),
        this.commandTimeoutMs,
        'ADB reboot timed out',
      );
    });
    // Device will immediately drop TCP upon reboot; proactively close local socket
    await this.closeActiveConnection('Device rebooting');
    if (!this.destroyed && !this.manuallyDisconnected) {
      this.onDisconnected?.('Device rebooting');
      if (this.autoReconnect) {
        this.scheduleReconnect();
      }
    }
  }

  /**
   * Gracefully disconnect without permanently destroying the client.
   */
  public async disconnect(): Promise<void> {
    this.manuallyDisconnected = true;
    this.clearReconnectTimer();
    this.rejectPendingQueue(new Error('ADB client disconnected'));
    await this.closeActiveConnection('Manual disconnect');
  }

  /**
   * Permanently tear down the client, cancel all timers, reject pending queue tasks, and close sockets.
   */
  public async destroy(): Promise<void> {
    this.destroyed = true;
    this.manuallyDisconnected = true;
    this.clearReconnectTimer();
    this.rejectPendingQueue(new Error('ADB client destroyed'));
    await this.closeActiveConnection('Client destroyed');
  }

  private async ensureConnected(): Promise<Adb> {
    if (this.destroyed) {
      throw new Error('AdbClient has been destroyed');
    }
    if (this.manuallyDisconnected) {
      throw new Error('ADB client is paused/disconnected');
    }
    if (!this.adb || !this.transport) {
      await this.connect();
    }
    if (!this.adb) {
      throw new Error('ADB connection is not established');
    }
    return this.adb;
  }

  private isConnectStale(generation: number): boolean {
    return this.destroyed || this.manuallyDisconnected || this.connectGeneration !== generation;
  }

  private async performConnect(options: ConnectOptions, generation: number): Promise<void> {
    const connectTimeout = options.connectTimeoutMs ?? this.connectTimeoutMs;
    const authTimeout = options.authTimeoutMs ?? this.authTimeoutMs;
    const serial = `${this.host}:${this.port}`;

    this.log(`AdbClient(${serial}): connecting...`);
    const { adb: adbMod, streamExtra } = await loadModules();
    if (this.isConnectStale(generation)) {
      throw new Error('ADB client closed during connection');
    }

    const socket = await this.openTcpSocket(this.host, this.port, connectTimeout);
    if (this.isConnectStale(generation)) {
      this.destroySocket(socket);
      throw new Error('ADB client closed during connection');
    }
    this.socket = socket;

    const connection = this.createDaemonConnection(socket, adbMod, streamExtra);

    let transport: AdbDaemonTransport;
    try {
      transport = await this.withTimeout(
        adbMod.AdbDaemonTransport.authenticate({
          serial,
          connection,
          credentialStore: this.keyStore,
          // Keep delayed ack enabled for Android 14 Wi-Fi / LAN throughput
          initialDelayedAckBytes: adbMod.ADB_DAEMON_DEFAULT_INITIAL_PAYLOAD_SIZE,
        }),
        authTimeout,
        `ADB authentication timed out after ${authTimeout} ms (confirm USB debugging prompt on display)`,
      );
    } catch (err) {
      this.destroySocket(socket);
      if (this.socket === socket) {
        this.socket = null;
      }
      throw err;
    }

    if (this.isConnectStale(generation)) {
      await Promise.resolve(transport.close()).catch(() => undefined);
      this.destroySocket(socket);
      if (this.socket === socket) {
        this.socket = null;
      }
      throw new Error('ADB client closed during connection');
    }

    const adbInstance = new adbMod.Adb(transport);
    this.transport = transport;
    this.adb = adbInstance;
    this.reconnectAttempts = 0;

    this.log(`AdbClient(${serial}): connected & authenticated (device=${transport.banner.model ?? 'unknown'})`);
    this.onConnected?.();

    // Monitor unexpected disconnections
    void transport.disconnected.then(
      () => {
        if (this.transport === transport) {
          this.handleUnexpectedDisconnect('ADB transport disconnected');
        }
      },
      (err: unknown) => {
        if (this.transport === transport) {
          const msg = err instanceof Error ? err.message : String(err);
          this.handleUnexpectedDisconnect(`ADB transport error: ${msg}`);
        }
      },
    );
  }

  private openTcpSocket(host: string, port: number, timeoutMs: number): Promise<Socket> {
    return new Promise<Socket>((resolve, reject) => {
      const socket = new Socket();
      let settled = false;

      const abort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        this.destroySocket(socket);
        reject(new Error(`TCP connection to ${host}:${port} aborted`));
      };
      this.abortPendingConnect = abort;

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        this.destroySocket(socket);
        reject(new Error(`TCP connection to ${host}:${port} timed out after ${timeoutMs} ms`));
      }, timeoutMs);

      const cleanup = (): void => {
        clearTimeout(timer);
        if (this.abortPendingConnect === abort) {
          this.abortPendingConnect = null;
        }
        socket.off('connect', onConnect);
        socket.off('error', onError);
        socket.off('close', onClose);
      };

      const onConnect = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        socket.setNoDelay(true);
        socket.setKeepAlive(true, 15000);
        resolve(socket);
      };

      const onError = (err: Error): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        socket.destroy();
        reject(new Error(`TCP connection to ${host}:${port} failed: ${err.message}`));
      };

      const onClose = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(new Error(`TCP connection to ${host}:${port} closed before connect`));
      };

      socket.once('connect', onConnect);
      socket.once('error', onError);
      socket.once('close', onClose);
      socket.connect(port, host);
    });
  }

  private createDaemonConnection(
    socket: Socket,
    adbMod: AdbModule,
    streamExtra: StreamExtraModule,
  ): AdbDaemonConnection {
    const duplex = new streamExtra.DuplexStreamFactory<
      AdbPacketData,
      Consumable<AdbPacketInit>
    >({
      close: () => {
        this.destroySocket(socket);
      },
      dispose: () => {
        this.destroySocket(socket);
      },
    });

    const rawReadable = new streamExtra.PushReadableStream<Uint8Array>((controller) => {
      let ended = false;

      const onData = (chunk: Buffer): void => {
        if (ended) {
          return;
        }
        const copy = new Uint8Array(chunk.byteLength);
        copy.set(chunk);
        socket.pause();
        void controller.enqueue(copy).then(
          (ok) => {
            if (ok && !ended && !socket.destroyed) {
              socket.resume();
            }
          },
          () => {
            // Stream closed/errored
          },
        );
      };

      const onEnd = (): void => {
        if (ended) {
          return;
        }
        ended = true;
        controller.close();
      };

      const onClose = (): void => {
        if (ended) {
          return;
        }
        ended = true;
        controller.close();
      };

      const onError = (err: Error): void => {
        if (ended) {
          return;
        }
        ended = true;
        controller.error(err);
      };

      socket.on('data', onData);
      socket.once('end', onEnd);
      socket.once('close', onClose);
      socket.once('error', onError);

      controller.abortSignal.addEventListener('abort', () => {
        ended = true;
        socket.off('data', onData);
        socket.off('end', onEnd);
        socket.off('close', onClose);
        socket.off('error', onError);
        this.destroySocket(socket);
      });
    });

    const packetReadable = duplex.wrapReadable(
      rawReadable.pipeThrough(new streamExtra.StructDeserializeStream(adbMod.AdbPacket)),
    );

    const serializer = new adbMod.AdbPacketSerializeStream();
    const socketSink = new streamExtra.Consumable.WritableStream<Uint8Array>({
      write: (chunk) => new Promise<void>((resolve, reject) => {
        if (socket.destroyed || !socket.writable) {
          reject(new Error('ADB TCP socket is closed'));
          return;
        }
        socket.write(chunk, (err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      }),
      close: () => {
        if (!socket.destroyed) {
          socket.end();
        }
      },
      abort: () => {
        this.destroySocket(socket);
      },
    });

    void serializer.readable.pipeTo(socketSink).catch(() => {
      this.destroySocket(socket);
    });

    const packetWritable = duplex.createWritable(serializer.writable);

    return {
      readable: packetReadable,
      writable: packetWritable,
    };
  }

  private async runShellText(
    adb: Adb,
    streamExtra: StreamExtraModule,
    command: string,
    timeoutMs: number,
  ): Promise<AdbShellResult> {
    const abortController = new streamExtra.AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        abortController.abort(new Error(`ADB shell command timed out after ${timeoutMs} ms`));
        reject(new Error(`ADB shell command timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });

    const execPromise = (async (): Promise<AdbShellResult> => {
      const shellProtocol = adb.subprocess.shellProtocol;
      if (shellProtocol) {
        // Pass [command] as single-element array so `splitCommand` does not alter shell syntax/quotes
        const proc = await shellProtocol.spawn([command], abortController.signal);
        try {
          const [stdout, stderr, exitCode] = await Promise.all([
            proc.stdout
              .pipeThrough(new streamExtra.TextDecoderStream())
              .pipeThrough(new streamExtra.ConcatStringStream()),
            proc.stderr
              .pipeThrough(new streamExtra.TextDecoderStream())
              .pipeThrough(new streamExtra.ConcatStringStream()),
            proc.exited,
          ]);
          return { stdout, stderr, exitCode };
        } finally {
          if (timedOut) {
            await Promise.resolve(proc.kill()).catch(() => undefined);
          }
        }
      }

      // Fallback for legacy devices without Shell v2
      const proc = await adb.subprocess.noneProtocol.spawn([command], abortController.signal);
      try {
        const stdout = await proc.output
          .pipeThrough(new streamExtra.TextDecoderStream())
          .pipeThrough(new streamExtra.ConcatStringStream());
        await proc.exited;
        return { stdout, stderr: '', exitCode: 0 };
      } finally {
        if (timedOut) {
          await Promise.resolve(proc.kill()).catch(() => undefined);
        }
      }
    })();

    try {
      return await Promise.race([execPromise, timeoutPromise]);
    } catch (err) {
      if (timedOut) {
        // Reset potentially stuck connection after timeout so subsequent commands recover cleanly
        void this.handleUnexpectedDisconnect('Command timeout; resetting ADB connection');
      }
      throw err;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      // Prevent unhandled rejection if execPromise settles after timeout
      execPromise.catch(() => undefined);
    }
  }

  private async runShellBinary(
    adb: Adb,
    streamExtra: StreamExtraModule,
    command: string,
    timeoutMs: number,
  ): Promise<Buffer> {
    const abortController = new streamExtra.AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        abortController.abort(new Error(`ADB binary command timed out after ${timeoutMs} ms`));
        reject(new Error(`ADB binary command timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    });

    const execPromise = (async (): Promise<Buffer> => {
      const shellProtocol = adb.subprocess.shellProtocol;
      if (shellProtocol) {
        const proc = await shellProtocol.spawn([command], abortController.signal);
        try {
          const [stdout, stderr, exitCode] = await Promise.all([
            proc.stdout.pipeThrough(new streamExtra.ConcatBufferStream()),
            proc.stderr
              .pipeThrough(new streamExtra.TextDecoderStream())
              .pipeThrough(new streamExtra.ConcatStringStream()),
            proc.exited,
          ]);
          if (exitCode !== 0 && stdout.byteLength === 0) {
            throw new Error(`ADB command failed (exit ${exitCode}): ${stderr.trim() || 'no output'}`);
          }
          return Buffer.from(stdout.buffer, stdout.byteOffset, stdout.byteLength);
        } finally {
          if (timedOut) {
            await Promise.resolve(proc.kill()).catch(() => undefined);
          }
        }
      }

      // Fallback using `exec:` service which preserves binary streams without PTY CR/LF translation
      const socket = await adb.createSocket(`exec:${command}`);
      try {
        const bytes = await socket.readable.pipeThrough(new streamExtra.ConcatBufferStream());
        return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      } finally {
        await Promise.resolve(socket.close()).catch(() => undefined);
      }
    })();

    try {
      return await Promise.race([execPromise, timeoutPromise]);
    } catch (err) {
      if (timedOut) {
        void this.handleUnexpectedDisconnect('Binary command timeout; resetting ADB connection');
      }
      throw err;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      execPromise.catch(() => undefined);
    }
  }

  private enqueue<T>(execute: () => Promise<T>): Promise<T> {
    if (this.destroyed) {
      return Promise.reject(new Error('AdbClient has been destroyed'));
    }
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      return Promise.reject(
        new Error(`ADB command queue full (${MAX_QUEUE_SIZE} pending commands); display may be unresponsive`),
      );
    }

    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        execute,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      if (!this.processingQueue) {
        void this.drainQueue();
      }
    });
  }

  private async drainQueue(): Promise<void> {
    if (this.processingQueue) {
      return;
    }
    this.processingQueue = true;

    try {
      while (this.queue.length > 0) {
        const task = this.queue.shift();
        if (!task) {
          continue;
        }
        if (this.destroyed) {
          task.reject(new Error('AdbClient has been destroyed'));
          continue;
        }
        try {
          const result = await task.execute();
          task.resolve(result);
        } catch (err) {
          task.reject(err);
        }
      }
    } finally {
      this.processingQueue = false;
    }
  }

  private rejectPendingQueue(error: Error): void {
    while (this.queue.length > 0) {
      const task = this.queue.shift();
      task?.reject(error);
    }
  }

  private handleUnexpectedDisconnect(reason: string): void {
    const hadConnection = this.adb !== null || this.transport !== null || this.socket !== null;
    this.adb = null;
    this.transport = null;
    if (this.socket) {
      this.destroySocket(this.socket);
      this.socket = null;
    }

    if (this.destroyed || this.manuallyDisconnected) {
      return;
    }

    if (hadConnection) {
      this.log(`AdbClient(${this.host}:${this.port}): ${reason}`);
      this.onDisconnected?.(reason);
    }

    if (this.autoReconnect) {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.manuallyDisconnected || !this.autoReconnect) {
      return;
    }
    if (this.reconnectTimer !== null || this.isConnected()) {
      return;
    }

    const baseDelay = Math.min(
      this.maxBackoffMs,
      this.initialBackoffMs * (2 ** this.reconnectAttempts),
    );
    // Add ±15% jitter
    const jitter = baseDelay * 0.15 * (Math.random() * 2 - 1);
    const delayMs = Math.max(500, Math.round(baseDelay + jitter));
    this.reconnectAttempts = Math.min(this.reconnectAttempts + 1, 10);

    this.log(`AdbClient(${this.host}:${this.port}): scheduling reconnect in ${delayMs} ms (attempt ${this.reconnectAttempts})`);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.destroyed || this.manuallyDisconnected) {
        return;
      }
      void this.connect().catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`AdbClient(${this.host}:${this.port}): reconnect failed: ${msg}`);
        this.onDisconnected?.(msg);
        this.scheduleReconnect();
      });
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async closeActiveConnection(reason: string): Promise<void> {
    this.connectGeneration += 1;
    this.connectPromise = null;

    const abortPending = this.abortPendingConnect;
    this.abortPendingConnect = null;
    if (abortPending) {
      abortPending();
    }

    const adb = this.adb;
    const transport = this.transport;
    const socket = this.socket;

    this.adb = null;
    this.transport = null;
    this.socket = null;

    if (adb) {
      this.log(`AdbClient(${this.host}:${this.port}): closing connection (${reason})`);
      await adb.close().catch(() => undefined);
    } else if (transport) {
      await Promise.resolve(transport.close()).catch(() => undefined);
    }

    if (socket) {
      this.destroySocket(socket);
    }
  }

  private destroySocket(socket: Socket): void {
    try {
      socket.removeAllListeners();
      // Keep a no-op error listener so deferred socket errors never crash Node
      socket.on('error', () => undefined);
      if (!socket.destroyed) {
        socket.destroy();
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) {
        clearTimeout(timer);
      }
    });
  }
}
