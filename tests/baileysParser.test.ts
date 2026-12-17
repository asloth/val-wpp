import type { proto } from '@whiskeysockets/baileys';
import { describe, expect, it } from 'vitest';
import { parseBaileysMessage, unwrapMessage } from '../src/transport/baileysParser.js';

const BOT = '51999999999@s.whatsapp.net';
const NOW = 1_750_000_000_000;

const wa = (message: proto.IMessage | null, extra: Partial<proto.IWebMessageInfo> = {}): proto.IWebMessageInfo => ({
  key: { remoteJid: BOT, fromMe: false, id: 'MSG1' },
  messageTimestamp: 1_750_000_000,
  message,
  ...extra,
});

const parse = (message: proto.IMessage | null, extra?: Partial<proto.IWebMessageInfo>) =>
  parseBaileysMessage(wa(message, extra), NOW);

describe('parseBaileysMessage — texto', () => {
  it('conversation simple', () => {
    expect(parse({ conversation: '  Hola, ¿en qué te ayudo?  ' })).toEqual({
      id: 'MSG1',
      timestamp: 1_750_000_000_000,
      text: 'Hola, ¿en qué te ayudo?',
      kind: 'text',
      rawType: 'conversation',
    });
  });

  it('extendedTextMessage', () => {
    expect(parse({ extendedTextMessage: { text: 'Mira https://ejemplo.com', matchedText: 'https://ejemplo.com' } }))
      .toMatchObject({ text: 'Mira https://ejemplo.com', kind: 'text', rawType: 'extendedTextMessage' });
  });

  it('timestamp Long y fallback a receivedAt', () => {
    const long = { toNumber: () => 1_700_000_000 } as unknown as number;
    expect(parse({ conversation: 'x' }, { messageTimestamp: long })?.timestamp).toBe(1_700_000_000_000);
    expect(parse({ conversation: 'x' }, { messageTimestamp: null })?.timestamp).toBe(NOW);
  });
});

describe('parseBaileysMessage — wrappers', () => {
  it('ephemeralMessage', () => {
    expect(parse({ ephemeralMessage: { message: { conversation: 'Temporal' } } })).toMatchObject({
      text: 'Temporal',
      kind: 'text',
    });
  });

  it('wrappers anidados: ephemeral → viewOnceV2 → imagen', () => {
    const r = parse({
      ephemeralMessage: { message: { viewOnceMessageV2: { message: { imageMessage: { caption: 'una vez' } } } } },
    });
    expect(r).toMatchObject({ kind: 'media', rawType: 'imageMessage', text: '[Imagen]\nuna vez' });
  });

  it('viewOnceMessage y documentWithCaptionMessage', () => {
    expect(parse({ viewOnceMessage: { message: { conversation: 'ver una vez' } } })?.text).toBe('ver una vez');
    const doc = parse({
      documentWithCaptionMessage: {
        message: { documentMessage: { fileName: 'carta.pdf', caption: 'Nuestra carta' } },
      },
    });
    expect(doc).toMatchObject({ kind: 'media', text: '[Documento: carta.pdf]\nNuestra carta' });
  });

  it('unwrapMessage devuelve el contenido interno', () => {
    expect(unwrapMessage({ ephemeralMessage: { message: { conversation: 'a' } } })).toEqual({ conversation: 'a' });
    expect(unwrapMessage(null)).toBeNull();
  });
});

describe('parseBaileysMessage — listas', () => {
  it('listMessage con título, descripción, botón, secciones, filas y footer', () => {
    const r = parse({
      listMessage: {
        title: 'Menú',
        description: 'Elige una categoría',
        buttonText: 'Ver opciones',
        footerText: 'Pizzería Demo',
        sections: [
          {
            title: 'Comidas',
            rows: [
              { title: 'Pizzas', description: 'Medianas y familiares', rowId: 'p' },
              { title: 'Pastas', rowId: 'pa' },
            ],
          },
          { title: 'Bebidas', rows: [{ title: 'Gaseosas', description: '500 ml' }] },
        ],
      },
    });
    expect(r?.kind).toBe('list');
    expect(r?.rawType).toBe('listMessage');
    expect(r?.text).toBe(
      [
        '*Menú*',
        'Elige una categoría',
        '[Lista: Ver opciones]',
        '— Comidas —',
        '• Pizzas — Medianas y familiares',
        '• Pastas',
        '— Bebidas —',
        '• Gaseosas — 500 ml',
        '_Pizzería Demo_',
      ].join('\n'),
    );
  });
});

