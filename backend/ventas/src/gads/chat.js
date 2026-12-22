import { GOOGLE_TOOL_DEFINITIONS } from './tools.js';
import { GOOGLE_KNOWLEDGE } from './systemPrompt.js';
import { buildGoogleContext, createGoogleDispatcher } from './agent.js';
import { chatRules, chatTools, createChatReplier } from '../ads/chat.js';

export const GOOGLE_CHAT_SYSTEM = `Sos el agente de pauta de Altorancho y su asesor de Google Ads (el de Meta es otro). Acá el equipo de marketing te hace consultas desde el panel, en un chat.

${GOOGLE_KNOWLEDGE}

${chatRules('Google')}
- Usá los IDs tal como vienen en los datos. Las palabras clave tienen id compuesto "<adGroupId>~<criterionId>": pasalo entero.`;

export function createGoogleChat({ anthropic, gads, repo, model }) {
  // Sin execute y con autonomous en false siempre: desde el chat nada se ejecuta solo
  const dispatch = createGoogleDispatcher({ gads, repo, execute: null });
  return createChatReplier({
    anthropic, repo, model, system: GOOGLE_CHAT_SYSTEM, tools: chatTools(GOOGLE_TOOL_DEFINITIONS),
    loadContext: () => buildGoogleContext({ gads, repo }),
    dispatch: (name, input, { chatId }) => dispatch(name, input, { runId: null, chatId, settings: { autonomous: false } }),
  });
}
