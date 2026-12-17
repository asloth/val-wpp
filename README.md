# val-wpp

CLI para ejecutar baterías de pruebas automatizadas contra un **bot de WhatsApp**. Lee los mensajes a enviar desde un Excel, los manda al bot (WhatsApp real vía [Baileys](https://github.com/WhiskeySockets/Baileys) o un bot simulado), junta todas las respuestas y las guarda en el mismo Excel, fila por fila.

- Casos **one-turn** (una pregunta aislada) y **multi-turn** (conversaciones de varios turnos que comparten contexto).
- Respuestas de varios mensajes, listas interactivas, botones y media, guardadas como texto legible.
- Rate limit con jitter, pausas por lote y cuota por hora para no parecer spam.
- Reinicio de contexto entre sesiones (`command`, `timeout`, `hybrid` o `none`).
- Guarda cada resultado apenas llega (escritura atómica). Si se corta, `--resume` continúa donde quedó.

## Requisitos e instalación

- Node.js **20 o superior**.
- Un número de WhatsApp para enviar las pruebas (ver [Buenas prácticas](#buenas-prácticas)).

```bash
npm install
cp config.example.json config.json   # crea tu configuración local (ignorada por git)
npm run typecheck && npm test        # opcional: verificar la instalación
```

Todos los comandos se ejecutan con `npm run cli -- <comando>` (o `npx tsx src/cli.ts <comando>`). Para ver la ayuda:

```bash
npm run cli -- --help
npm run cli -- run --help
```

## Demo rápido (sin WhatsApp)

```bash
# 1. Genera un Excel de ejemplo: 3 casos one-turn y 2 conversaciones multi-turn (3 y 2 turnos)
npm run cli -- init-mock                # usa --force para sobrescribir

# 2. Ve el plan sin enviar nada: sesiones, turnos, estrategia de reset y tiempo mínimo estimado
npm run cli -- run --config config.json --dry-run

# 3. Ejecuta todo contra un bot simulado, sin esperas, y escribe las respuestas en el Excel
npm run cli -- run --config config.json --mock --fast-mock
```

Abre `examples/mock-prompts.xlsx`: las columnas `bot_response`, `status`, `latency_ms`, `message_count`, `timestamp` y `error_detail` estarán completas. El bot simulado responde con listas, botones, ubicación y respuestas de varios mensajes, y recuerda el contexto dentro de cada conversación multi-turn.

Variantes:

- `--mock` sin `--fast-mock` respeta los tiempos de `config.json`, pero 10 veces más rápido (`--mock-speed 1` para tiempo real).
- `--resume` omite las filas que ya están en `DONE`.
- `npm run cli -- probe --config config.json --mock -m "menú"` prueba `probe` contra el bot simulado.

## Usar el bot real

### 1. Configurar el número

En `config.json` pon el número del bot en formato internacional, sin `+` (los espacios y guiones se ignoran):

```json
{ "botPhoneNumber": "51999999999" }
```

### 2. Vincular WhatsApp (solo la primera vez)

La primera ejecución contra WhatsApp real muestra un **QR en la terminal**. Escanéalo desde el teléfono que va a enviar las pruebas: *Ajustes → Dispositivos vinculados → Vincular un dispositivo*.

Las credenciales se guardan en `authDir` (por defecto `./auth_info`, ya incluido en `.gitignore`). Las ejecuciones siguientes no piden QR.

- Si WhatsApp cierra la sesión (la desvinculaste desde el teléfono, por ejemplo), el CLI lo avisa: **borra la carpeta `authDir`** y vuelve a ejecutar para escanear un QR nuevo.
- Ante cortes de red el CLI **reconecta solo** y los envíos esperan a que vuelva la conexión.
- No uses la misma carpeta `authDir` en dos ejecuciones a la vez: WhatsApp cierra una de las dos (`connectionReplaced`).

### 3. Calibrar el bot con `probe`

Antes de lanzar una batería, usa `probe` para ver **exactamente** qué responde el bot a un mensaje:

```bash
npm run cli -- probe --config config.json --message "Hola"
npm run cli -- probe --config config.json --message "Quiero ver el menú"
npm run cli -- probe --config config.json --message "Hola" --reset
npm run cli -- probe --config config.json --message "¿Qué tarjetas tienen?" --setup
```

Con `--setup` envía antes los pasos de `sessionSetup` (ver [Pasos previos por sesión](#pasos-previos-por-sesión-sessionsetup)) y muestra la respuesta a cada uno. Si un paso falla, el mensaje no se envía.

Para cada respuesta muestra la cantidad de mensajes, la latencia al primero y, por cada mensaje, su `kind` (`text`, `list`, `buttons`, `media`, `unknown`), su `rawType` de WhatsApp y el texto formateado tal como quedará en el Excel. Con `--reset` ejecuta además la estrategia de reset configurada y muestra qué respondió el bot.

Qué mirar:

| Observación en `probe` | Ajuste en `config.json` |
|---|---|
| El bot tarda en contestar o da `TIMEOUT` | Sube `response.firstResponseTimeoutMs` |
| Responde en varios mensajes con pausas entre ellos | `response.settleWindowMs` debe ser **mayor** que la pausa más larga entre mensajes. Si es corto, la respuesta queda partida |
| Envía listas o botones (`kind=list` / `buttons`) | Nada: se guardan formateados (`[Lista: …]`, `• fila — descripción`, `[Botón: …]`) |
| Tiene un comando para reiniciar (ej. "menu", "reiniciar") | `sessionReset.strategy: "command"` (o `"hybrid"`) y `resetCommand` |
| No tiene comando, pero olvida la conversación tras X minutos sin mensajes | `sessionReset.strategy: "timeout"` y `sessionTimeoutMs` un poco mayor que X |
| Antes de poder preguntar hay que navegar un menú (ej. "Hola" → elegir una opción) | `sessionSetup.messages` con esos pasos |

### 4. Ejecutar

```bash
npm run cli -- run --config config.json --dry-run            # revisar el plan y el tiempo estimado
npm run cli -- run --config config.json --limit 5            # ejecutar solo las primeras 5 sesiones
npm run cli -- run --config config.json                      # ejecutar contra WhatsApp real
npm run cli -- run --config config.json --resume             # continuar tras un corte
npm run cli -- run --config config.json --resume --limit 10  # avanzar en bloques de 10
```

- **Ctrl+C** detiene la ejecución sin corromper el Excel: lo ya ejecutado queda guardado y el turno en curso queda pendiente. Un segundo Ctrl+C sale de inmediato.
- Con `--resume`, una conversación multi-turn que quedó a medias **se repite completa** desde el turno 1, porque sin el contexto previo las respuestas no serían válidas.
- Si un turno multi-turn falla (`TIMEOUT` o `ERROR`), los turnos siguientes de esa conversación no se envían y quedan en `ERROR` con el detalle `Aborted: previous turn in multi-turn session failed`.

## Adaptar `config.json` al Excel real

`config.example.json` tiene todas las opciones con sus valores por defecto. Solo son obligatorios `botPhoneNumber` y `excel.filePath`. Las rutas relativas se resuelven desde la carpeta del archivo de config.

### Formato del Excel

Una fila por mensaje. Los encabezados se buscan sin distinguir mayúsculas y sin espacios sobrantes.

| Columna (default) | Uso |
|---|---|
| `case_id` | **Obligatoria.** Identificador del caso |
| `mode` | Obligatoria salvo que definas `excel.defaultMode` (`"one-turn"` o `"multi-turn"`). `one-turn` o `multi-turn` |
| `session_id` | Obligatoria en `multi-turn`: las filas con el mismo valor forman una conversación |
| `turn` | Obligatoria en `multi-turn`: orden dentro de la conversación (1, 2, 3…, sin repetir) |
| `prompt` | **Obligatoria.** Mensaje que se envía |
| `bot_response`, `status`, `latency_ms`, `message_count`, `timestamp`, `error_detail` | Salida. Si no existen, se crean al final de los encabezados |

Las demás columnas y hojas del archivo no se tocan. Las respuestas de varios mensajes se guardan unidas por `---`. `status` puede ser `DONE`, `TIMEOUT` (el bot no contestó a tiempo) o `ERROR`.

Si el Excel real usa otros nombres de columna, mapéalos en `excel.columns` (solo las que cambian):

```json
{
  "botPhoneNumber": "51999999999",
  "excel": {
    "filePath": "pruebas/bateria-octubre.xlsx",
    "sheetName": "Casos",
    "columns": { "caseId": "ID", "prompt": "Pregunta", "botResponse": "Respuesta del bot" }
  }
}
```

Si se omite `sheetName`, se usa la primera hoja.

### Estrategias de reset entre sesiones

El reset se hace **entre** sesiones (nunca antes de la primera ni después de la última) para que cada caso empiece sin el contexto del anterior. Dentro de una conversación multi-turn no hay reset.

| `sessionReset.strategy` | Qué hace | Cuándo usarla |
|---|---|---|
| `command` | Envía `resetCommand` y espera la respuesta del bot | El bot tiene un comando confiable para reiniciar |
| `timeout` *(default)* | Espera `sessionTimeoutMs` sin enviar nada | El bot olvida la conversación por inactividad. Es lo más seguro, pero lo más lento |
| `hybrid` | `command` y luego espera `hybridCooldownMs` | El comando funciona pero el bot tarda en asentarse |
| `none` | Nada | El bot no guarda contexto, o se quiere probar con el contexto encadenado |

```json
"sessionReset": { "strategy": "hybrid", "resetCommand": "reiniciar", "hybridCooldownMs": 5000 }
```

`command` y `hybrid` exigen `resetCommand`. El comando de reset cuenta como mensaje para el rate limit.

### Pasos previos por sesión (`sessionSetup`)

Algunos bots no responden preguntas libres hasta que se navega su menú. Por ejemplo, en un bot bancario, para preguntar sobre **Guía de productos** cada conversación nueva puede necesitar:

1. `Hola` → muestra el menú inicial.
2. `Guía de productos` → pide el tipo de documento o `No identificarme`.
3. `No identificarme` → entra como visitante y responde "De acuerdo, ¿cómo te puedo ayudar?".

En lugar de repetir esas filas en el Excel, se configuran una sola vez:

```json
"sessionSetup": {
  "messages": ["Hola", "Guía de productos", "No identificarme"],
  "abortSessionOnFailure": true
}
```

- Se envían **al inicio de cada sesión** (one-turn y multi-turn), después del reset y antes del primer prompt. En una conversación multi-turn van una sola vez, antes del turno 1.
- Cada paso respeta el rate limit y espera la respuesta completa del bot antes del siguiente, para que el bot haya cambiado de estado.
- **No se escriben en el Excel.** Se ven en la consola como `setup [1/3] → "Hola"` con su resultado (`DONE`, `TIMEOUT` o `ERROR`), y el resumen final indica cuántos se enviaron.
- Si un paso falla (`TIMEOUT` o `ERROR`):
  - Con `abortSessionOnFailure: true` *(default)* los turnos de esa sesión no se envían y quedan en `ERROR` con un detalle como `Aborted: session setup step 2/3 ("Guía de productos") failed: sin respuesta del bot en 30000 ms`. Luego se hace el reset y se sigue con la siguiente sesión. Con `--resume` se vuelven a ejecutar.
  - Con `false` se registra el aviso y se continúa con los pasos y turnos restantes. Úsalo solo si el bot a veces no contesta un paso pero igual avanza.
- `--dry-run` lista los pasos (con su condición, si la tienen) y los incluye en la cantidad de mensajes y el tiempo estimado: 3 pasos por sesión multiplican bastante los mensajes de una batería con muchos casos one-turn.

#### Pasos condicionales (`ifPreviousMatches`)

Un paso puede ser un texto (se envía siempre) o un objeto `{ "message": …, "ifPreviousMatches": … }`, que solo se envía si la respuesta del bot al paso anterior **ejecutado** coincide con la expresión regular `ifPreviousMatches` (sin distinguir mayúsculas y minúsculas).

Esto resuelve otro caso habitual: cuando el número ya entró antes como visitante, `Guía de productos` responde directo "De acuerdo, ¿cómo te puedo ayudar?" sin pedir el documento. Si igual se envía `No identificarme`, el bot responde "No encontré respuesta" y saca la conversación de Guía de productos. Con un paso condicional solo se envía cuando hace falta:

```json
"sessionSetup": {
  "messages": [
    "Hola",
    "Guía de productos",
    { "message": "No identificarme", "ifPreviousMatches": "no identificarme|tipo de documento" }
  ],
  "abortSessionOnFailure": true
}
```

- Si la respuesta anterior **no** coincide, el paso se omite: no se envía nada ni cuenta para el rate limit. En la consola se ve `setup [3/3] ↷ omitido ("No identificarme" — respuesta previa no matchea /no identificarme|tipo de documento/i)` y el resumen final indica cuántos pasos se omitieron. Un paso omitido no es un fallo.
- También se omite si no hay respuesta previa: es el primer paso, o el anterior terminó en `TIMEOUT`/`ERROR` (posible con `abortSessionOnFailure: false`).
- Un paso omitido no cambia la "respuesta anterior": si el siguiente también es condicional, se evalúa contra el último paso que sí se envió.
- `ifPreviousMatches` es una expresión regular de JavaScript: `|` separa alternativas y caracteres como `(`, `?` o `.` tienen significado especial. Si no es válida, la configuración se rechaza al arrancar.
- `--dry-run` muestra la condición y estima el **peor caso**, contando todos los pasos condicionales como enviados.
- `probe --setup` marca cada paso como `DONE`, `TIMEOUT`, `ERROR` u `OMITIDO`, así se puede verificar el patrón contra el bot real antes de lanzar la batería.

**Identificarse con DNI en lugar de "No identificarme".** Si un lote necesita respuestas para un cliente identificado, reemplaza el último paso por los que pida el bot (ej. `"DNI"` y luego el número de documento). Los pasos son los mismos para todas las sesiones de la ejecución, así que si distintos lotes necesitan datos distintos, usa un `config.json` (y un Excel) por lote. Usa solo documentos de prueba o con autorización, y recuerda que quedan en texto plano en el archivo de configuración.

### Ritmo de envío y ventanas de respuesta

| Opción | Default | Significado |
|---|---|---|
| `rateLimit.minDelayMs` | 4000 | Pausa mínima entre mensajes (contada desde que el bot terminó de responder) |
| `rateLimit.jitterMs` | 2000 | Pausa extra aleatoria (0 a jitterMs) para que el ritmo no sea mecánico |
| `rateLimit.batchSize` / `batchCooldownMs` | 20 / 60000 | Cada 20 mensajes, pausa de al menos 60 s |
| `rateLimit.maxMessagesPerHour` | 120 | Nunca más de 120 mensajes en cualquier ventana de una hora |
| `response.firstResponseTimeoutMs` | 30000 | Espera máxima hasta el primer mensaje del bot; si se vence, la fila queda en `TIMEOUT` |
| `response.settleWindowMs` | 4000 | Silencio necesario tras el último mensaje para dar la respuesta por terminada |
| `authDir` | `./auth_info` | Carpeta de la sesión de WhatsApp |

`--dry-run` muestra el tiempo mínimo estimado con estos valores antes de enviar nada.

Para ver los logs internos de Baileys al diagnosticar problemas de conexión: `BAILEYS_LOG_LEVEL=debug npm run cli -- probe ...`.

## Buenas prácticas

- **Usa un número de prueba**, nunca tu WhatsApp personal ni el de la empresa. WhatsApp puede restringir o bloquear números que envían muchos mensajes automatizados. Baileys es una librería no oficial.
- **Respeta los rate limits.** No bajes `minDelayMs` ni subas `maxMessagesPerHour` sin necesidad. Para baterías largas, sube `batchCooldownMs` y prefiere varias ejecuciones con `--resume`.
- Prueba siempre primero con `--dry-run` y con un par de `probe`.
- Envía mensajes solo a bots que te pertenezcan o que tengas permiso de probar.
- No subas la carpeta `authDir` a ningún repositorio: da acceso a la cuenta de WhatsApp vinculada.

## Desarrollo

```bash
npm run typecheck   # TypeScript estricto
npm test            # Vitest (deterministas: reloj virtual, sin esperas reales largas)
```

Estructura:

- `src/config`: esquema de configuración.
- `src/excel`: lectura y escritura atómica del Excel, y generador del mock.
- `src/runner`:
  - Planificación de sesiones.
  - Rate limiter.
  - Colector de respuestas.
  - Reset entre sesiones.
  - Pasos previos por sesión (`sessionSetup`).
  - Motor de ejecución.
  - Estimación de tiempo, dry-run y `probe`.
- `src/transport`:
  - Interfaz `WhatsAppTransport`.
  - Transporte Baileys y su parser de mensajes.
  - Bot simulado.
