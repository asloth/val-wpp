import { EventEmitter } from 'node:events';
import { DisconnectReason, type WAMessage } from '@whiskeysockets/baileys';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BaileysTransport,
  type BaileysTransportOptions,
  isMessageFromBot,
  type SocketLike,
  toBotJid,
  WhatsAppSessionError,
} from '../src/transport/baileysTransport.js';
import type { IncomingBotMessage } from '../src/transport/types.js';

const BOT = '51999999999@s.whatsapp.net';
const BOT_LID = '123456789@lid';
const T0 = 1_750_000_000_000; // ms

class FakeSocket {
  readonly ev = new EventEmitter();
  readonly sent: { jid: string; content: unknown }[] = [];
  ended = false;
  replyJid = BOT;
  sendMessage = vi.fn(async (jid: string, content: unknown) => {
    this.sent.push({ jid, content });
    return { key: { remoteJid: this.replyJid, fromMe: true, id: `out${this.sent.length}` } };
  });
  end = vi.fn(async () => {
    this.ended = true;
    this.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: new Error('local'), date: new Date() } });
  });
  onWhatsApp = vi.fn(async () => [{ jid: BOT, exists: true }]);
  signalRepository = { lidMapping: { getLIDForPN: vi.fn(async () => null as string | null) } };

  open() {
    this.ev.emit('connection.update', { connection: 'open' });
  }
  close(statusCode?: number) {
    const error = Object.assign(new Error('closed'), statusCode ? { output: { statusCode } } : {});
    this.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error, date: new Date() } });
  }
  incoming(messages: WAMessage[], type: 'notify' | 'append' = 'notify') {
    this.ev.emit('messages.upsert', { messages, type });
  }
}

const msg = (text: string, over: Partial<WAMessage['key']> = {}, tsSec = T0 / 1000 + 5): WAMessage =>
  ({
    key: { remoteJid: BOT, fromMe: false, id: `in-${text}`, ...over },
    messageTimestamp: tsSec,
    message: { conversation: text },
  }) as WAMessage;

function setup(opts: Partial<BaileysTransportOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const logs: string[] = [];
  const qrs: string[] = [];
  const transport = new BaileysTransport({
    botPhoneNumber: '+51 999-999-999',
    authDir: './auth_test',
    log: (l) => logs.push(l),
    onQr: (qr) => qrs.push(qr),
    reconnectBaseDelayMs: 1000,
    now: () => T0,
    createSocket: async () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s as unknown as SocketLike;
    },
    ...opts,
  });
  const received: IncomingBotMessage[] = [];
  transport.onIncomingMessage((m) => received.push(m));
  const last = () => sockets.at(-1)!;
  return { transport, sockets, last, logs, qrs, received };
}

/** Deja correr microtareas (creación asíncrona del socket). */
const flush = () => vi.advanceTimersByTimeAsync(0);

async function connected(opts: Partial<BaileysTransportOptions> = {}) {
  const t = setup(opts);
  const p = t.transport.connect();
  await flush();
  t.last().open();
  await p;
  return t;
}

