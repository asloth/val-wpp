import { type Clock, realClock } from '../runner/clock.js';
import type { IncomingBotMessage, IncomingMessageKind, WhatsAppTransport } from './types.js';

/** Un mensaje que el bot simulado va a enviar. */
export interface MockReply {
  text: string;
  kind: IncomingMessageKind;
  rawType?: string;
}

export interface MockTransportOptions {
  clock?: Clock;
  /** Fuente de aleatoriedad en [0, 1) para la latencia. */
  random?: () => number;
  /** Latencia del primer mensaje del bot (ms, rango inclusivo). Default 400–1200. */
  latencyMs?: { min: number; max: number };
  /** Separación entre mensajes de una respuesta multi-mensaje. Default 150. */
  interMessageDelayMs?: number;
  /** Comando que borra la memoria del bot. Default "reiniciar". */
  resetCommand?: string;
  /** Inactividad tras la cual el bot olvida la conversación. Default 180000. */
  sessionTimeoutMs?: number;
  /**
   * Hook para tests: devuelve las respuestas a usar (`null` = el bot no contesta) o `undefined`
   * para usar la lógica por defecto.
   */
  override?: (text: string) => MockReply[] | null | undefined;
  /**
   * Tras entrar una vez con "No identificarme", el número queda recordado como visitante
   * (aunque se reinicie la conversación) y "Guía de productos" ya no vuelve a pedir el documento. Default true.
   */
  remembersVisitor?: boolean;
  /** Hook para tests: si devuelve true, `sendMessage` falla como si se cayera la red. */
  failSend?: (text: string) => boolean;
}

/** Tiempos para demo instantánea y tests. */
export const FAST_MOCK_TIMING = { latencyMs: { min: 1, max: 4 }, interMessageDelayMs: 2 } as const;

interface Memory {
  /** Mensajes del usuario en esta conversación. */
  turns: number;
  order: { items: string | null } | null;
  complaint: string | null;
  /** "Guía de productos" pidió el tipo de documento y espera la respuesta. */
  awaitingId: boolean;
}

const emptyMemory = (): Memory => ({ turns: 0, order: null, complaint: null, awaitingId: false });

const normalize = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim();

const text = (t: string): MockReply => ({ text: t, kind: 'text', rawType: 'conversation' });

const MENU_LIST: MockReply = {
  kind: 'list',
  rawType: 'listMessage',
  text: [
    '📋 *Menú de opciones*',
    'Elige una opción:',
    '1. 🍕 Pizzas — medianas y familiares',
    '2. 🥤 Bebidas — gaseosas y jugos',
    '3. 🍰 Postres — del día',
    '4. 🙋 Hablar con un asesor',
    '[Lista: Ver opciones]',
  ].join('\n'),
};

/**
 * Bot de WhatsApp simulado, con memoria de conversación en proceso.
 *
 * Responde según palabras clave del prompt: listas interactivas (menú/opciones/productos), respuestas de
 * 2–3 mensajes seguidos (horario, confirmación de pedido, reclamos), botones y ubicación. Recuerda el pedido
 * o el reclamo en curso entre turnos, y lo olvida al recibir `resetCommand` o tras `sessionTimeoutMs` sin
 * mensajes (según el reloj inyectado).
 */
export class MockWhatsAppTransport implements WhatsAppTransport {
  /** Mensajes recibidos del usuario, en orden (incluye comandos de reset). */
  readonly sentMessages: string[] = [];
  /** Veces que la memoria se borró por el comando de reset. */
  resetsByCommand = 0;
  /** Veces que la memoria se borró por inactividad. */
  resetsByTimeout = 0;
  /** El número ya entró como visitante (no se borra con el reset de la conversación). */
  knownVisitor = false;

  private connected = false;
  private readonly listeners = new Set<(msg: IncomingBotMessage) => void>();
  private readonly pending = new Set<() => void>();
  private memory = emptyMemory();
  private lastActivityAt: number | null = null;
  private seq = 0;
  private orderSeq = 100;
  private ticketSeq = 500;
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly latency: { min: number; max: number };
  private readonly gap: number;
  private readonly resetCommand: string;
  private readonly sessionTimeoutMs: number;