describe('parseBaileysMessage — interactiveMessage / nativeFlowMessage', () => {
  it('single_select → kind list con secciones y filas', () => {
    const r = parse({
      interactiveMessage: {
        header: { title: 'Bienvenido' },
        body: { text: '¿Qué necesitas?' },
        footer: { text: 'Bot Demo' },
        nativeFlowMessage: {
          buttons: [
            {
              name: 'single_select',
              buttonParamsJson: JSON.stringify({
                title: 'Ver menú',
                sections: [
                  {
                    title: 'Atención',
                    rows: [
                      { id: '1', title: 'Horarios', description: 'Lunes a sábado' },
                      { id: '2', header: 'Asesor' },
                    ],
                  },
                ],
              }),
            },
          ],
        },
      },
    });
    expect(r?.kind).toBe('list');
    expect(r?.rawType).toBe('interactiveMessage');
    expect(r?.text).toBe(
      [
        '*Bienvenido*',
        '¿Qué necesitas?',
        '[Lista: Ver menú]',
        '— Atención —',
        '• Horarios — Lunes a sábado',
        '• Asesor',
        '_Bot Demo_',
      ].join('\n'),
    );
  });

  it('quick_reply, cta_url, cta_call y cta_copy → kind buttons', () => {
    const r = parse({
      interactiveMessage: {
        body: { text: 'Elige' },
        nativeFlowMessage: {
          buttons: [
            { name: 'quick_reply', buttonParamsJson: '{"display_text":"Sí","id":"y"}' },
            { name: 'cta_url', buttonParamsJson: '{"display_text":"Web","url":"https://ejemplo.com"}' },
            { name: 'cta_call', buttonParamsJson: '{"display_text":"Llamar","phone_number":"+51 1 234"}' },
            { name: 'cta_copy', buttonParamsJson: '{"display_text":"Copiar código","copy_code":"PROMO10"}' },
          ],
        },
      },
    });
    expect(r?.kind).toBe('buttons');
    expect(r?.text).toBe(
      [
        'Elige',
        '[Botón: Sí]',
        '[Enlace: Web → https://ejemplo.com]',
        '[Llamar: Llamar → +51 1 234]',
        '[Copiar: Copiar código → PROMO10]',
      ].join('\n'),
    );
  });

  it('JSON inválido en buttonParamsJson no rompe el parser', () => {
    const r = parse({
      interactiveMessage: {
        body: { text: 'Opciones' },
        nativeFlowMessage: {
          buttons: [
            { name: 'single_select', buttonParamsJson: '{"title": "Ver", sections: [' },
            { name: 'quick_reply', buttonParamsJson: 'null' },
            { name: 'quick_reply' },
          ],
        },
      },
    });
    expect(r?.kind).toBe('list');
    expect(r?.text).toBe(
      [
        'Opciones',
        '[Botón: single_select (parámetros ilegibles)]',
        '[Botón: quick_reply (parámetros ilegibles)]',
        '[Botón: quick_reply (parámetros ilegibles)]',
      ].join('\n'),
    );
  });

  it('header con imagen y sin botones → kind text', () => {
    const r = parse({ interactiveMessage: { header: { imageMessage: {} }, body: { text: 'Promo del día' } } });
    expect(r).toMatchObject({ kind: 'text', text: '[Imagen]\nPromo del día' });
  });
});