describe('toBotJid / isMessageFromBot', () => {
  const filter = { botJid: BOT, botLid: null, notBeforeMs: T0 };

  it('normaliza el número a JID', () => {
    expect(toBotJid('+51 (999) 999-999')).toBe(BOT);
  });

  it('acepta mensajes del bot posteriores a la conexión', () => {
    expect(isMessageFromBot(msg('hola'), filter)).toBe(true);
    expect(isMessageFromBot(msg('hola', { remoteJid: '51999999999:3@s.whatsapp.net' }), filter)).toBe(true);
  });

  it('descarta fromMe, otros chats, estados, grupos y difusiones', () => {
    expect(isMessageFromBot(msg('x', { fromMe: true }), filter)).toBe(false);
    expect(isMessageFromBot(msg('x', { remoteJid: '51888888888@s.whatsapp.net' }), filter)).toBe(false);
    expect(isMessageFromBot(msg('x', { remoteJid: 'status@broadcast' }), filter)).toBe(false);
    expect(isMessageFromBot(msg('x', { remoteJid: '1203630@g.us', participant: BOT }), filter)).toBe(false);
    expect(isMessageFromBot(msg('x', { remoteJid: '12345@broadcast' }), filter)).toBe(false);
    expect(isMessageFromBot(msg('x', { remoteJid: null }), filter)).toBe(false);
  });

  it('descarta historial anterior a la conexión (con resolución de segundos)', () => {
    expect(isMessageFromBot(msg('viejo', {}, T0 / 1000 - 60), filter)).toBe(false);
    expect(isMessageFromBot(msg('mismo segundo', {}, T0 / 1000), filter)).toBe(true);
    expect(isMessageFromBot(msg('sin filtro', {}, 1), { ...filter, notBeforeMs: null })).toBe(true);
  });

  it('chats direccionados por @lid: por LID conocido o por remoteJidAlt', () => {
    const lidMsg = msg('lid', { remoteJid: BOT_LID });
    expect(isMessageFromBot(lidMsg, filter)).toBe(false);
    expect(isMessageFromBot(lidMsg, { ...filter, botLid: BOT_LID })).toBe(true);
    expect(isMessageFromBot(msg('alt', { remoteJid: BOT_LID, remoteJidAlt: BOT } as never), filter)).toBe(true);
  });
});