  constructor(private readonly options: MockTransportOptions = {}) {
    this.clock = options.clock ?? realClock;
    this.random = options.random ?? Math.random;
    this.latency = options.latencyMs ?? { min: 400, max: 1200 };
    this.gap = options.interMessageDelayMs ?? 150;
    this.resetCommand = normalize(options.resetCommand ?? 'reiniciar');
    this.sessionTimeoutMs = options.sessionTimeoutMs ?? 180_000;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  /** Copia de la memoria actual del bot (para tests). */
  get conversation(): Readonly<Memory> {
    return structuredClone(this.memory);
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    for (const cancel of this.pending) cancel();
    this.pending.clear();
  }

  onIncomingMessage(handler: (msg: IncomingBotMessage) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  async sendMessage(message: string): Promise<void> {
    if (!this.connected) throw new Error('MockWhatsAppTransport: no está conectado');
    if (this.options.failSend?.(message)) throw new Error('Fallo simulado de red al enviar el mensaje');
    this.sentMessages.push(message);

    const now = this.clock.now();
    if (this.lastActivityAt !== null && now - this.lastActivityAt >= this.sessionTimeoutMs) {
      this.memory = emptyMemory();
      this.resetsByTimeout += 1;
    }
    this.lastActivityAt = now;

    const overridden = this.options.override?.(message);
    const replies = overridden === undefined ? this.respond(message) : overridden;
    if (!replies || replies.length === 0) return;

    const span = Math.max(0, this.latency.max - this.latency.min);
    const first = this.latency.min + Math.floor(this.random() * (span + 1));
    replies.forEach((reply, i) => this.schedule(reply, first + i * this.gap));
  }

  private schedule(reply: MockReply, delayMs: number): void {
    const cancel = this.clock.setTimer(() => {
      this.pending.delete(cancel);
      if (!this.connected) return;
      this.lastActivityAt = this.clock.now();
      const msg: IncomingBotMessage = {
        id: `mock-${++this.seq}`,
        timestamp: this.clock.now(),
        text: reply.text,
        kind: reply.kind,
        ...(reply.rawType ? { rawType: reply.rawType } : {}),
      };
      for (const handler of [...this.listeners]) handler(msg);
    }, delayMs);
    this.pending.add(cancel);
  }

  /** Lógica del bot simulado. Determinista: solo depende del texto y de la memoria. */
  private respond(raw: string): MockReply[] {
    const msg = normalize(raw);
    const mem = this.memory;

    if (msg === this.resetCommand) {
      this.memory = emptyMemory();
      this.resetsByCommand += 1;
      return [text('🔄 Listo, empezamos de nuevo. ¿En qué puedo ayudarte?')];
    }
    mem.turns += 1;

    // Navegación inicial al estilo de bots bancarios (pasos típicos de `sessionSetup`).
    const awaitingId = mem.awaitingId;
    mem.awaitingId = false;
    if (/^guia de productos\b/.test(msg)) {
      if (this.knownVisitor && (this.options.remembersVisitor ?? true)) {
        return [text('De acuerdo, ¿cómo te puedo ayudar?')];
      }
      mem.awaitingId = true;
      return [
        {
          kind: 'buttons',
          rawType: 'buttonsMessage',
          text:
            'Para darte información de nuestros productos, elige tu tipo de documento o continúa sin identificarte.\n' +
            '[Botón: DNI] [Botón: Carné de extranjería] [Botón: No identificarme]',
        },
      ];
    }
    if (/^no identificarme\b/.test(msg)) {
      if (!awaitingId) {
        return [text('No encontré respuesta a tu consulta. Escribe «Hola» para ver el menú principal.')];
      }
      this.knownVisitor = true;
      return [text('De acuerdo, ¿cómo te puedo ayudar?')];
    }

    if (/\b(menu|opciones|productos|catalogo|carta)\b/.test(msg)) return [MENU_LIST];

    if (/\bhorario|\babren\b|\batienden\b/.test(msg)) {
      return [
        text('🕒 Nuestro horario de atención es de lunes a sábado de 9:00 a 22:00, y domingos de 10:00 a 20:00.'),
        text('¿Te ayudo con algo más?'),
      ];
    }

    if (/\bconfirm/.test(msg)) {
      if (!mem.order?.items) {
        return [text('🤔 No tengo ningún pedido pendiente para confirmar. Escribe «quiero hacer un pedido» para empezar.')];
      }
      const items = mem.order.items;
      mem.order = null;
      return [
        text(`✅ Pedido confirmado: ${items}.`),
        text(`🛵 Llegará a tu dirección registrada en 30–40 min. N° de pedido: #P-${++this.orderSeq}`),
      ];
    }

    if (/\b(problema|reclamo|queja)\b/.test(msg)) {
      mem.complaint = raw.trim();
      return [text('Lamento mucho el inconveniente 😔. ¿Me cuentas qué pasó?')];
    }

    if (mem.complaint) {
      const first = mem.complaint;
      mem.complaint = null;
      return [
        text('Gracias por contarnos el detalle 🙏'),
        text(`Registré tu reclamo: «${first}» — «${raw.trim()}».`),
        text(`Ticket #R-${++this.ticketSeq}. Un asesor te escribirá en menos de 24 horas.`),
      ];
    }

    if (/\bpedido\b/.test(msg) && /\b(hacer|quiero|nuevo|pedir)\b/.test(msg)) {
      mem.order = { items: null };
      return [
        text('¡Genial! Vamos con tu pedido 🍕'),
        {
          kind: 'buttons',
          rawType: 'buttonsMessage',
          text: '¿Qué te gustaría pedir?\n[Botón: Ver menú] [Botón: Lo de siempre]',
        },
      ];
    }

    const wants = /\b(?:quiero|quisiera|dame)\s+(.+)$/i.exec(raw.trim().replace(/[.!?¡¿]+$/u, ''));
    if (wants && mem.order) {
      mem.order.items = wants[1]!.trim();
      return [
        {
          kind: 'buttons',
          rawType: 'buttonsMessage',
          text: `📝 Anotado: ${mem.order.items}.\n¿Confirmas el pedido?\n[Botón: Confirmar] [Botón: Cancelar]`,
        },
      ];
    }

    if (/\b(ubica|ubicados|direccion|donde|local)/.test(msg)) {
      return [
        text('Estamos en Av. Principal 123, Miraflores, Lima.'),
        { kind: 'media', rawType: 'locationMessage', text: '[Ubicación] Av. Principal 123, Miraflores (-12.1211, -77.0297)' },
      ];
    }

    if (/^(hola|buenas|buenos dias|buenas tardes|buenas noches)\b/.test(msg)) {
      return [
        text('¡Hola! 👋 Soy el asistente virtual. Puedo mostrarte el menú, tomar tu pedido o ayudarte con un reclamo.'),
        {
          kind: 'list',
          rawType: 'listMessage',
          text: '¿Qué necesitas hoy?\n[Lista: Ver opciones]\n• Guía de productos\n• Hacer un pedido\n• Reclamos',
        },
      ];
    }

    return [
      text(
        `Recibí tu mensaje: «${raw.trim()}». Todavía no sé responder eso; un asesor te escribirá pronto.` +
          (mem.turns > 1 ? ` (mensaje ${mem.turns} de esta conversación)` : ''),
      ),
    ];
  }
}
