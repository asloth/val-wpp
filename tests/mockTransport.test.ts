import { describe, expect, it } from 'vitest';
import { FastForwardClock } from '../src/runner/clock.js';
import { ResponseCollector } from '../src/runner/responseCollector.js';
import { FAST_MOCK_TIMING, MockWhatsAppTransport, type MockTransportOptions } from '../src/transport/mockTransport.js';

async function setup(opts: MockTransportOptions = {}) {
  const clock = FastForwardClock.virtual();
  const transport = new MockWhatsAppTransport({ clock, ...FAST_MOCK_TIMING, sessionTimeoutMs: 60_000, ...opts });
  await transport.connect();
  const collector = new ResponseCollector(transport, { firstResponseTimeoutMs: 200, settleWindowMs: 30 }, clock);
  const ask = (text: string) => collector.sendAndCollect(text);
  return { clock, transport, ask };
}

describe('MockWhatsAppTransport', () => {
  it('responde con una lista interactiva formateada cuando se pide el menú/opciones/productos', async () => {
    const { ask } = await setup();
    for (const q of ['¿Me pueden mostrar el menú de opciones?', 'qué productos tienen']) {
      const r = await ask(q);
      expect(r.messages).toHaveLength(1);
      expect(r.messages[0]).toMatchObject({ kind: 'list', rawType: 'listMessage' });
      expect(r.combinedText).toContain('📋 *Menú de opciones*');
      expect(r.combinedText).toMatch(/1\. .*Pizzas/);
    }
  });

  it('responde con varios mensajes seguidos', async () => {
    const { ask } = await setup();
    const r = await ask('¿Cuál es su horario de atención?');
    expect(r.messages.map((m) => m.kind)).toEqual(['text', 'text']);
    expect(r.messages[0]?.text).toContain('horario');
    const loc = await ask('¿Dónde están ubicados?');
    expect(loc.messages.map((m) => m.kind)).toEqual(['text', 'media']);
  });

  it('mantiene el contexto entre turnos de una conversación', async () => {
    const { ask, transport } = await setup();
    expect((await ask('Hola, quiero hacer un pedido')).messages[1]?.kind).toBe('buttons');
    expect((await ask('Quiero 2 pizzas medianas de pepperoni')).combinedText).toContain(
      'Anotado: 2 pizzas medianas de pepperoni',
    );
    expect(transport.conversation.order?.items).toBe('2 pizzas medianas de pepperoni');
    const done = await ask('Confirmo, envíenlo a mi dirección registrada');
    expect(done.messages).toHaveLength(2);
    expect(done.combinedText).toContain('Pedido confirmado: 2 pizzas medianas de pepperoni');

    await ask('Tengo un problema con mi último pedido');
    const ticket = await ask('Llegó incompleto, faltó una bebida');
    expect(ticket.messages).toHaveLength(3);
    expect(ticket.combinedText).toContain('«Tengo un problema con mi último pedido»');
  });

  it('el comando de reset borra la memoria', async () => {
    const { ask, transport } = await setup({ resetCommand: 'Reiniciar' });
    await ask('quiero hacer un pedido');
    await ask('quiero una pizza');
    expect((await ask('  REINICIAR ')).combinedText).toContain('empezamos de nuevo');
    expect(transport.resetsByCommand).toBe(1);
    expect((await ask('confirmo')).combinedText).toContain('No tengo ningún pedido pendiente');
  });

  it('olvida la conversación tras sessionTimeoutMs de inactividad', async () => {
    const { ask, transport, clock } = await setup();
    await ask('quiero hacer un pedido');
    await ask('quiero una pizza');
    clock.advance(59_000);
    expect(transport.conversation.order?.items).toBe('una pizza');
    clock.advance(1_000);
    expect((await ask('confirmo')).combinedText).toContain('No tengo ningún pedido pendiente');
    expect(transport.resetsByTimeout).toBe(1);
  });

  it('respeta la latencia configurada (determinista con random inyectado)', async () => {
    const clock = FastForwardClock.overReal();
    const transport = new MockWhatsAppTransport({ clock, latencyMs: { min: 40, max: 40 }, interMessageDelayMs: 5 });
    await transport.connect();
    const collector = new ResponseCollector(transport, { firstResponseTimeoutMs: 1000, settleWindowMs: 30 }, clock);
    const r = await collector.sendAndCollect('hola');
    expect(r.latencyMs).toBeGreaterThanOrEqual(35);
  });

  it('falla al enviar si no está conectado, y al desconectar cancela respuestas pendientes', async () => {
    const { transport } = await setup({ latencyMs: { min: 20, max: 20 } });
    const got: string[] = [];
    transport.onIncomingMessage((m) => got.push(m.text));
    await transport.sendMessage('hola');
    await transport.disconnect();
    await new Promise((r) => setTimeout(r, 40));
    expect(got).toEqual([]);
    await expect(transport.sendMessage('hola')).rejects.toThrow('no está conectado');
  });

  it('override y failSend permiten simular silencio y errores de red', async () => {
    const { ask, transport } = await setup({
      override: (t) => (t === 'silencio' ? null : undefined),
      failSend: (t) => t === 'caída',
    });
    expect((await ask('silencio')).status).toBe('TIMEOUT');
    await expect(ask('caída')).rejects.toThrow('Fallo simulado');
    expect(transport.sentMessages).toEqual(['silencio']);
  });

  it('responde a la navegación inicial típica de sessionSetup (Hola → Guía de productos → No identificarme)', async () => {
    const { ask } = await setup();
    const hola = await ask('Hola');
    expect(hola.status).toBe('DONE');
    expect(hola.combinedText).toContain('Guía de productos');
    const guia = await ask('Guía de productos');
    expect(guia.messages).toHaveLength(1);
    expect(guia.messages[0]).toMatchObject({ kind: 'buttons' });
    expect(guia.combinedText).toContain('[Botón: No identificarme]');
    expect((await ask('No identificarme')).combinedText).toBe('De acuerdo, ¿cómo te puedo ayudar?');
    // "productos" suelto sigue mostrando el menú.
    expect((await ask('qué productos tienen')).messages[0]?.kind).toBe('list');
  });

  it('recuerda al visitante tras "No identificarme" aunque se reinicie la conversación', async () => {
    const { ask } = await setup();
    // Fuera de contexto, "No identificarme" no se entiende.
    expect((await ask('No identificarme')).combinedText).toContain('No encontré respuesta');
    expect((await ask('Guía de productos')).combinedText).toContain('tipo de documento');
    expect((await ask('No identificarme')).combinedText).toBe('De acuerdo, ¿cómo te puedo ayudar?');
    await ask('reiniciar');
    // Ya es visitante conocido: entra directo y "No identificarme" vuelve a estar fuera de contexto.
    expect((await ask('Guía de productos')).combinedText).toBe('De acuerdo, ¿cómo te puedo ayudar?');
    expect((await ask('No identificarme')).combinedText).toContain('No encontré respuesta');
  });

  it('remembersVisitor=false: siempre vuelve a pedir el documento', async () => {
    const { ask } = await setup({ remembersVisitor: false });
    await ask('Guía de productos');
    await ask('No identificarme');
    expect((await ask('Guía de productos')).combinedText).toContain('tipo de documento');
  });
});
