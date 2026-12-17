import type { proto } from '@whiskeysockets/baileys';
import type { IncomingBotMessage, IncomingMessageKind } from './types.js';

type Msg = proto.IMessage;
type Long = { toNumber(): number };

interface Formatted {
  text: string;
  kind: IncomingMessageKind;
  rawType: string;
}

/** Wrappers que solo envuelven el contenido real (mensajes temporales, ver una vez, documento con caption…). */
const WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
] as const satisfies readonly (keyof Msg)[];

/** Tipos que no son contenido visible para el usuario: se ignoran. */
const IGNORED = new Set<string>([
  'protocolMessage',
  'reactionMessage',
  'encReactionMessage',
  'senderKeyDistributionMessage',
  'fastRatchetKeySenderKeyDistributionMessage',
  'messageContextInfo',
  'pollUpdateMessage',
  'keepInChatMessage',
  'pinInChatMessage',
  'deviceSentMessage',
  'placeholderMessage',
  'stickerSyncRmrMessage',
]);

const clean = (s: string | null | undefined): string => (s ?? '').trim();

/** Une las líneas no vacías. */
const lines = (...parts: (string | null | undefined | false)[]): string =>
  parts
    .filter((p): p is string => typeof p === 'string')
    .map((p) => p.trim())
    .filter(Boolean)
    .join('\n');

const toNumber = (v: number | Long | null | undefined): number | null => {
  if (v === null || v === undefined) return null;
  return typeof v === 'number' ? v : v.toNumber();
};

const duration = (seconds: number | null | undefined) => (seconds ? ` ${seconds}s` : '');

/** Desenvuelve wrappers (pueden anidarse, ej. ephemeral → viewOnce → imagen). */
export function unwrapMessage(message: Msg | null | undefined): Msg | null {
  let current = message ?? null;
  for (let depth = 0; current && depth < 8; depth++) {
    const wrapper = WRAPPERS.find((w) => current?.[w]?.message);
    if (!wrapper) break;
    current = current[wrapper]!.message ?? null;
  }
  return current;
}

function safeJson(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const arr = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];

function formatRow(title: string, description: string): string {
  return `• ${title || '(sin título)'}${description ? ` — ${description}` : ''}`;
}

// ---------------------------------------------------------------- media

function formatMedia(m: Msg): Formatted | null {
  if (m.imageMessage) {
    return { kind: 'media', rawType: 'imageMessage', text: lines('[Imagen]', m.imageMessage.caption) };
  }
  if (m.videoMessage) {
    const label = m.videoMessage.gifPlayback ? '[GIF]' : `[Video${duration(m.videoMessage.seconds)}]`;
    return { kind: 'media', rawType: 'videoMessage', text: lines(label, m.videoMessage.caption) };
  }
  if (m.ptvMessage) {
    return { kind: 'media', rawType: 'ptvMessage', text: lines(`[Video circular${duration(m.ptvMessage.seconds)}]`, m.ptvMessage.caption) };
  }
  if (m.documentMessage) {
    const d = m.documentMessage;
    const name = clean(d.fileName) || clean(d.title);
    return { kind: 'media', rawType: 'documentMessage', text: lines(name ? `[Documento: ${name}]` : '[Documento]', d.caption) };
  }
  if (m.audioMessage) {
    const label = m.audioMessage.ptt ? '[Nota de voz' : '[Audio';
    return { kind: 'media', rawType: 'audioMessage', text: `${label}${duration(m.audioMessage.seconds)}]` };
  }
  if (m.stickerMessage) return { kind: 'media', rawType: 'stickerMessage', text: '[Sticker]' };
  if (m.locationMessage || m.liveLocationMessage) {
    const l = m.locationMessage ?? m.liveLocationMessage!;
    const name = 'name' in l ? clean(l.name) : '';
    const address = 'address' in l ? clean(l.address) : '';
    const coords =
      l.degreesLatitude != null && l.degreesLongitude != null ? `(${l.degreesLatitude}, ${l.degreesLongitude})` : '';
    const label = m.liveLocationMessage ? '[Ubicación en tiempo real]' : '[Ubicación]';
    return {
      kind: 'media',
      rawType: m.liveLocationMessage ? 'liveLocationMessage' : 'locationMessage',
      text: [label, [name, address].filter(Boolean).join(', '), coords].filter(Boolean).join(' '),
    };
  }
  if (m.contactMessage) {
    return { kind: 'media', rawType: 'contactMessage', text: `[Contacto: ${clean(m.contactMessage.displayName) || 'sin nombre'}]` };
  }
  if (m.contactsArrayMessage) {
    const names = (m.contactsArrayMessage.contacts ?? []).map((c) => clean(c.displayName)).filter(Boolean);
    return { kind: 'media', rawType: 'contactsArrayMessage', text: `[Contactos: ${names.join(', ') || 'sin nombre'}]` };
  }
  return null;
}

