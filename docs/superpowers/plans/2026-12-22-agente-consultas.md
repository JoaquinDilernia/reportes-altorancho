# Consultas (chat con los agentes) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Que el equipo pueda consultar a los agentes de Meta y Google desde una pestaña "Consultas" del panel.

**Architecture:** Se porta el chat de Uniformar al módulo `backend/ventas`: un `createChatReplier` común, una versión por plataforma y rutas montadas en los routers existentes. Reutiliza contexto, herramientas y dispatchers de cada agente. Se suma una herramienta de solo lectura para medir un rango de fechas.

**Tech Stack:** Node ESM, Express 4, Postgres (PGlite en tests), Anthropic SDK, Vitest, React 18.

**Spec:** `docs/superpowers/specs/2026-12-22-agente-consultas-design.md`

**Referencia para portar:** `DEV-PERSONAL/BOTS/uniformar`: `backend/src/{ads,gads}/chat.js`, `backend/src/routes/chats.js`, `backend/src/repo/ads.js:213-257`, `frontend/src/pages/ads/Chat.jsx`, `backend/test/{ads,gads}.chat.test.js`. Solo lectura: no se modifica.

## Global Constraints

- El chat nunca ejecuta nada: el dispatcher recibe `execute: null` y `settings: { autonomous: false }`.
- Fuera del chat: `ask_team` y `record_outcome`.
- Meta y Google separados por `platform` en cada consulta SQL.
- Migración solo aditiva. Nada local contra la base de producción: tests y demo con PGlite.
- Sin dependencias nuevas. Textos en español rioplatense.
- Sin push ni merge a `main` sin OK de Joaquín (el push despliega).
- Comandos desde `backend/`. Durante las tareas, solo los archivos de test tocados; suite completa al final con `--minWorkers=1 --maxWorkers=4`.

## Review Focus

1. Recargar mientras el agente contesta: se ve "contestando", no un error (Task 3 y 5).
2. Doble envío en la misma conversación: 409 y la segunda consulta no se guarda (Task 3).
3. Error de Claude con status propio (401, 429): llega como 502; un 401 deslogearía el panel (Task 2).
4. Rango inválido, futuro o de más de 366 días: error claro para el agente, sin llamar a la plataforma (Task 4).
5. Conversación de Google abierta por la ruta de Meta: 404 (Task 1 y 3).

---

### Task 1: Tablas y repo

**Files:** Create `ventas/src/db/migrations/011_ad_chats.sql`; Modify `ventas/src/repo/ads.js`; Test `ventas/test/adsRepo.test.js`

**Interfaces — Produces** (métodos de `createAdsRepo`):
- `createChat(title)`, `getChat(id)` (404 `No existe esa conversación.`), `listChats(limit = 30)` (con `message_count`, por `updated_at` desc), `deleteChat(id)`
- `addChatMessage({ chatId, role, content, actions = [] })` (actualiza `ad_chats.updated_at`), `listChatMessages(chatId)` (por `created_at, id`)
- `chatSinceLastRun()` → `[{ content, created_at, chat }]`, solo rol `user`, desde el `started_at` de la última corrida `done` de la plataforma, límite 40
- `addDecision` acepta `chatId`

Esquema: `ad_chats(id, platform, title, created_at, updated_at)`, `ad_chat_messages(id, chat_id → ON DELETE CASCADE, role user|assistant, content, actions jsonb '[]', created_at)`, `ad_decisions.chat_id → ad_chats ON DELETE SET NULL`. `platform` con el mismo CHECK que 007. Índices `(platform, updated_at DESC)` y `(chat_id, created_at)`. Sin columnas de usuario.

- [ ] **Step 1: Tests que fallan**
  - `las conversaciones van separadas por plataforma`: chat creado en google → `meta.getChat(id)` y `meta.deleteChat(id)` rechazan con `{ status: 404 }`; `meta.listChats()` es `[]`.
  - `guarda mensajes en orden con sus acciones`: user + assistant con `actions: [{ type: 'learning', title: 'x' }]` → roles `['user','assistant']`, acciones iguales, `message_count` 2.
  - `borrar la conversación no borra la recomendación`: tras `deleteChat`, `getDecision(d.id).chat_id` es `null`.
  - `chatSinceLastRun trae solo lo escrito después de la última corrida terminada`.
- [ ] **Step 2:** `npx vitest run --root ventas test/adsRepo.test.js` → FAIL
- [ ] **Step 3:** Escribir migración y métodos.
- [ ] **Step 4:** Mismo comando más `test/db.test.js` → PASS
- [ ] **Step 5:** Commit `feat(agente): tablas y repo de las consultas`

### Task 2: El chat de cada plataforma