describe('BaileysTransport', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('connect espera a "open", muestra el QR y envía al JID del bot', async () => {
    const t = setup();
    const p = t.transport.connect();
    await flush();
    t.last().ev.emit('connection.update', { qr: 'QR-1' });
    t.last().open();
    await p;
    expect(t.qrs).toEqual(['QR-1']);
    expect(t.transport.state).toBe('open');

    await t.transport.sendMessage('hola bot');
    expect(t.last().sent).toEqual([{ jid: BOT, content: { text: 'hola bot' } }]);
  });

  it('solo emite mensajes notify del bot, parseados', async () => {
    const t = await connected();
    t.last().incoming([msg('respuesta 1')]);
    t.last().incoming([msg('historial')], 'append');
    t.last().incoming([msg('propio', { fromMe: true }), msg('otro', { remoteJid: '51111111111@s.whatsapp.net' })]);
    t.last().incoming([msg('viejo', {}, T0 / 1000 - 3600)]);
    t.last().incoming([{ key: { remoteJid: BOT, id: 'p' }, message: { protocolMessage: { type: 0 } } } as WAMessage]);
    t.last().incoming([msg('respuesta 2'), msg('estado', { remoteJid: 'status@broadcast' })]);
    expect(t.received.map((m) => m.text)).toEqual(['respuesta 1', 'respuesta 2']);
    expect(t.received[0]).toMatchObject({ kind: 'text', rawType: 'conversation', id: 'in-respuesta 1' });
  });

  it('aprende el LID del bot (lidMapping o al enviar) y acepta sus mensajes', async () => {
    const t = setup();
    const p = t.transport.connect();
    await flush();
    t.last().signalRepository.lidMapping.getLIDForPN.mockResolvedValue(BOT_LID);
    t.last().open();
    await p;
    await flush();
    expect(t.transport.knownBotLid).toBe(BOT_LID);
    t.last().incoming([msg('vía lid', { remoteJid: BOT_LID })]);
    expect(t.received.map((m) => m.text)).toEqual(['vía lid']);

    const t2 = await connected();
    t2.last().replyJid = '777@lid';
    await t2.transport.sendMessage('hola');
    expect(t2.transport.knownBotLid).toBe('777@lid');
  });

  it('avisa si el número del bot no está en WhatsApp', async () => {
    const t = setup();
    const p = t.transport.connect();
    await flush();
    t.last().onWhatsApp.mockResolvedValue([{ jid: BOT, exists: false }]);
    t.last().open();
    await p;
    await flush();
    expect(t.logs.some((l) => l.includes('no parece estar registrado'))).toBe(true);
  });

  it('reconecta con backoff ante cortes transitorios y sigue recibiendo', async () => {
    const t = await connected();
    t.last().close(DisconnectReason.connectionLost);
    expect(t.transport.state).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(999);
    expect(t.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sockets).toHaveLength(2);

    // Segundo corte antes de abrir: backoff 2 s.
    t.last().close(DisconnectReason.timedOut);
    await vi.advanceTimersByTimeAsync(1999);
    expect(t.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.sockets).toHaveLength(3);

    t.last().open();
    expect(t.transport.state).toBe('open');
    expect(t.logs).toContain('WhatsApp reconectado.');
    t.last().incoming([msg('tras reconectar')]);
    expect(t.received.map((m) => m.text)).toEqual(['tras reconectar']);
    // Mensajes del socket viejo se ignoran.
    t.sockets[0]!.incoming([msg('fantasma')]);
    expect(t.received).toHaveLength(1);
  });

  it('restartRequired (tras escanear el QR) reconecta de inmediato', async () => {
    const t = setup();
    const p = t.transport.connect();
    await flush();
    t.last().close(DisconnectReason.restartRequired);
    await flush();
    expect(t.sockets).toHaveLength(2);
    t.last().open();
    await p;
  });

  it('sendMessage durante una reconexión espera a que vuelva la conexión', async () => {
    const t = await connected();
    t.last().close(DisconnectReason.connectionClosed);
    const sending = t.transport.sendMessage('pendiente');
    await vi.advanceTimersByTimeAsync(1000);
    t.last().open();
    await sending;
    expect(t.last().sent).toEqual([{ jid: BOT, content: { text: 'pendiente' } }]);
  });

  it('loggedOut: no reconecta y falla con un mensaje claro sobre authDir', async () => {
    const t = setup();
    const p = t.transport.connect();
    await flush();
    t.last().close(DisconnectReason.loggedOut);
    await expect(p).rejects.toBeInstanceOf(WhatsAppSessionError);
    await expect(p).rejects.toThrow('Borra la carpeta "./auth_test"');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sockets).toHaveLength(1);
    await expect(t.transport.sendMessage('x')).rejects.toBeInstanceOf(WhatsAppSessionError);
  });

  it('connectionReplaced también es fatal', async () => {
    const t = await connected();
    t.last().close(DisconnectReason.connectionReplaced);
    await expect(t.transport.sendMessage('x')).rejects.toThrow('connectionReplaced');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sockets).toHaveLength(1);
  });

  it('disconnect cierra el socket y no deja reconexiones fantasma', async () => {
    const t = await connected();
    await t.transport.disconnect();
    expect(t.sockets[0]!.ended).toBe(true);
    expect(t.transport.state).toBe('closed');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.sockets).toHaveLength(1);
    await expect(t.transport.sendMessage('x')).rejects.toThrow('no está conectado');
  });

  it('disconnect durante una reconexión pendiente cancela el reintento', async () => {
    const t = await connected();
    t.last().close(DisconnectReason.connectionLost);
    await t.transport.disconnect();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.sockets).toHaveLength(1);
  });

  it('connect falla por timeout si nunca abre (ej. QR sin escanear)', async () => {
    const t = setup({ connectTimeoutMs: 5000 });
    const p = t.transport.connect();
    const assertion = expect(p).rejects.toThrow('WhatsApp no conectó en 5s');
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;
  });

  it('si crear el socket falla, connect rechaza con el motivo', async () => {
    const t = setup({
      createSocket: async () => {
        throw new Error('authDir ilegible');
      },
    });
    await expect(t.transport.connect()).rejects.toThrow('No se pudo iniciar WhatsApp: authDir ilegible');
  });
});