describe('parseBaileysMessage — botones y plantillas', () => {
  it('buttonsMessage con cuerpo, botones y footer', () => {
    const r = parse({
      buttonsMessage: {
        contentText: '¿Confirmas tu pedido?',
        footerText: 'Responde con un botón',
        buttons: [
          { buttonId: 'si', buttonText: { displayText: 'Confirmar' } },
          { buttonId: 'no', buttonText: { displayText: 'Cancelar' } },
        ],
      },
    });
    expect(r).toMatchObject({ kind: 'buttons', rawType: 'buttonsMessage' });
    expect(r?.text).toBe('¿Confirmas tu pedido?\n[Botón: Confirmar]\n[Botón: Cancelar]\n_Responde con un botón_');
  });

  it('templateMessage hidratado con quick reply, URL y llamada', () => {
    const r = parse({
      templateMessage: {
        hydratedTemplate: {
          hydratedTitleText: 'Oferta',
          hydratedContentText: '2x1 hoy',
          hydratedFooterText: 'Válido hasta las 22:00',
          hydratedButtons: [
            { index: 0, quickReplyButton: { displayText: 'Quiero', id: 'q' } },
            { index: 1, urlButton: { displayText: 'Ver', url: 'https://ejemplo.com/2x1' } },
            { index: 2, callButton: { displayText: 'Llamar', phoneNumber: '+51 1 111' } },
          ],
        },
      },
    });
    expect(r).toMatchObject({ kind: 'buttons', rawType: 'templateMessage' });
    expect(r?.text).toBe(
      [
        '*Oferta*',
        '2x1 hoy',
        '[Botón: Quiero]',
        '[Enlace: Ver → https://ejemplo.com/2x1]',
        '[Llamar: Llamar → +51 1 111]',
        '_Válido hasta las 22:00_',
      ].join('\n'),
    );
  });
});

describe('parseBaileysMessage — media', () => {
  it('imageMessage con y sin caption', () => {
    expect(parse({ imageMessage: { caption: 'Nuestro local' } })).toMatchObject({
      kind: 'media',
      rawType: 'imageMessage',
      text: '[Imagen]\nNuestro local',
    });
    expect(parse({ imageMessage: {} })?.text).toBe('[Imagen]');
  });

  it('documentMessage con fileName y caption', () => {
    expect(parse({ documentMessage: { fileName: 'menu.pdf', caption: 'Te paso la carta' } })).toMatchObject({
      kind: 'media',
      rawType: 'documentMessage',
      text: '[Documento: menu.pdf]\nTe paso la carta',
    });
  });

  it('video, audio, nota de voz, sticker, ubicación y contacto', () => {
    expect(parse({ videoMessage: { seconds: 12, caption: 'Tour' } })?.text).toBe('[Video 12s]\nTour');
    expect(parse({ audioMessage: { seconds: 5 } })?.text).toBe('[Audio 5s]');
    expect(parse({ audioMessage: { seconds: 7, ptt: true } })).toMatchObject({ kind: 'media', text: '[Nota de voz 7s]' });
    expect(parse({ stickerMessage: {} })?.text).toBe('[Sticker]');
    expect(
      parse({ locationMessage: { degreesLatitude: -12.1, degreesLongitude: -77.03, name: 'Local', address: 'Av. 1' } })
        ?.text,
    ).toBe('[Ubicación] Local, Av. 1 (-12.1, -77.03)');
    expect(parse({ contactMessage: { displayName: 'Soporte' } })?.text).toBe('[Contacto: Soporte]');
  });
});

describe('parseBaileysMessage — ignorados', () => {
  it.each<[string, proto.IMessage | null]>([
    ['sin message', null],
    ['conversation vacío', { conversation: '   ' }],
    ['extendedText vacío', { extendedTextMessage: { text: '' } }],
    ['protocolMessage (borrado / ajuste temporal)', { protocolMessage: { type: 0 } }],
    ['reacción', { reactionMessage: { text: '👍' } }],
    ['solo messageContextInfo', { messageContextInfo: {} }],
    ['ephemeral con protocolMessage', { ephemeralMessage: { message: { protocolMessage: { type: 3 } } } }],
    ['objeto vacío', {}],
  ])('%s → null', (_label, message) => {
    expect(parse(message)).toBeNull();
  });

  it('stub de estado sin contenido (ej. recibo/aviso del sistema) → null', () => {
    expect(parseBaileysMessage({ key: { remoteJid: BOT, id: 'S' }, messageStubType: 2 }, NOW)).toBeNull();
  });

  it('tipos desconocidos con contenido → kind unknown (no se pierden)', () => {
    expect(parse({ pollCreationMessage: { name: '¿Te gustó?' } })).toMatchObject({
      kind: 'unknown',
      rawType: 'pollCreationMessage',
      text: '[Mensaje no soportado: pollCreationMessage]',
    });
  });
});
