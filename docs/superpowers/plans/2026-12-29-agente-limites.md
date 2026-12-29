# Límite de Meta y de Analizar: plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans. Los pasos usan casillas.

**Goal:** que el análisis de Meta no falle por límite de llamadas y que Analizar no se pueda abusar.
**Architecture:** un `gate` compartido lleva puntos y bloqueo de la cuenta; dos clientes de Meta lo usan (el de fondo espera, el del panel avisa). Una sola caché de la foto alimenta panel, corrida y chat.
**Tech Stack:** Node ESM, Express, Postgres, vitest, React.
**Spec:** docs/superpowers/specs/2026-12-29-agente-mejoras-design.md (parte A)

## Global Constraints
- Ventana 300 s; tope de fondo 45 puntos; lectura 1, escritura 3; espera por bloqueo 310 s, hasta 2 veces.
- Analizar: 2 h entre corridas, 3 por día ART, por plataforma; 5 min tras un fallo sin tokens.
- Tests: `npx vitest run --root ventas --minWorkers=1 --maxWorkers=2 <archivos>` desde `backend/`.
- No publicar (push a main) sin OK de Joaquín.

## Review Focus
- Aprobar una recomendación con Meta bloqueado: vuelve a pendiente, no queda "Falló".
- "Guardar y analizar" sin cupo: la respuesta se guarda igual y se avisa.
- Pausar una campaña: el panel la muestra pausada sin volver a llamar a Meta.
- Cambio de día a medianoche argentina: el cupo diario se renueva.
- Bloqueo con foto vieja en caché: panel y chat siguen con la última.

### Task 1: gate y cliente de Meta
- Create `backend/ventas/src/services/metaGate.js`: `createMetaGate({ now }) → { reserve(points, { paced }) → ms, blockedFor() → ms, block(ms), setTier(tier) }`
- Modify `backend/ventas/src/services/meta.js`: opciones `gate`, `waitOnLimit = true`; error de límite con `code` y `rateLimited: true`.
- [ ] Tests (metaGate.test.js, meta.test.js), fallan, implementar, pasan, commit

### Task 2: foto compartida
- Create `backend/ventas/src/ads/snapshotPatch.js`: `patchSnapshot(snapshot, tool, input) → snapshot`
- Modify `routes/agentRoutes.js` (`createSnapshotCache` con `patch`, `minRefreshMs`), `routes/ads.js`, `ads/agent.js`, `ads/chat.js`, `module.mjs`
- [ ] Tests: panel + corrida arman una sola foto; pausar no la rearma; aprobar con límite vuelve a pendiente

### Task 3: cupo de Analizar
- Create `backend/ventas/src/ads/runLimit.js`: `manualRunLimit(runs, now) → { allowed, used, max, availableAt, reason }`
- Modify `repo/ads.js` (`manualRunsSince`, `releaseDecision`), `routes/agentRoutes.js` (429), overview de `/ads` y `/gads` con `manualRuns`
- [ ] Tests del cálculo y de la API

### Task 4: panel
- Modify `Agente.jsx`, `Preguntas.jsx`, `ResumenGoogle.jsx`: botón deshabilitado con hora de liberación y usados del día
- [ ] Build y suite completa
