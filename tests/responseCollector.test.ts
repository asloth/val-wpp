import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AbortError } from '../src/runner/clock.js';
import { MESSAGE_SEPARATOR, ResponseCollector } from '../src/runner/responseCollector.js';
import { FakeTransport } from './fakeTransport.js';

const timing = { firstResponseTimeoutMs: 1000, settleWindowMs: 300 };

describe('ResponseCollector', () => {
  let transport: FakeTransport;
  let collector: ResponseCollector;

  beforeEach(() => {
    vi.useFakeTimers();
    transport = new FakeTransport();
    collector = new ResponseCollector(transport, timing);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const expectClean = () => {
    expect(transport.listenerCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  };

  it('1 mensaje: DONE tras la ventana de settle, con latencia al primer mensaje', async () => {
    const p = collector.sendAndCollect('hola');
    await vi.advanceTimersByTimeAsync(120);
    transport.emit('¡Hola!');
    await vi.advanceTimersByTimeAsync(299);
    let resolved = false;
    void p.then(() => (resolved = true));
    await Promise.resolve();
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const r = await p;
    expect(r).toMatchObject({ status: 'DONE', combinedText: '¡Hola!', latencyMs: 120 });
    expect(r.messages).toHaveLength(1);
    expect(transport.sent).toEqual(['hola']);
    expectClean();
  });

  it('varios mensajes dentro de settleWindowMs se juntan; cada uno reinicia la ventana', async () => {
    const p = collector.sendAndCollect('menú');
    await vi.advanceTimersByTimeAsync(50);
    transport.emit('uno');
    await vi.advanceTimersByTimeAsync(250);
    transport.emit('dos', 'list');
    await vi.advanceTimersByTimeAsync(299);
    transport.emit('tres');
    await vi.advanceTimersByTimeAsync(300);

    const r = await p;
    expect(r.status).toBe('DONE');
    expect(r.latencyMs).toBe(50);
    expect(r.messages.map((m) => m.text)).toEqual(['uno', 'dos', 'tres']);
    expect(r.messages[1]?.kind).toBe('list');
    expect(r.combinedText).toBe(['uno', 'dos', 'tres'].join(MESSAGE_SEPARATOR));
    expectClean();
  });

  it('un mensaje que llega después del settle no entra en la respuesta', async () => {
    const p = collector.sendAndCollect('x');
    transport.emit('a');
    await vi.advanceTimersByTimeAsync(300);
    const r = await p;
    transport.emit('tarde');
    expect(r.messages.map((m) => m.text)).toEqual(['a']);
    expectClean();
  });

  it('TIMEOUT si no llega nada en firstResponseTimeoutMs', async () => {
    const p = collector.sendAndCollect('¿hay alguien?');
    await vi.advanceTimersByTimeAsync(999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p).toEqual({ status: 'TIMEOUT', messages: [], combinedText: '', latencyMs: null });
    expectClean();
  });

  it('se suscribe antes de enviar: captura respuestas emitidas durante sendMessage', async () => {
    transport.onSend = () => transport.emit('instantáneo');
    const p = collector.sendAndCollect('hola');
    await vi.advanceTimersByTimeAsync(300);
    const r = await p;
    expect(r).toMatchObject({ status: 'DONE', combinedText: 'instantáneo', latencyMs: 0 });
    expectClean();
  });

  it('cancelación con AbortSignal: rechaza con AbortError y limpia listener y timers', async () => {
    const ac = new AbortController();
    const p = collector.sendAndCollect('hola', ac.signal);
    const assertion = expect(p).rejects.toBeInstanceOf(AbortError);
    await vi.advanceTimersByTimeAsync(100);
    transport.emit('parcial');
    ac.abort();
    await assertion;
    expectClean();
  });

  it('con la señal ya abortada no envía nada', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(collector.sendAndCollect('hola', ac.signal)).rejects.toBeInstanceOf(AbortError);
    expect(transport.sent).toEqual([]);
    expectClean();
  });

  it('si sendMessage falla, rechaza con ese error y limpia', async () => {
    transport.sendError = new Error('sin red');
    await expect(collector.sendAndCollect('hola')).rejects.toThrow('sin red');
    expectClean();
  });

  it('llamadas sucesivas no acumulan listeners', async () => {
    for (let i = 0; i < 3; i++) {
      const p = collector.sendAndCollect(`m${i}`);
      transport.emit(`r${i}`);
      await vi.advanceTimersByTimeAsync(300);
      expect((await p).combinedText).toBe(`r${i}`);
    }
    expectClean();
  });
});
