import { httpError } from '../repo/ads.js';
import { artDate } from '../engine/dates.js';
import { META_PERIOD_TOOL, PERIOD_TOOL, metaPeriod } from './period.js';
import { TOOL_DEFINITIONS } from './tools.js';
import { AGENT_KNOWLEDGE } from './systemPrompt.js';
import { buildContext, createDispatcher, DEFAULT_MODEL } from './agent.js';

const MAX_TURNS = 8;
const HISTORY = 20;
const CONTEXT_TTL_MS = 10 * 60_000;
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

// Chat con un agente de pauta: contesta la última consulta del equipo con los datos de la cuenta.
// loadContext() → texto; dispatch(name, input, { chatId }) → resultado de la herramienta
export function createChatReplier({ anthropic, repo, model = DEFAULT_MODEL, system, tools, loadContext, dispatch }) {
  const busy = new Set();
  let context = null;

  // Los datos de la cuenta se arman una vez cada 10 minutos para todas las charlas: cuidan el límite de llamadas
  // de la plataforma y las repreguntas usan la caché de prompts
  function currentContext() {
    if (context && Date.now() - context.at < CONTEXT_TTL_MS) return context.text;
    const entry = { at: Date.now(), text: loadContext() };
    entry.text.catch(() => { if (context === entry) context = null; });
    context = entry;
    return entry.text;
  }

  async function answer(chatId, history) {
    const messages = history.map((m) => ({ role: m.role, content: m.content }));
    while (messages[0]?.role === 'assistant') messages.shift();
    const data = await currentContext();
    const actions = [];
    let text = '';
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const resp = await anthropic.beta.messages.stream({
        model,
        max_tokens: 16000,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'medium' },
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: [
          { type: 'text', text: system },
          { type: 'text', text: `Datos actuales de la cuenta:\n\n${data}`, cache_control: { type: 'ephemeral' } },
        ],
        tools,
        messages,
      }).finalMessage();
      if (resp.stop_reason === 'refusal') throw new Error('el modelo no pudo contestar esta consulta.');
      messages.push({ role: 'assistant', content: resp.content });
      const said = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (said) text = said;
      if (resp.stop_reason !== 'tool_use') break;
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
    if (!text) throw new Error('no devolvió una respuesta.');
    return repo.addChatMessage({ chatId, role: 'assistant', content: text, actions });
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
      try {
        return await answer(chatId, history);
      } catch (err) {
        // El status de Claude o de la plataforma no sale tal cual: un 401 de ellos deslogearía el panel
        console.error('[consultas]', err);
        throw httpError(502, `El agente no pudo contestar: ${String(err.message || err)}`);
      }
    } finally {
      busy.delete(chatId);
    }
  }
  reply.isBusy = (chatId) => busy.has(chatId);
  return reply;
}

export function createAdsChat({ anthropic, meta, reports, repo, identity, model }) {
  // Sin execute y con autonomous en false siempre: desde el chat nada se ejecuta solo
  const dispatch = createDispatcher({ meta, repo, execute: null });
  return createChatReplier({
    anthropic, repo, model, system: CHAT_SYSTEM, tools: [...chatTools(TOOL_DEFINITIONS), META_PERIOD_TOOL],
    loadContext: () => buildContext({ meta, reports, repo, identity }),
    dispatch: withPeriod(
      (input, today) => metaPeriod({ meta }, input, today),
      (name, input, { chatId }) => dispatch(name, input, { runId: null, chatId, settings: { autonomous: false } }),
    ),
  });
}
