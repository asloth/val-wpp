import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

/**
 * Normaliza un número de teléfono: quita `+`, espacios, guiones, puntos y paréntesis.
 * El resultado debe ser solo dígitos (formato internacional sin `+`, ej. `51999999999`).
 */
export function normalizePhoneNumber(raw: string): string {
  return raw.trim().replace(/[\s+\-().]/g, '');
}

const nonEmpty = z.string().trim().min(1, 'no puede estar vacío');
const nonNegativeInt = z.number().int().nonnegative();
const positiveInt = z.number().int().positive();

export const DEFAULT_COLUMNS = {
  caseId: 'case_id',
  mode: 'mode',
  sessionId: 'session_id',
  turn: 'turn',
  prompt: 'prompt',
  botResponse: 'bot_response',
  status: 'status',
  latencyMs: 'latency_ms',
  messageCount: 'message_count',
  timestamp: 'timestamp',
  errorDetail: 'error_detail',
} as const;

export type ColumnKey = keyof typeof DEFAULT_COLUMNS;

/** Columnas que el usuario debe proveer en el Excel (sin ellas no se puede ejecutar nada). */
export const REQUIRED_INPUT_COLUMNS = ['caseId', 'mode', 'prompt'] as const satisfies readonly ColumnKey[];
/** Columnas de entrada opcionales (solo necesarias si hay filas `multi-turn`). */
export const OPTIONAL_INPUT_COLUMNS = ['sessionId', 'turn'] as const satisfies readonly ColumnKey[];
/** Columnas que escribe la herramienta. Si faltan en el Excel, se crean al final de los headers. */
export const OUTPUT_COLUMNS = [
  'botResponse',
  'status',
  'latencyMs',
  'messageCount',
  'timestamp',
  'errorDetail',
] as const satisfies readonly ColumnKey[];

export type OutputColumnKey = (typeof OUTPUT_COLUMNS)[number];

export const normalizeHeader = (value: string): string => value.trim().toLowerCase();

const columnsSchema = z
  .strictObject({
    caseId: nonEmpty.default(DEFAULT_COLUMNS.caseId),
    mode: nonEmpty.default(DEFAULT_COLUMNS.mode),
    sessionId: nonEmpty.default(DEFAULT_COLUMNS.sessionId),
    turn: nonEmpty.default(DEFAULT_COLUMNS.turn),
    prompt: nonEmpty.default(DEFAULT_COLUMNS.prompt),
    botResponse: nonEmpty.default(DEFAULT_COLUMNS.botResponse),
    status: nonEmpty.default(DEFAULT_COLUMNS.status),
    latencyMs: nonEmpty.default(DEFAULT_COLUMNS.latencyMs),
    messageCount: nonEmpty.default(DEFAULT_COLUMNS.messageCount),
    timestamp: nonEmpty.default(DEFAULT_COLUMNS.timestamp),
    errorDetail: nonEmpty.default(DEFAULT_COLUMNS.errorDetail),
  })
  .superRefine((cols, ctx) => {
    // Dos claves mapeadas al mismo header harían que una escritura pise a la otra.
    const seen = new Map<string, string>();
    for (const [key, header] of Object.entries(cols)) {
      const norm = normalizeHeader(header);
      const prev = seen.get(norm);
      if (prev) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `el header "${header}" ya está asignado a "${prev}"; cada columna debe tener un nombre único`,
        });
      } else {
        seen.set(norm, key);
      }
    }
  });

/** Compila el patrón de `ifPreviousMatches` (siempre case-insensitive). */
export function compileStepPattern(pattern: string): RegExp {
  return new RegExp(pattern, 'i');
}

/**
 * Paso de `sessionSetup.messages`: un string (siempre se envía) o `{ message, ifPreviousMatches }`
 * (solo se envía si la respuesta del bot al paso anterior ejecutado matchea el patrón, case-insensitive).
 * Ambas formas se normalizan a objeto.
 */
const setupStepSchema = z.union([
  nonEmpty.transform((message): { message: string; ifPreviousMatches?: string } => ({ message })),
  z.strictObject({
    message: nonEmpty,
    ifPreviousMatches: nonEmpty
      .superRefine((pattern, ctx) => {
        try {
          compileStepPattern(pattern);
        } catch (err) {
          ctx.addIssue({
            code: 'custom',
            message: `no es una expresión regular válida: ${(err as Error).message}`,
          });
        }
      })
      .optional(),
  }),
]);

