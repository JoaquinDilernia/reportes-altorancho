import { httpError } from '../repo/ads.js';
import { artDate } from '../engine/dates.js';
import { META_PERIOD_TOOL, PERIOD_TOOL, metaPeriod } from './period.js';
import { TOOL_DEFINITIONS } from './tools.js';
import { AGENT_KNOWLEDGE } from './systemPrompt.js';
import { buildSnapshot } from './snapshot.js';
import { buildContext, createDispatcher, DEFAULT_MODEL, igPostsForContext } from './agent.js';

const MAX_TURNS = 8;
const HISTORY = 20;
const SNAPSHOT_TTL_MS = 10 * 60_000;
const CUT_NOTE = '(La respuesta se cortó por larga: pedime que siga.)';
const PARTIAL = 'Dejé hecho lo que ves acá abajo, pero se cortó antes de que terminara de contestarte. Volvé a preguntarme si te falta algo.';
// En el chat no se le pregunta al equipo (ya está hablando con él) ni se evalúan decisiones: eso es de la corrida diaria
const NOT_IN_CHAT = new Set(['ask_team', 'record_outcome']);
export const chatTools = (tools) => tools.filter((t) => !NOT_IN_CHAT.has(t.name));

// Reglas de la charla, iguales para las dos plataformas
export const chatRules = (platform) => `# Cómo contestar
- Contestá lo que te preguntan, en español rioplatense, corto y con los números de los datos que tenés abajo. Si el dato no está, decilo; no lo inventes.
- Los datos de abajo son sobre todo de los últimos 7 días contra los 7 anteriores. Si preguntan por otras fechas (un mes, una semana puntual, Black, Cyber), medilas con ${PERIOD_TOOL} antes de contestar y aclará qué fechas miraste. Si no sabés las fechas exactas de un evento, preguntalas o aclará cuáles usaste.
- Con pocos datos (menos de ~5 compras o menos de 3 días), avisá que todavía no alcanza para concluir.
- No ejecutás nada en ${platform}, ni siquiera con la pausa automática prendida. Si de la charla sale un cambio que conviene hacer, proponelo con la herramienta que corresponde (con title simple, reason con números y expected_impact): queda en la sección Recomendaciones para que alguien lo apruebe. Mencioná en la respuesta qué dejaste ahí. No repitas algo que ya está en pendingRecommendations.
- Si solo te preguntan una opinión o un dato, contestá: no dejes recomendaciones que nadie pidió.
- Si te falta un dato que solo tiene el equipo, preguntalo acá en la charla (donde arriba dice ask_team, acá se pregunta directo).
- Si el equipo te cuenta algo del negocio que vale para adelante (stock, márgenes, promos, productos a empujar), guardalo con save_learning y decí que lo anotaste. Que lo diga el equipo alcanza como evidencia.
- Si falta una pieza para probar algo, pedila con request_creative.
- Montos con separador de miles ($210.000) y ROAS con un decimal. Lo lee gente de marketing: nada de jerga innecesaria. Usá listas cortas cuando compares cosas y **negritas** para lo importante; no uses tablas ni títulos.`;

export const CHAT_SYSTEM = `Sos el agente de pauta de Altorancho y su asesor de Meta Ads (el de Google es otro). Acá el equipo de marketing te hace consultas desde el panel, en un chat.

${AGENT_KNOWLEDGE}

${chatRules('Meta')}`;

// Suma la consulta por fechas a las herramientas del agente: si la plataforma falla, el agente se entera y lo dice
export const withPeriod = (period, dispatch) => async (name, input, opts) => {
  if (name !== PERIOD_TOOL) return dispatch(name, input, opts);
  try {
    return await period(input, artDate());
  } catch (err) {
    return { error: String(err.message || err) };
  }
};

// Lo que se lee de la plataforma se reusa 10 minutos entre todas las charlas (cuida su límite de llamadas). Un error no se guarda.
export function cached(load) {
  let hit = null;
  return (...args) => {
    if (hit && Date.now() - hit.at < SNAPSHOT_TTL_MS) return hit.value;
    const entry = { at: Date.now(), value: load(...args) };
    entry.value.catch(() => { if (hit === entry) hit = null; });
    hit = entry;
    return entry.value;
  };
}