/** Etiqueta breve para el adjunto de un encabezado (botones, plantillas, interactivos). */
function headerMediaLabel(h: {
  imageMessage?: proto.Message.IImageMessage | null;
  videoMessage?: proto.Message.IVideoMessage | null;
  documentMessage?: proto.Message.IDocumentMessage | null;
  locationMessage?: proto.Message.ILocationMessage | null;
}): string | null {
  if (h.imageMessage) return '[Imagen]';
  if (h.videoMessage) return '[Video]';
  if (h.documentMessage) {
    const name = clean(h.documentMessage.fileName) || clean(h.documentMessage.title);
    return name ? `[Documento: ${name}]` : '[Documento]';
  }
  if (h.locationMessage) return `[Ubicación]${h.locationMessage.name ? ` ${clean(h.locationMessage.name)}` : ''}`;
  return null;
}

// ---------------------------------------------------------------- listas y botones

function formatListMessage(l: proto.Message.IListMessage): Formatted {
  const sections = (l.sections ?? []).map((s) =>
    lines(
      s.title ? `— ${clean(s.title)} —` : null,
      ...(s.rows ?? []).map((r) => formatRow(clean(r.title), clean(r.description))),
    ),
  );
  return {
    kind: 'list',
    rawType: 'listMessage',
    text: lines(
      l.title ? `*${clean(l.title)}*` : null,
      l.description,
      l.buttonText ? `[Lista: ${clean(l.buttonText)}]` : '[Lista]',
      ...sections,
      l.footerText ? `_${clean(l.footerText)}_` : null,
    ),
  };
}

/** Formatea un botón de `nativeFlowMessage`. JSON inválido → etiqueta genérica, nunca excepción. */
function formatNativeFlowButton(b: proto.Message.InteractiveMessage.NativeFlowMessage.INativeFlowButton): {
  text: string;
  isList: boolean;
} {
  const name = clean(b.name) || 'botón';
  const params = safeJson(b.buttonParamsJson);
  if (!params) return { text: `[Botón: ${name} (parámetros ilegibles)]`, isList: name === 'single_select' };
  const display = str(params.display_text) || str(params.title);

  switch (name) {
    case 'single_select': {
      const sections = arr(params.sections).map((s) =>
        lines(
          str(s.title) ? `— ${str(s.title)} —` : null,
          ...arr(s.rows).map((r) => formatRow(str(r.title) || str(r.header), str(r.description))),
        ),
      );
      return { text: lines(`[Lista: ${display || 'Ver opciones'}]`, ...sections), isList: true };
    }
    case 'quick_reply':
      return { text: `[Botón: ${display || '(sin texto)'}]`, isList: false };
    case 'cta_url':
      return { text: `[Enlace: ${display || 'abrir'} → ${str(params.url) || str(params.merchant_url) || '?'}]`, isList: false };
    case 'cta_call':
      return { text: `[Llamar: ${display || 'llamar'} → ${str(params.phone_number) || '?'}]`, isList: false };
    case 'cta_copy':
      return { text: `[Copiar: ${display || 'copiar'} → ${str(params.copy_code) || '?'}]`, isList: false };
    default:
      return { text: `[${name}${display ? `: ${display}` : ''}]`, isList: false };
  }
}

function formatInteractive(i: proto.Message.IInteractiveMessage, rawType = 'interactiveMessage'): Formatted {
  const header = i.header;
  const headerParts = header
    ? [headerMediaLabel(header), header.title ? `*${clean(header.title)}*` : null, header.subtitle]
    : [];
  const buttons = (i.nativeFlowMessage?.buttons ?? []).map(formatNativeFlowButton);
  const cards = (i.carouselMessage?.cards ?? []).map((card, idx) => {
    const f = formatInteractive(card, rawType);
    return lines(`(Tarjeta ${idx + 1})`, f.text);
  });

  const isList = buttons.some((b) => b.isList);
  const kind: IncomingMessageKind = isList ? 'list' : buttons.length > 0 || cards.length > 0 ? 'buttons' : 'text';
  return {
    kind,
    rawType,
    text: lines(
      ...headerParts,
      i.body?.text,
      ...cards,
      ...buttons.map((b) => b.text),
      i.footer?.text ? `_${clean(i.footer.text)}_` : null,
    ),
  };
}