**Files:** Create `ventas/src/ads/chat.js`, `ventas/src/gads/chat.js`; Modify `{ads,gads}/systemPrompt.js`, `{ads,gads}/agent.js`; Test `ventas/test/chat.test.js`

**Interfaces**
- Consumes: Task 1.
- Produces: `createChatReplier({ anthropic, repo, model, system, tools, loadContext, dispatch })` → `reply(chatId): Promise<message>` con `reply.isBusy(chatId): boolean`; `chatTools(tools)`; `createAdsChat({ anthropic, meta, reports, repo, identity, model })`; `createGoogleChat({ anthropic, gads, repo, model })`.
- `loadContext(): Promise<string>`; `dispatch(name, input, { chatId })`.
- `createDispatcher` y `createGoogleDispatcher` aceptan `chatId` en su tercer argumento y lo pasan a `addDecision`.
- `AGENT_KNOWLEDGE` y `GOOGLE_KNOWLEDGE`: las secciones `# El negocio` y `# Criterio` actuales, extraídas. `SYSTEM_PROMPT` y `GOOGLE_SYSTEM_PROMPT` quedan idénticos.

Decisiones: contexto cacheado 10 min por plataforma (no por conversación), `cache_control: ephemeral` en el bloque de datos, 20 mensajes de historial, 8 turnos, `max_tokens` 16000, `effort: 'medium'`, mismos `betas`/`fallbacks` que `runner.js`. Prompts de chat: los de Uniformar adaptados a Altorancho (compras y ROAS en lugar de conversaciones; marca nunca se pausa). Los chequeos previos tiran `httpError(409)`; todo fallo posterior sale como `httpError(502, 'El agente no pudo contestar: …')`. Los dos `buildContext` agregan la sección `teamChat` con `chatSinceLastRun()`.

- [ ] **Step 1: Tests que fallan** (con `fakeAnthropic`, `fakeMeta`, `gadsFakes`)
  - `contesta con los datos de la cuenta y guarda la respuesta`
  - `lo que propone queda pendiente aunque la pausa automática esté prendida`: `autonomous: true`, mínimo 1, tool `pause_ad` → decisión `pending` con `chat_id`, `meta.calls` sin `setStatus`; ídem Google con `set_status` PAUSED sin `mutate`
  - `anota aprendizajes y pide piezas`: `actions` con tipos `learning` y `request`
  - `no ofrece ask_team ni record_outcome`: ausentes de `fakeAnthropic.lastParams.tools`
  - `un error de Claude con status 401 sale como 502 y la consulta queda guardada`
  - `dos respuestas a la vez en la misma conversación: la segunda da 409`; `isBusy` vuelve a `false` al terminar y también si falla
  - `el análisis diario recibe lo que se habló en Consultas`: `firstMessage` contiene el texto
- [ ] **Step 2:** `npx vitest run --root ventas test/chat.test.js` → FAIL
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Comparar ambos prompts diarios contra la versión de `git show main:` → idénticos. Correr `test/chat.test.js test/ads.test.js test/gads.test.js` → PASS
- [ ] **Step 5:** Commit `feat(agente): chat de consultas para Meta y Google`

### Task 3: Rutas

**Files:** Create `ventas/src/routes/chats.js`; Modify `ventas/src/routes/{ads,gads}.js`, `ventas/module.mjs`, `ventas/src/index.js`, `ventas/test/helpers/{adsFakes,gadsFakes}.js`; Test `ventas/test/chatApi.test.js`

**Interfaces**
- Produces: `mountChatRoutes(router, { base, repo, chatReply, missing })`; los routers aceptan `chatReply`.
- `GET {base}/chats` → `{ chats }`; `GET {base}/chats/:id`, `POST {base}/chats` (201), `POST {base}/chats/:id/messages`, `POST {base}/chats/:id/reply` → `{ chat, messages, answering }`; `DELETE {base}/chats/:id` → `{ ok: true }`.
- `message`: 1 a 4000 caracteres, validado con `text()`. Título: primeros 80 caracteres. Sin `chatReply`, los POST dan 503.
- Se consulta `isBusy` antes de guardar el mensaje o borrar: ocupado → 409.
- `chatReply` se crea en `module.mjs` y en `src/index.js`; Google solo si hay `gads`. Se montan antes de `GET /ads/:id`.

- [ ] **Step 1: Tests que fallan:** crear y repreguntar; vacío y 4001 → 400; id de otra plataforma → 404; si Claude falla → 502, la consulta queda y `/reply` la contesta; envío mientras contesta → 409 y sigue habiendo un solo mensaje; `GET` mientras contesta → `answering: true`; sin agente → 503; sin contraseña → 401.
- [ ] **Step 2:** `npx vitest run --root ventas test/chatApi.test.js` → FAIL
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** `test/chatApi.test.js test/ads.test.js test/gadsApi.test.js` → PASS; `node --test test/ventasMount.test.mjs` → PASS
- [ ] **Step 5:** Commit `feat(agente): API de consultas`

