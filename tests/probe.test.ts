import { describe, expect, it } from 'vitest';
import { FastForwardClock } from '../src/runner/clock.js';
import { formatProbeReport, runProbe } from '../src/runner/probe.js';
import { FAST_MOCK_TIMING, MockWhatsAppTransport, type MockTransportOptions } from '../src/transport/mockTransport.js';
import { makeConfig } from './helpers.js';

function setup(
  sessionReset: Record<string, unknown>,
  mock: MockTransportOptions = {},
  sessionSetup?: Record<string, unknown>,
) {
  const config = makeConfig({
    response: { firstResponseTimeoutMs: 200, settleWindowMs: 30 },
    sessionReset,
    ...(sessionSetup ? { sessionSetup } : {}),
  });
  const clock = FastForwardClock.virtual();
  const transport = new MockWhatsAppTransport({ clock, ...FAST_MOCK_TIMING, ...mock });
  return { config, clock, transport };
}

describe('probe', () => {
  it('envía un único mensaje y reporta cantidad, kind, rawType, latencia y texto exacto', async () => {
    const { config, clock, transport } = setup({ strategy: 'none' });
    const result = await runProbe({ config, transport, clock, message: '¿Cuál es su horario de atención?' });

    expect(transport.sentMessages).toEqual(['¿Cuál es su horario de atención?']);
    expect(transport.isConnected).toBe(false);
    expect(result.reset).toBeNull();
    expect(result.response?.messages).toHaveLength(2);

    const report = formatProbeReport(result, config);
    expect(report).toContain('Respuesta (DONE):');
    expect(report).toMatch(/Mensajes: 2 · latencia al primero: \d+ ms/);
    expect(report).toContain('[1/2] kind=text rawType=conversation');
    expect(report).toContain('    │ ¿Te ayudo con algo más?');
    expect(report).toContain('El bot respondió en 2 mensajes');
  });

  it('muestra listas formateadas', async () => {
    const { config, clock, transport } = setup({ strategy: 'none' });
    const report = formatProbeReport(await runProbe({ config, transport, clock, message: 'menú' }), config);
    expect(report).toContain('kind=list rawType=listMessage');
    expect(report).toContain('    │ 📋 *Menú de opciones*');
    expect(report).toContain('Tipos recibidos: list');
  });

  it('--reset con command: envía el comando y muestra la respuesta del bot', async () => {
    const { config, clock, transport } = setup({ strategy: 'command', resetCommand: 'reiniciar' });
    const result = await runProbe({ config, transport, clock, message: 'hola', reset: true });
    expect(transport.sentMessages).toEqual(['hola', 'reiniciar']);
    expect(result.reset?.commandSent).toBe(true);
    expect(formatProbeReport(result, config)).toMatch(/Reset \(command\)[\s\S]*empezamos de nuevo/);
  });

  it('--reset con timeout: solo espera, sin enviar comando', async () => {
    const { config, clock, transport } = setup({ strategy: 'timeout', sessionTimeoutMs: 90_000 });
    const result = await runProbe({ config, transport, clock, message: 'hola', reset: true });
    expect(transport.sentMessages).toEqual(['hola']);
    expect(clock.sleeps.reduce((a, b) => a + b, 0)).toBe(90_000);
    expect(formatProbeReport(result, config)).toContain('solo espera de inactividad');
  });

  it('TIMEOUT: lo informa y sugiere qué revisar', async () => {
    const { config, clock, transport } = setup({ strategy: 'none' }, { override: () => null });
    const result = await runProbe({ config, transport, clock, message: 'hola' });
    const report = formatProbeReport(result, config);
    expect(report).toContain('el bot no respondió: TIMEOUT');
    expect(report).toContain('firstResponseTimeoutMs');
  });

  it('--setup: envía los pasos de sessionSetup antes del mensaje y los muestra en el reporte', async () => {
    const steps = { messages: ['Hola', 'Guía de productos', 'No identificarme'] };
    const { config, clock, transport } = setup({ strategy: 'none' }, {}, steps);
    const result = await runProbe({ config, transport, clock, message: '¿Qué tarjetas tienen?', setup: true });
    expect(transport.sentMessages).toEqual([...steps.messages, '¿Qué tarjetas tienen?']);
    expect(result.setup?.steps.map((s) => s.status)).toEqual(['DONE', 'DONE', 'DONE']);
    const report = formatProbeReport(result, config);
    expect(report).toContain('Setup (3/3 paso(s)):');
    expect(report).toContain('setup [2/3] "Guía de productos" → DONE');
    expect(report).toContain('│ De acuerdo, ¿cómo te puedo ayudar?');
    expect(report).toContain('Respuesta (DONE):');

    // Sin --setup no se envían los pasos aunque estén configurados.
    const plain = setup({ strategy: 'none' }, {}, steps);
    await runProbe({ config: plain.config, transport: plain.transport, clock: plain.clock, message: 'hola' });
    expect(plain.transport.sentMessages).toEqual(['hola']);
  });

  it('--setup: si un paso falla (abortSessionOnFailure) no envía el mensaje y lo explica', async () => {
    const { config, clock, transport } = setup(
      { strategy: 'none' },
      { override: (t) => (t === 'Guía de productos' ? null : undefined) },
      { messages: ['Hola', 'Guía de productos', 'No identificarme'] },
    );
    const result = await runProbe({ config, transport, clock, message: '¿Qué tarjetas tienen?', setup: true });
    expect(transport.sentMessages).toEqual(['Hola', 'Guía de productos']);
    expect(result.response).toBeNull();
    const report = formatProbeReport(result, config);
    expect(report).toContain('setup [2/3] "Guía de productos" → TIMEOUT');
    expect(report).toContain('Mensaje NO enviado: falló el setup en el paso 2/3 ("Guía de productos")');
  });

  it('--mock --setup con paso condicional: ejecutado la primera vez y OMITIDO cuando el bot ya recuerda al visitante', async () => {
    const steps = {
      messages: [
        'Hola',
        'Guía de productos',
        { message: 'No identificarme', ifPreviousMatches: 'no identificarme|tipo de documento' },
      ],
    };
    const { config, clock, transport } = setup({ strategy: 'none' }, {}, steps);

    const first = await runProbe({ config, transport, clock, message: '¿Qué tarjetas tienen?', setup: true });
    const firstReport = formatProbeReport(first, config);
    expect(firstReport).toContain('Setup (3/3 paso(s)):');
    expect(firstReport).toContain(
      'setup [3/3] "No identificarme" [si la respuesta previa matchea /no identificarme|tipo de documento/i] → DONE',
    );

    // Mismo bot (recuerda al visitante): "Guía de productos" ya no pide documento → el paso 3 se omite.
    const second = await runProbe({ config, transport, clock, message: '¿Qué tarjetas tienen?', setup: true });
    expect(transport.sentMessages.filter((m) => m === 'No identificarme')).toHaveLength(1);
    const report = formatProbeReport(second, config);
    expect(report).toContain('Setup (3/3 paso(s), 1 omitido(s) por condición):');
    expect(report).toContain(
      'setup [3/3] "No identificarme" [si la respuesta previa matchea /no identificarme|tipo de documento/i] → ' +
        'OMITIDO (respuesta previa no matchea /no identificarme|tipo de documento/i)',
    );
    expect(report).toContain('Respuesta (DONE):');
  });
});