function formatButtonsMessage(b: proto.Message.IButtonsMessage): Formatted {
  const header = lines(headerMediaLabel(b), b.text ? `*${clean(b.text)}*` : null);
  return {
    kind: 'buttons',
    rawType: 'buttonsMessage',
    text: lines(
      header,
      b.contentText,
      ...(b.buttons ?? []).map((btn) => `[Botón: ${clean(btn.buttonText?.displayText) || clean(btn.buttonId) || '(sin texto)'}]`),
      b.footerText ? `_${clean(b.footerText)}_` : null,
    ),
  };
}

function formatTemplate(t: proto.Message.ITemplateMessage): Formatted | null {
  const h = t.hydratedTemplate ?? t.hydratedFourRowTemplate;
  if (h) {
    const buttons = (h.hydratedButtons ?? []).map((btn) => {
      if (btn.quickReplyButton) return `[Botón: ${clean(btn.quickReplyButton.displayText)}]`;
      if (btn.urlButton) return `[Enlace: ${clean(btn.urlButton.displayText)} → ${clean(btn.urlButton.url)}]`;
      if (btn.callButton) return `[Llamar: ${clean(btn.callButton.displayText)} → ${clean(btn.callButton.phoneNumber)}]`;
      return null;
    });
    return {
      kind: 'buttons',
      rawType: 'templateMessage',
      text: lines(
        headerMediaLabel(h),
        h.hydratedTitleText ? `*${clean(h.hydratedTitleText)}*` : null,
        h.hydratedContentText,
        ...buttons,
        h.hydratedFooterText ? `_${clean(h.hydratedFooterText)}_` : null,
      ),
    };
  }
  if (t.interactiveMessageTemplate) {
    const f = formatInteractive(t.interactiveMessageTemplate, 'templateMessage');
    return { ...f, kind: f.kind === 'text' ? 'buttons' : f.kind };
  }
  return null;
}

// ---------------------------------------------------------------- entrada

/** Formatea el contenido (ya desenvuelto). null si no hay nada visible. */
export function formatMessageContent(m: Msg): Formatted | null {
  if (m.conversation != null) {
    const text = clean(m.conversation);
    return text ? { kind: 'text', rawType: 'conversation', text } : null;
  }
  if (m.extendedTextMessage) {
    const text = clean(m.extendedTextMessage.text);
    return text ? { kind: 'text', rawType: 'extendedTextMessage', text } : null;
  }
  if (m.listMessage) return formatListMessage(m.listMessage);
  if (m.interactiveMessage) return formatInteractive(m.interactiveMessage);
  if (m.buttonsMessage) return formatButtonsMessage(m.buttonsMessage);
  if (m.templateMessage) return formatTemplate(m.templateMessage);

  const media = formatMedia(m);
  if (media) return media;

  // Respuestas a botones/listas (raro que las envíe un bot, pero son texto visible).
  if (m.buttonsResponseMessage?.selectedDisplayText) {
    return { kind: 'text', rawType: 'buttonsResponseMessage', text: clean(m.buttonsResponseMessage.selectedDisplayText) };
  }
  if (m.listResponseMessage?.title) {
    return { kind: 'text', rawType: 'listResponseMessage', text: clean(m.listResponseMessage.title) };
  }

  const visible = Object.entries(m).filter(([k, v]) => v != null && !IGNORED.has(k));
  if (visible.length === 0) return null;
  const type = visible[0]![0];
  return { kind: 'unknown', rawType: type, text: `[Mensaje no soportado: ${type}]` };
}

/**
 * Convierte un mensaje de Baileys en `IncomingBotMessage`. Función pura (no conecta a nada).
 * Devuelve null para mensajes sin contenido visible: vacíos, `protocolMessage` (borrados, ajustes de mensajes
 * temporales…), reacciones, recibos/stubs de estado.
 */
export function parseBaileysMessage(msg: proto.IWebMessageInfo, receivedAt: number = Date.now()): IncomingBotMessage | null {
  if (!msg.message) return null;
  const content = unwrapMessage(msg.message);
  if (!content) return null;
  const formatted = formatMessageContent(content);
  if (!formatted || !formatted.text) return null;

  const ts = toNumber(msg.messageTimestamp as number | Long | null | undefined);
  return {
    id: clean(msg.key?.id) || `wa-${receivedAt}`,
    timestamp: ts ? ts * 1000 : receivedAt,
    text: formatted.text,
    kind: formatted.kind,
    rawType: formatted.rawType,
  };
}
