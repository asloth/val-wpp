import type { IncomingBotMessage, WhatsAppTransport } from '../src/transport/types.js';

/** Transporte manual para tests: el test decide cuándo "responde" el bot con `emit()`. */
export class FakeTransport implements WhatsAppTransport {
  readonly sent: string[] = [];
  private readonly listeners = new Set<(msg: IncomingBotMessage) => void>();
  private seq = 0;
  /** Se ejecuta dentro de `sendMessage` (ej. para responder de forma síncrona). */
  onSend: ((text: string) => void) | null = null;
  sendError: Error | null = null;

  get listenerCount(): number {
    return this.listeners.size;
  }

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}

  async sendMessage(text: string): Promise<void> {
    if (this.sendError) throw this.sendError;
    this.sent.push(text);
    this.onSend?.(text);
  }

  onIncomingMessage(handler: (msg: IncomingBotMessage) => void): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  emit(text: string, kind: IncomingBotMessage['kind'] = 'text'): void {
    const msg: IncomingBotMessage = { id: `f${++this.seq}`, timestamp: Date.now(), text, kind };
    for (const h of [...this.listeners]) h(msg);
  }
}