// El contexto se parte en dos: la cuenta (pesado, cambia cada 10 minutos) y lo del panel (piezas, aprendizajes,
// recomendaciones), que cambia seguido. Así un cambio en el panel no invalida la caché de prompts de lo pesado.
function contextBlocks(text) {
  const cut = text.search(/\n\n## (unusedCreatives|openCreativeRequests)\n/);
  const parts = cut < 0 ? [text] : [text.slice(0, cut), text.slice(cut + 2)];
  return parts.map((t, i) => ({ type: 'text', text: i ? t : `Datos actuales de la cuenta:\n\n${t}`, cache_control: { type: 'ephemeral' } }));
}

// Chat con un agente de pauta: contesta la última consulta del equipo con los datos de la cuenta.
// loadContext() → texto (se pide en cada consulta); dispatch(name, input, { chatId }) → resultado de la herramienta
export function createChatReplier({ anthropic, repo, model = DEFAULT_MODEL, system, tools, loadContext, dispatch }) {
  const busy = new Set();

  // Va sumando en `actions` lo que deja hecho y devuelve el texto final
  async function answer(chatId, history, actions) {
    const messages = history.map((m) => ({ role: m.role, content: m.content }));
    while (messages[0]?.role === 'assistant') messages.shift();
    const data = contextBlocks(await loadContext());
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const resp = await anthropic.beta.messages.stream({
        model,
        max_tokens: 16000,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'medium' },
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: [{ type: 'text', text: system }, ...data],
        tools,
        // En el último turno ya no puede seguir midiendo: contesta con lo que tiene
        ...(turn === MAX_TURNS - 1 ? { tool_choice: { type: 'none' } } : {}),
        messages,
      }).finalMessage();
      if (resp.stop_reason === 'refusal') throw new Error('el modelo no pudo contestar esta consulta.');
      messages.push({ role: 'assistant', content: resp.content });
      if (resp.stop_reason !== 'tool_use') {
        const text = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
        if (!text) break;
        return resp.stop_reason === 'max_tokens' ? `${text}\n\n${CUT_NOTE}` : text;
      }
      const results = [];
      for (const block of resp.content.filter((b) => b.type === 'tool_use')) {
        const input = block.input ?? {};
        const result = NOT_IN_CHAT.has(block.name)
          ? { error: 'En el chat no se usa esta herramienta.' }
          : await dispatch(block.name, input, { chatId });
        if (result.queued) actions.push({ type: 'recommendation', id: result.decision_id, title: input.title || block.name });
        if (block.name === 'save_learning' && result.ok) actions.push({ type: 'learning', id: result.learning_id, title: input.text });
        if (block.name === 'request_creative' && result.ok) actions.push({ type: 'request', title: input.concept });
        results.push({ type: 'tool_result', tool_use_id: block.id, content: JSON.stringify(result), ...(result.error ? { is_error: true } : {}) });
      }
      messages.push({ role: 'user', content: results });
    }
    throw new Error('no devolvió una respuesta.');
  }

  // Contesta el último mensaje del equipo y guarda la respuesta con lo que hizo el agente.
  // Con `message`, primero lo guarda: ya con la conversación tomada, así dos envíos a la vez no guardan dos consultas.
  async function reply(chatId, message) {
    if (busy.has(chatId)) throw httpError(409, 'El agente todavía está contestando en esta conversación.');
    busy.add(chatId);
    try {
      if (message) await repo.addChatMessage({ chatId, role: 'user', content: message });
      const history = (await repo.listChatMessages(chatId)).slice(-HISTORY);
      if (history.at(-1)?.role !== 'user') throw httpError(409, 'No hay ninguna consulta para contestar.');
      const actions = [];
      const save = (content) => repo.addChatMessage({ chatId, role: 'assistant', content, actions });
      try {
        return await save(await answer(chatId, history, actions));
      } catch (err) {
        // El status de Claude o de la plataforma no sale tal cual: un 401 de ellos deslogearía el panel
        console.error('[consultas]', err);
        // Lo que ya dejó en el panel se cuenta: reintentar desde cero lo duplicaría
        if (actions.length) return await save(PARTIAL);
        throw httpError(502, `El agente no pudo contestar: ${String(err.message || err)}`);
      }
    } finally {
      busy.delete(chatId);
    }
  }
  reply.isBusy = (chatId) => busy.has(chatId);
  return reply;
}

// snapshots: la foto compartida con el panel. Una persona está esperando: si Meta tarda, se usa la última que hubo
export function createAdsChat({ anthropic, meta, reports, repo, identity, snapshots, model }) {
  // Sin execute y con autonomous en false siempre: desde el chat nada se ejecuta solo
  const dispatch = createDispatcher({ meta, repo, execute: null });
  const shared = async () => {
    const { data, error } = await snapshots.forPanel(false);
    if (!data) throw new Error(error);
    return data;
  };
  const loadSnapshot = snapshots ? shared : cached(() => buildSnapshot({ meta, reports }));
  const loadIgPosts = cached(() => igPostsForContext({ meta, repo, identity }));
  return createChatReplier({
    anthropic, repo, model, system: CHAT_SYSTEM, tools: [...chatTools(TOOL_DEFINITIONS), META_PERIOD_TOOL],
    loadContext: () => buildContext({ meta, reports, repo, identity, loadSnapshot, loadIgPosts }),
    dispatch: withPeriod(
      (input, today) => metaPeriod({ meta }, input, today),
      (name, input, { chatId }) => dispatch(name, input, { runId: null, chatId, settings: { autonomous: false } }),
    ),
  });
}
