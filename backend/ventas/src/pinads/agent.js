import { PINTEREST_PERIOD_TOOL, PINTEREST_TOOL_DEFINITIONS, RECOMMEND_TOOL, pinterestPeriod } from './tools.js';
import { PINTEREST_KNOWLEDGE, PINTEREST_SYSTEM_PROMPT } from './systemPrompt.js';
import { MAX_CONTEXT_CHARS } from '../ads/agent.js';
import { handleTeamTool } from '../ads/teamTools.js';
import { commercialCalendarFor } from '../ads/commercialCalendar.js';
import { createAgentRunner, DEFAULT_MODEL } from '../ads/runner.js';
import { chatRules, chatTools, createChatReplier, withPeriod } from '../ads/chat.js';

const MAX_ADS = 120;
const OFF = new Set(['PAUSED', 'COMPLETED', 'ARCHIVED', 'ADVERTISER_DISABLED']);

// Aprobar acá es "ya lo hice": no toca Pinterest
export const pinterestExecute = async () => ({ manual: true });

export function createPinterestDispatcher({ repo }) {
  return async function dispatch(name, input, { runId, chatId }) {
    try {
      const team = await handleTeamTool(name, input, { repo, runId });
      if (team !== undefined) return team;
      if (name !== RECOMMEND_TOOL.name) return { error: `Herramienta desconocida: ${name}` };
      if (!input.title || !input.steps) return { error: 'Faltan title o steps.' };
      const d = await repo.addDecision({
        runId, chatId, tool: name, input, title: input.title, reason: input.reason ?? '', expectedImpact: input.expected_impact ?? '', status: 'pending',
      });
      return { queued: true, decision_id: d.id, note: 'Quedó en el panel para que el equipo lo haga a mano en Pinterest.' };
    } catch (err) {
      return { error: String(err.message || err) };
    }
  };
}

export function trimPinterest(snapshot) {
  const relevant = (o) => !OFF.has(o.status) || o.platform7d.spend || o.platformPrev7d.spend;
  const campaigns = snapshot.campaigns.filter(relevant);
  const adGroups = snapshot.adGroups.filter(relevant);
  const ads = snapshot.ads.filter(relevant).slice(0, MAX_ADS);
  return {
    campaigns, adGroups, ads,
    omitted: {
      campaigns: snapshot.campaigns.length - campaigns.length, adGroups: snapshot.adGroups.length - adGroups.length, ads: snapshot.ads.length - ads.length,
    },
  };
}

const slim = ({ title, reason, expected_impact: impact, ...input }) => input;

export async function buildPinterestContext({ repo, loadSnapshot }) {
  const [s, snapshot, openRequests, learnings, pending, recent, toEvaluate, openQuestions, answered, teamChat] = await Promise.all([
    repo.getSettings(), loadSnapshot(), repo.listRequests({ status: 'open' }), repo.listLearnings({ activeOnly: true }),
    repo.listDecisions({ status: 'pending', limit: 30 }), repo.listDecisions({ limit: 30 }), repo.executedWithoutOutcome(48),
    repo.listQuestions({ status: 'open', limit: 30 }), repo.answeredSinceLastRun(), repo.chatSinceLastRun(),
  ]);
  const { omitted, ...structure } = trimPinterest(snapshot);
  const sections = {
    today: snapshot.today,
    commercialCalendar: commercialCalendarFor(snapshot.today),
    settings: { monthly_cap_ars: s.monthly_cap_ars, business_notes: s.business_notes },
    account: { spendToday: snapshot.spendToday, last7d: snapshot.last7d, month: snapshot.month },
    daily: snapshot.daily,
    omittedWithoutActivity: omitted,
    ...structure,
    openCreativeRequests: openRequests.map((r) => ({ concept: r.concept, created_at: r.created_at })),
    activeLearnings: learnings.map((l) => ({ id: l.id, text: l.text, evidence: l.evidence })),
    pendingRecommendations: pending.map((d) => ({ id: d.id, title: d.title, input: slim(d.input), created_at: d.created_at })),
    recentDecisions: recent.filter((d) => d.status !== 'pending').map((d) => ({ id: d.id, title: d.title, input: slim(d.input), status: d.status, outcome: d.outcome, decided_at: d.decided_at })),
    decisionsToEvaluate: toEvaluate,
    openQuestions: openQuestions.map((q) => ({ id: q.id, question: q.question, created_at: q.created_at })),
    answeredQuestions: answered.map((q) => ({ question: q.question, answer: q.answer, answered_at: q.answered_at })),
    teamChat: teamChat.map((m) => ({ said: m.content, chat: m.chat, at: m.created_at })),
  };
  const text = Object.entries(sections).map(([k, v]) => `## ${k}\n${JSON.stringify(v)}`).join('\n\n');
  if (text.length > MAX_CONTEXT_CHARS) throw new Error(`Los datos para el agente son demasiado grandes (${Math.round(text.length / 1000)}k caracteres); no se mandó nada a Claude.`);
  return text;
}

// snapshots: la foto compartida con el panel. La corrida pide una nueva.
export function createPinterestAgentRunner({ anthropic, repo, snapshots, model = DEFAULT_MODEL, log = console }) {
  return createAgentRunner({
    anthropic, repo, model, log,
    buildContext: () => buildPinterestContext({ repo, loadSnapshot: () => snapshots.get(true) }),
    systemPrompt: PINTEREST_SYSTEM_PROMPT,
    tools: PINTEREST_TOOL_DEFINITIONS,
    dispatch: createPinterestDispatcher({ repo }),
    platformLabel: 'Pinterest Ads',
  });
}

export const PINTEREST_CHAT_SYSTEM = `Sos el agente de pauta de Altorancho y su asesor de Pinterest Ads (los de Meta y Google son otros). Acá el equipo de marketing te hace consultas desde el panel, en un chat.

${PINTEREST_KNOWLEDGE}

${chatRules('Pinterest')}
- El acceso a Pinterest es de solo lectura: lo que recomiendes lo hace una persona a mano en Pinterest. Usá los IDs tal como vienen en los datos.`;

export function createPinterestChat({ anthropic, pinterest, repo, snapshots, model }) {
  const dispatch = createPinterestDispatcher({ repo });
  const loadSnapshot = async () => {
    const { data, error } = await snapshots.forPanel(false);
    if (!data) throw new Error(error);
    return data;
  };
  return createChatReplier({
    anthropic, repo, model, system: PINTEREST_CHAT_SYSTEM, tools: [...chatTools(PINTEREST_TOOL_DEFINITIONS), PINTEREST_PERIOD_TOOL],
    loadContext: () => buildPinterestContext({ repo, loadSnapshot }),
    dispatch: withPeriod((input, today) => pinterestPeriod({ pinterest }, input, today), (name, input, { chatId }) => dispatch(name, input, { runId: null, chatId })),
  });
}
