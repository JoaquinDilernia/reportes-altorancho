import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createTestDb } from './helpers/testDb.js';
import { config, contextSection, fakeMeta, fakeReports, queueAnthropic, say, toolTurn } from './helpers/adsFakes.js';
import { fakeGoogleAds } from './helpers/gadsFakes.js';
import { createAdsRepo } from '../src/repo/ads.js';
import { buildContext, createIdentity } from '../src/ads/agent.js';
import { buildGoogleContext } from '../src/gads/agent.js';
import { createAdsChat } from '../src/ads/chat.js';
import { createGoogleChat } from '../src/gads/chat.js';

const why = { title: 'Pausar', reason: 'gastó sin compras', expected_impact: 'menos gasto' };

describe('consultas al agente', () => {
  let db, meta, gads, repo, gRepo, identity, reports;
  beforeAll(async () => {
    db = await createTestDb();
    repo = createAdsRepo(db);
    gRepo = createAdsRepo(db, { platform: 'google' });
  });
  afterAll(() => db.close());
  let anthropic, reply, gReply;
  beforeEach(() => {
    meta = fakeMeta();
    gads = fakeGoogleAds();
    reports = fakeReports();
    identity = createIdentity({ meta, config });
    anthropic = queueAnthropic();
    reply = createAdsChat({ anthropic, meta, reports, repo, identity });
    gReply = createGoogleChat({ anthropic, gads, repo: gRepo });
  });
  const ask = async (r, content) => {
    const chat = await r.createChat(content);
    await r.addChatMessage({ chatId: chat.id, role: 'user', content });
    return chat.id;
  };

  it('contesta con los datos de la cuenta y guarda la respuesta', async () => {
    const id = await ask(repo, '¿Cómo venimos?');
    anthropic.queue.push(say('Venimos bien.'));
    expect(await reply(id)).toMatchObject({ role: 'assistant', content: 'Venimos bien.', actions: [] });
    const [p] = anthropic.calls;
    expect(p.model).toBe('claude-opus-5-5');
    expect(p.system[1].text).toContain('## campaigns');
    expect(p.system[1].cache_control).toEqual({ type: 'ephemeral' });
    expect(p.messages).toEqual([{ role: 'user', content: '¿Cómo venimos?' }]);

    const g = await ask(gRepo, '¿Qué palabras venden?');
    await gReply(g);
    expect(anthropic.calls[1].system[1].text).toContain('## keywords');
  });

  it('las repreguntas llevan el historial y no vuelven a pedir los datos', async () => {
    const id = await ask(gRepo, 'Hola');
    await gReply(id);
    const searches = gads.searchCount;
    await gRepo.addChatMessage({ chatId: id, role: 'user', content: '¿Y la marca?' });
    await gReply(id);
    expect(anthropic.calls[1].messages.map((m) => m.content)).toEqual(['Hola', 'listo', '¿Y la marca?']);
    expect(gads.searchCount).toBe(searches);
  });

  it('lo que propone queda pendiente aunque la pausa automática esté prendida', async () => {
    for (const r of [repo, gRepo]) await r.updateSettings({ autonomous: true, auto_pause_min_spend_ars: 1 });
    meta.objectInsights = { spend: '900000' };
    const id = await ask(repo, '¿Pausamos AD1?');
    anthropic.queue.push(toolTurn(['pause_ad', { ad_id: '902', ...why }]), say('Te lo dejé en Recomendaciones.'));
    const msg = await reply(id);
    expect(msg.actions).toEqual([{ type: 'recommendation', id: expect.any(String), title: 'Pausar' }]);
    expect(await repo.getDecision(msg.actions[0].id)).toMatchObject({ status: 'pending', chat_id: id, run_id: null });
    expect(meta.calls.filter(([n]) => n === 'setStatus')).toEqual([]);

    const gid = await ask(gRepo, '¿Pausamos el grupo?');
    anthropic.queue.push(toolTurn(['set_status', { level: 'ad_group', object_id: '201', status: 'PAUSED', ...why }]), say('Listo.'));
    const gmsg = await gReply(gid);
    expect(await gRepo.getDecision(gmsg.actions[0].id)).toMatchObject({ status: 'pending', chat_id: gid });
    expect(gads.calls).toEqual([]);
    for (const r of [repo, gRepo]) await r.updateSettings({ autonomous: false, auto_pause_min_spend_ars: 0 });
  });

  it('anota aprendizajes y pide piezas', async () => {
    const id = await ask(repo, 'La línea de iluminación deja más margen');
    anthropic.queue.push(toolTurn(
      ['save_learning', { text: 'Iluminación deja más margen', evidence: 'Lo contó el equipo' }],
      ['request_creative', { concept: 'Lámpara ambientada', style_notes: 'feed 4:5', reason: 'faltan piezas' }],
    ), say('Anotado.'));
    expect((await reply(id)).actions).toEqual([
      { type: 'learning', id: expect.any(String), title: 'Iluminación deja más margen' },
      { type: 'request', title: 'Lámpara ambientada' },
    ]);
    expect((await repo.listLearnings()).map((l) => l.text)).toContain('Iluminación deja más margen');
  });

  it('no ofrece ni acepta ask_team ni record_outcome', async () => {
    const id = await ask(repo, 'Hola');
    anthropic.queue.push(toolTurn(['ask_team', { question: '¿Hay stock?', why: 'x' }]), say('ok'));
    await reply(id);
    const names = anthropic.calls[0].tools.map((t) => t.name);
    expect(names).toContain('pause_ad');
    expect(names).not.toContain('ask_team');
    expect(names).not.toContain('record_outcome');
    expect(await repo.countOpenQuestions()).toBe(0);
  });

  it('un error de Claude con status 401 sale como 502 y la consulta queda guardada', async () => {
    const id = await ask(repo, '¿Cómo venimos?');
    anthropic.queue.push(Object.assign(new Error('invalid x-api-key'), { status: 401 }));
    await expect(reply(id)).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/^El agente no pudo contestar: /) });
    expect((await repo.listChatMessages(id)).map((m) => m.role)).toEqual(['user']);
    expect(reply.isBusy(id)).toBe(false);
    anthropic.queue.push(say('Ahora sí.'));
    expect((await reply(id)).content).toBe('Ahora sí.');
  });

  it('dos respuestas a la vez en la misma conversación: la segunda da 409', async () => {
    const id = await ask(repo, 'Hola');
    const first = reply(id);
    expect(reply.isBusy(id)).toBe(true);
    await expect(reply(id)).rejects.toMatchObject({ status: 409 });
    await first;
    expect(reply.isBusy(id)).toBe(false);
    await expect(reply(id)).rejects.toMatchObject({ status: 409 }); // ya está contestada
  });

  it('si se corta después de dejar algo, no se pierde ni se repite al volver a preguntar', async () => {
    const id = await ask(repo, '¿Pausamos AD1 ya?');
    const pending = await repo.countPending();
    anthropic.queue.push(toolTurn(['pause_ad', { ad_id: '902', ...why }]), new Error('sobrecargado'));
    const msg = await reply(id);
    expect(msg.content).toMatch(/se cortó/);
    expect(msg.actions).toEqual([{ type: 'recommendation', id: expect.any(String), title: 'Pausar' }]);
    expect(await repo.countPending()).toBe(pending + 1);
    await expect(reply(id)).rejects.toMatchObject({ status: 409 }); // no queda nada para reintentar
  });

  it('cada consulta ve lo último del panel sin volver a pedirle los datos a la plataforma', async () => {
    const sections = (i) => anthropic.calls[i].system.map((b) => b.text).join('\n\n');
    let insights = 0;
    const { getInsights } = meta;
    meta.getInsights = (...a) => { insights += 1; return getInsights(...a); };
    const id = await ask(repo, 'Hola');
    await reply(id);
    const before = insights;
    const d = await repo.addDecision({ tool: 'pause_ad', input: {}, title: 'Recién propuesta', status: 'pending' });
    await repo.updateSettings({ business_notes: 'Empujar sillones' });
    await repo.addChatMessage({ chatId: id, role: 'user', content: '¿Y ahora?' });
    await reply(id);
    expect(contextSection(sections(1), 'pendingRecommendations').map((x) => x.id)).toContain(d.id);
    expect(contextSection(sections(1), 'settings').business_notes).toBe('Empujar sillones');
    expect(insights).toBe(before);
    // Lo pesado de la cuenta va en su propio bloque: que cambie una recomendación no obliga a pagarlo de nuevo
    expect(anthropic.calls[0].system[1].text).not.toContain('## pendingRecommendations');
    expect(anthropic.calls[0].system[1].cache_control).toEqual({ type: 'ephemeral' });
  });

  it('si usa todos los turnos en herramientas, el último lo obliga a contestar', async () => {
    const id = await ask(repo, 'Compará los 12 meses');
    const medir = { ...toolTurn(['search_interest', { query: 'deco' }]) };
    medir.content = [{ type: 'text', text: 'Dejame medir…' }, ...medir.content];
    for (let i = 0; i < 7; i++) anthropic.queue.push(medir);
    anthropic.queue.push(say('Con lo que llegué a medir: marzo.'));
    expect((await reply(id)).content).toBe('Con lo que llegué a medir: marzo.');
    expect(anthropic.calls).toHaveLength(8);
    expect(anthropic.calls[6].tool_choice).toBeUndefined();
    expect(anthropic.calls[7].tool_choice).toEqual({ type: 'none' });
  });

  it('no guarda como respuesta un texto intermedio, y avisa si la respuesta se cortó por larga', async () => {
    const id = await ask(repo, 'Hola');
    anthropic.queue.push({ stop_reason: 'tool_use', content: [{ type: 'text', text: 'Dejame ver…' }, { type: 'tool_use', id: 't0', name: 'search_interest', input: { query: 'x' } }] }, { stop_reason: 'end_turn', content: [] });
    await expect(reply(id)).rejects.toMatchObject({ status: 502 });
    anthropic.queue.push({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'Enero anduvo bi' }] });
    expect((await reply(id)).content).toMatch(/^Enero anduvo bi[\s\S]*se cortó/);
  });

  it('el análisis diario recibe lo que se habló en Consultas', async () => {
    await ask(repo, 'Esta semana no hay stock de sillas');
    await ask(gRepo, 'Empujar mantas');
    const said = (text) => contextSection(text, 'teamChat').map((m) => m.said);
    expect(said(await buildContext({ meta, reports, repo, identity }))).toContain('Esta semana no hay stock de sillas');
    expect(said(await buildGoogleContext({ gads, repo: gRepo }))).toContain('Empujar mantas');
  });
});
