import {
  Browsers,
  DisconnectReason,
  isJidBroadcast,
  isJidStatusBroadcast,
  jidNormalizedUser,
  makeWASocket,
  useMultiFileAuthState,
  type BaileysEventMap,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { normalizePhoneNumber } from '../config/schema.js';
import { parseBaileysMessage } from './baileysParser.js';
import type { IncomingBotMessage, WhatsAppTransport } from './types.js';

/** Lo que el transporte usa del socket de Baileys (permite un socket falso en tests). */
export type SocketLike = Pick<WASocket, 'ev' | 'sendMessage' | 'end'> &
  Partial<Pick<WASocket, 'onWhatsApp' | 'signalRepository'>>;

export interface BaileysTransportOptions {
  /** Número del bot en cualquier formato (`+51 999-999-999`, `51999999999`…). */
  botPhoneNumber: string;
  /** Carpeta donde se guardan las credenciales (para no escanear el QR cada vez). */
  authDir: string;
  log?: (line: string) => void;
  /** Se llama con cada QR nuevo. Default: lo dibuja en la terminal. */
  onQr?: (qr: string) => void;
  /** Tiempo máximo para conectar (incluye escanear el QR). Default 180 s. */
  connectTimeoutMs?: number;
  /** Si se pierde la conexión, cuánto esperar a que vuelva antes de fallar un envío. Default 60 s. */
  sendWaitMs?: number;
  /** Backoff de reconexión: base y máximo. Default 1 s / 30 s. */
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  /** Nivel de log interno de Baileys (pino). Default `silent`. */
  logLevel?: string;
  /** Para tests: crea el socket en lugar de `makeWASocket`. */
  createSocket?: () => Promise<SocketLike>;
  now?: () => number;
}

/** La sesión de WhatsApp ya no es válida y reconectar no sirve. */
export class WhatsAppSessionError extends Error {
  override name = 'WhatsAppSessionError';
}

export const toBotJid = (phone: string): string => `${normalizePhoneNumber(phone)}@s.whatsapp.net`;

export interface BotMessageFilter {
  botJid: string;
  /** JID `@lid` del bot si se conoce (WhatsApp puede direccionar chats por LID en lugar del número). */
  botLid: string | null;
  /** Ignorar mensajes con timestamp anterior a este momento (ms). */
  notBeforeMs: number | null;
}

const toNumber = (v: unknown): number | null => {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object' && 'toNumber' in v && typeof v.toNumber === 'function') return v.toNumber() as number;
  return null;
};

const safeNormalize = (jid: string): string => {
  try {
    return jidNormalizedUser(jid) || jid;
  } catch {
    return jid;
  }
};

/**
 * ¿Es un mensaje del bot que hay que procesar? Descarta: mensajes propios (`fromMe`), estados y listas de
 * difusión, grupos/canales, otros chats y mensajes anteriores a `notBeforeMs` (historial viejo al reconectar).
 */
export function isMessageFromBot(msg: WAMessage, filter: BotMessageFilter): boolean {
  const key = msg.key;
  if (!key || key.fromMe) return false;
  const remote = key.remoteJid;
  if (!remote) return false;
  if (isJidStatusBroadcast(remote) || isJidBroadcast(remote) || remote.endsWith('@g.us') || remote.endsWith('@newsletter')) {
    return false;
  }
  const candidates = [remote, key.remoteJidAlt].filter((j): j is string => !!j).map(safeNormalize);
  const fromBot = candidates.some((j) => j === filter.botJid || (filter.botLid !== null && j === filter.botLid));
  if (!fromBot) return false;

  if (filter.notBeforeMs !== null) {
    const tsSec = toNumber(msg.messageTimestamp);
    // El timestamp de WhatsApp tiene resolución de segundos.
    if (tsSec !== null && tsSec > 0 && tsSec < Math.floor(filter.notBeforeMs / 1000)) return false;
  }
  return true;
}

const statusCodeOf = (err: unknown): number | undefined =>
  (err as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;

type Status = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed' | 'failed';

interface Waiter {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Transporte real con Baileys (WhatsApp Web multi-dispositivo).
 *
 * - Credenciales persistentes en `authDir` (`useMultiFileAuthState`): el QR solo se escanea la primera vez.
 * - Reconexión automática con backoff ante cortes transitorios. Si WhatsApp cierra la sesión (`loggedOut`)
 *   o la reemplaza otro cliente, falla con `WhatsAppSessionError` y explica qué hacer.
 * - Solo emite mensajes `notify` del chat del bot, posteriores a la primera conexión de esta ejecución.
 *   (Se usa la primera y no la última conexión: así no se pierden respuestas que llegan durante una reconexión.)
 * - `disconnect()` cierra el socket y cancela cualquier reconexión pendiente.
 */
export class BaileysTransport implements WhatsAppTransport {
  readonly botJid: string;
  private botLid: string | null = null;
  private socket: SocketLike | null = null;
  private status: Status = 'idle';
  private closing = false;
  private fatal: Error | null = null;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectedAt: number | null = null;
  private waiters: Waiter[] = [];
  private readonly listeners = new Set<(msg: IncomingBotMessage) => void>();
  private authState: Awaited<ReturnType<typeof useMultiFileAuthState>> | null = null;
  private readonly log: (line: string) => void;
  private readonly now: () => number;

  constructor(private readonly options: BaileysTransportOptions) {
    this.botJid = toBotJid(options.botPhoneNumber);
    this.log = options.log ?? (() => {});
    this.now = options.now ?? Date.now;
  }

  get state(): Status {
    return this.status;
  }

  get knownBotLid(): string | null {
    return this.botLid;
  }

  async connect(): Promise<void> {
    if (this.status === 'open') return;
    this.closing = false;
    this.fatal = null;
    this.attempts = 0;
    const opened = this.waitForOpen(this.options.connectTimeoutMs ?? 180_000, 'conectar');
    void this.startSocket();
    await opened;
  }

  async disconnect(): Promise<void> {
    this.closing = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.rejectWaiters(new Error('El transporte de WhatsApp se desconectó'));
    const sock = this.socket;
    this.socket = null;
    this.status = 'closed';
    if (sock) {
      try {
        await sock.end(undefined);
      } catch {
        // cerrar un socket ya caído puede fallar; no importa
      }
    }
  }

  async sendMessage(text: string): Promise<void> {
    if (this.fatal) throw this.fatal;
    if (this.status !== 'open' || !this.socket) {
      if (this.closing || this.status === 'idle') throw new Error('WhatsApp no está conectado');
      this.log('WhatsApp reconectando: esperando a que vuelva la conexión para enviar…');
      await this.waitForOpen(this.options.sendWaitMs ?? 60_000, 'enviar el mensaje');
    }
    const sent = await this.socket!.sendMessage(this.botJid, { text });
    const remote = sent?.key?.remoteJid;
    if (remote?.endsWith('@lid') && !this.botLid) this.botLid = safeNormalize(remote);
  }

  onIncomingMessage(handler: (msg: IncomingBotMessage) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  // ------------------------------------------------------------ internos

  private async defaultSocket(): Promise<SocketLike> {
    this.authState ??= await useMultiFileAuthState(this.options.authDir);
    const { state, saveCreds } = this.authState;
    const sock = makeWASocket({
      auth: state,
      logger: pino({ level: this.options.logLevel ?? 'silent' }),
      browser: Browsers.macOS('Desktop'),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldSyncHistoryMessage: () => false,
      generateHighQualityLinkPreview: false,
    });
    sock.ev.on('creds.update', () => void saveCreds());
    return sock;
  }

  private async startSocket(): Promise<void> {
    this.status = this.connectedAt === null ? 'connecting' : 'reconnecting';
    let sock: SocketLike;
    try {
      sock = await (this.options.createSocket ?? (() => this.defaultSocket()))();
    } catch (err) {
      this.fail(new Error(`No se pudo iniciar WhatsApp: ${(err as Error).message}`));
      return;
    }
    if (this.closing) {
      await Promise.resolve(sock.end(undefined)).catch(() => {});
      return;
    }
    this.socket = sock;
    sock.ev.on('connection.update', (u) => this.onConnectionUpdate(sock, u));
    sock.ev.on('messages.upsert', (u) => this.onUpsert(sock, u));
  }

  private onConnectionUpdate(sock: SocketLike, update: BaileysEventMap['connection.update']): void {
    if (sock !== this.socket || this.closing) return;

    if (update.qr) {
      if (this.options.onQr) this.options.onQr(update.qr);
      else {
        this.log('Escanea este QR con WhatsApp (Ajustes → Dispositivos vinculados → Vincular un dispositivo):');
        qrcode.generate(update.qr, { small: true });
      }
    }

    if (update.connection === 'open') {
      const wasReconnect = this.connectedAt !== null;
      this.status = 'open';
      this.attempts = 0;
      this.connectedAt ??= this.now();
      this.log(wasReconnect ? 'WhatsApp reconectado.' : `WhatsApp conectado. Bot: +${this.botJid.split('@')[0]}`);
      this.resolveWaiters();
      void this.lookupBot(sock);
      return;
    }

    if (update.connection === 'close') {
      const code = statusCodeOf(update.lastDisconnect?.error);
      if (code === DisconnectReason.loggedOut) {
        this.fail(
          new WhatsAppSessionError(
            `WhatsApp cerró la sesión (loggedOut). Borra la carpeta "${this.options.authDir}" ` +
              'y vuelve a ejecutar para escanear un QR nuevo.',
          ),
        );
        return;
      }
      if (code === DisconnectReason.connectionReplaced) {
        this.fail(
          new WhatsAppSessionError(
            'Otra instancia abrió esta misma sesión de WhatsApp (connectionReplaced). Cierra la otra ejecución y reintenta.',
          ),
        );
        return;
      }
      this.socket = null;
      this.status = 'reconnecting';
      const base = this.options.reconnectBaseDelayMs ?? 1000;
      const delay =
        code === DisconnectReason.restartRequired
          ? 0
          : Math.min(base * 2 ** this.attempts, this.options.reconnectMaxDelayMs ?? 30_000);
      this.attempts += 1;
      this.log(
        `Conexión con WhatsApp cerrada (código ${code ?? 'desconocido'}); reconectando` +
          (delay > 0 ? ` en ${Math.round(delay / 1000)}s` : '') +
          '…',
      );
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.closing) void this.startSocket();
      }, delay);
    }
  }

  private onUpsert(sock: SocketLike, { messages, type }: BaileysEventMap['messages.upsert']): void {
    if (sock !== this.socket || this.closing || type !== 'notify') return;
    const filter: BotMessageFilter = { botJid: this.botJid, botLid: this.botLid, notBeforeMs: this.connectedAt };
    for (const msg of messages) {
      if (!isMessageFromBot(msg, filter)) continue;
      const parsed = parseBaileysMessage(msg, this.now());
      if (!parsed) continue;
      for (const h of [...this.listeners]) h(parsed);
    }
  }

  /** Verifica que el número exista en WhatsApp y averigua su LID (no es fatal si falla). */
  private async lookupBot(sock: SocketLike): Promise<void> {
    try {
      const res = await sock.onWhatsApp?.(this.botJid);
      if (res && res.length > 0 && res.every((r) => !r.exists)) {
        this.log(`Aviso: el número +${this.botJid.split('@')[0]} no parece estar registrado en WhatsApp.`);
      }
    } catch {
      // sin datos: se sigue
    }
    try {
      const lid = await sock.signalRepository?.lidMapping?.getLIDForPN(this.botJid);
      if (lid) this.botLid = safeNormalize(lid);
    } catch {
      // sin LID conocido: se filtra solo por número (y remoteJidAlt)
    }
  }

  private waitForOpen(timeoutMs: number, what: string): Promise<void> {
    if (this.status === 'open') return Promise.resolve();
    if (this.fatal) return Promise.reject(this.fatal);
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(new Error(`No se pudo ${what}: WhatsApp no conectó en ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  private resolveWaiters(): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) {
      clearTimeout(w.timer);
      w.resolve();
    }
  }

  private rejectWaiters(err: Error): void {
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) {
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  private fail(err: Error): void {
    this.fatal = err;
    this.status = 'failed';
    const sock = this.socket;
    this.socket = null;
    if (sock) void Promise.resolve(sock.end(undefined)).catch(() => {});
    this.log(err.message);
    this.rejectWaiters(err);
  }
}
