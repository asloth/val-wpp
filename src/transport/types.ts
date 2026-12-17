export type IncomingMessageKind = 'text' | 'list' | 'buttons' | 'media' | 'unknown';

/** Mensaje recibido del bot, ya convertido a texto legible (listas, botones y media incluidos). */
export interface IncomingBotMessage {
  id: string;
  /** Momento de recepción en ms (según el reloj del transporte). */
  timestamp: number;
  text: string;
  kind: IncomingMessageKind;
  /** Tipo original del protocolo (ej. `listMessage`), útil para depurar. */
  rawType?: string;
}

/**
 * Contrato del transporte de WhatsApp. El runner solo depende de esto, así el transporte real (Baileys, Fase 3)
 * y el simulado son intercambiables.
 */
export interface WhatsAppTransport {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /** Envía un mensaje de texto al bot. Resuelve cuando el mensaje salió (no cuando el bot responde). */
  sendMessage(text: string): Promise<void>;
  /** Suscribe un handler a los mensajes del bot. Devuelve la función para desuscribirse. */
  onIncomingMessage(handler: (msg: IncomingBotMessage) => void): () => void;
}