export const SESSION_RESET_STRATEGIES = ['command', 'timeout', 'hybrid', 'none'] as const;
export type SessionResetStrategy = (typeof SESSION_RESET_STRATEGIES)[number];

export const configSchema = z.strictObject({
  botPhoneNumber: z
    .string()
    .transform(normalizePhoneNumber)
    .pipe(
      z
        .string()
        .regex(/^\d{8,15}$/, 'debe contener entre 8 y 15 dígitos (formato internacional, ej. "51999999999")'),
    ),
  excel: z.strictObject({
    filePath: nonEmpty,
    sheetName: nonEmpty.optional(),
    /** Modo por defecto si la hoja no tiene columna `mode` (o una fila la deja vacía). */
    defaultMode: z.enum(['one-turn', 'multi-turn']).optional(),
    // `prefault` (no `default`) para que el objeto vacío se parsee y aplique los defaults internos.
    columns: columnsSchema.prefault({}),
  }),
  rateLimit: z
    .strictObject({
      minDelayMs: nonNegativeInt.default(4000),
      jitterMs: nonNegativeInt.default(2000),
      batchSize: positiveInt.default(20),
      batchCooldownMs: nonNegativeInt.default(60000),
      maxMessagesPerHour: positiveInt.default(120),
    })
    .prefault({}),
  response: z
    .strictObject({
      firstResponseTimeoutMs: positiveInt.default(30000),
      settleWindowMs: positiveInt.default(4000),
    })
    .prefault({}),
  sessionReset: z
    .strictObject({
      strategy: z.enum(SESSION_RESET_STRATEGIES).default('timeout'),
      resetCommand: nonEmpty.optional(),
      sessionTimeoutMs: nonNegativeInt.default(180000),
      hybridCooldownMs: nonNegativeInt.default(5000),
    })
    .prefault({})
    .superRefine((reset, ctx) => {
      if ((reset.strategy === 'command' || reset.strategy === 'hybrid') && !reset.resetCommand) {
        ctx.addIssue({
          code: 'custom',
          path: ['resetCommand'],
          message: `es obligatorio cuando strategy es "${reset.strategy}" (ej. "reiniciar")`,
        });
      }
    }),
  /**
   * Mensajes que se envían al inicio de cada sesión, antes de los prompts del Excel (ej. navegar el menú del
   * bot hasta la sección a probar). No se escriben en el Excel.
   */
  sessionSetup: z
    .strictObject({
      messages: z.array(setupStepSchema).default([]),
      /** Si un paso falla (TIMEOUT/ERROR), marcar ERROR todos los turnos de la sesión sin enviarlos. */
      abortSessionOnFailure: z.boolean().default(true),
    })
    .prefault({}),
  authDir: nonEmpty.default('./auth_info'),
});

export type ConfigInput = z.input<typeof configSchema>;
export type AppConfig = z.output<typeof configSchema>;
export type ColumnsConfig = AppConfig['excel']['columns'];
export type SessionSetupConfig = AppConfig['sessionSetup'];
export type SessionSetupStep = SessionSetupConfig['messages'][number];

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** Valida un objeto de configuración ya parseado. Lanza `ConfigError` con todos los problemas encontrados. */
export function parseConfig(raw: unknown): AppConfig {
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(`Configuración inválida:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/**
 * Lee y valida un archivo de configuración JSON.
 * Las rutas relativas (`excel.filePath`, `authDir`) se resuelven respecto del directorio
 * del archivo de config, para que el resultado no dependa del cwd desde donde se ejecuta la CLI.
 */
export async function loadConfig(configPath: string): Promise<AppConfig> {
  const absPath = path.resolve(configPath);
  let text: string;
  try {
    text = await readFile(absPath, 'utf8');
  } catch (err) {
    throw new ConfigError(`No se pudo leer el archivo de configuración "${absPath}": ${(err as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`El archivo de configuración "${absPath}" no es JSON válido: ${(err as Error).message}`);
  }
  const config = parseConfig(json);
  const baseDir = path.dirname(absPath);
  return {
    ...config,
    excel: { ...config.excel, filePath: path.resolve(baseDir, config.excel.filePath) },
    authDir: path.resolve(baseDir, config.authDir),
  };
}