### Task 4: Consulta por fechas

**Files:** Create `ventas/src/ads/period.js`, `ventas/src/gads/period.js`; Modify `{ads,gads}/chat.js`; Test `ventas/test/period.test.js`

**Interfaces**
- Produces: herramienta `get_period_metrics`, solo en el chat. Meta: `{ since, until, level: 'campaign' | 'adset' | 'ad' }`. Google: `{ since, until }`, por campaña.
- `checkRange({ since, until }, today)` → `null` o mensaje de error; `metaPeriod({ meta }, input, today)`; `googlePeriod({ gads, repo }, input, today)`.
- Resultado: `{ since, until, totalSpend, rows: [{ id, name, family, metrics }], omitted }`, las 50 filas de mayor gasto; `metrics` sale de `familyMetrics`.

Meta: una llamada a `getInsights(level, …)` y nombres con `getByIds`; la familia sale del objetivo de la campaña. Objeto borrado: `name: null`, `family: 'engagement'`. Google: gasto por campaña y compras solo con `resolvePurchaseAction`, reutilizando `lit`, `between` y `toFamilyMetrics`; incluye campañas eliminadas. El prompt indica usarla para períodos fuera de los datos y comparar períodos de igual duración.

- [ ] **Step 1: Tests que fallan:** `checkRange` rechaza fecha inexistente, `since > until`, `until` futuro y más de 366 días, y acepta 366; con rango inválido no hay llamadas; Meta devuelve compras y ROAS de la familia ventas; 60 filas → 50 y `omitted: 10`, con `totalSpend` de las 60; Google sin acción de compra devuelve gasto y avisa; el chat usa la herramienta sin crear una decisión.
- [ ] **Step 2:** `npx vitest run --root ventas test/period.test.js` → FAIL
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** `test/period.test.js test/chat.test.js` → PASS
- [ ] **Step 5:** Commit `feat(agente): las consultas pueden medir un rango de fechas`

### Task 5: Pestaña Consultas

**Files:** Create `../frontend/src/agente/pages/agente/Consultas.jsx`, `../frontend/src/agente/lib/consultas.js`, `../frontend/src/agente/lib/consultas.test.js`; Modify `Agente.jsx`, `Recomendaciones.jsx`, `agente.css`

**Interfaces**
- Consumes: rutas de Task 3, `usePolling`, `useAction`, `Report`, `ConfirmButton`, `fmtRelative`.
- Produces: `<Consultas api base platform canAsk onGoToRecommendations onChange />`; `threadState({ messages, answering, sending })` → `'idle' | 'answering' | 'failed'`.

Pestaña entre Recomendaciones y Piezas. Lista con ejemplos y conversaciones; hilo con burbujas, acciones del agente y "Ver en Recomendaciones". Enter envía, Shift+Enter baja de línea. Mientras `answering`, el hilo se vuelve a pedir cada 3 s. Si el envío falla, el texto no se pierde. Borrar pide doble toque. Conversación abierta guardada en `localStorage` por plataforma; con 404 vuelve a la lista. `Recomendaciones` muestra "Desde Consultas · " si hay `chat_id`. Ejemplos: "¿Qué campaña rindió mejor esta semana?", "¿Cómo nos fue en Black?", "¿En qué anuncios / búsquedas estamos gastando de más?".

- [ ] **Step 1: Test que falla:** `threadState`: `sending` o `answering` → `answering`; último mensaje `user` → `failed`; último `assistant` o vacío → `idle`.
- [ ] **Step 2:** en `frontend/`, `npx vitest run src/agente/lib/consultas.test.js` → FAIL
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Test → PASS; `npx vite build --outDir` a una carpeta temporal → sin errores (no pisa `dist/`)
- [ ] **Step 5:** Commit `feat(agente): pestaña Consultas en Meta y Google`

### Task 6: Verificación completa

- [ ] **Step 1:** `npx vitest run --root ventas --minWorkers=1 --maxWorkers=4`. Antes del cambio: 267 de 271, con 4 timeouts de 30 s. Un test que falle se corre solo y se informa.
- [ ] **Step 2:** `npm test` en `backend/` y en `frontend/` → PASS
- [ ] **Step 3:** Demo local con PGlite y plataformas falsas (script en el scratchpad): preguntar, repreguntar, recargar durante la respuesta, reintentar, borrar y ver la recomendación, en escritorio y celular. Avisar a Joaquín antes de usar su Chrome.
- [ ] **Step 4:** Revisión final de la rama. Pedir OK para merge y push; después, build del frontend apuntando a Railway para que Joaquín lo suba.
