import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createTestDb } from './helpers/testDb.js';
import { createAdsRepo } from '../src/repo/ads.js';

describe('repo del agente por plataforma', () => {
  let db;
  beforeAll(async () => { db = await createTestDb(); });
  afterAll(() => db.close());

  it('cada plataforma ve solo lo suyo', async () => {
    const meta = createAdsRepo(db), google = createAdsRepo(db, { platform: 'google' });
    const d = await google.addDecision({ tool: 'set_status', input: {}, status: 'pending' });
    expect(await meta.listDecisions({ status: 'pending' })).toEqual([]);
    expect((await google.listDecisions({ status: 'pending' })).map((x) => x.id)).toEqual([d.id]);
    await expect(meta.claimPending(d.id, 'executed')).rejects.toMatchObject({ status: 404 });
    expect(await meta.countPending()).toBe(0);
  });
  it('ajustes por plataforma: Google arranca apagado, Meta conserva lo que tenía', async () => {
    expect(await createAdsRepo(db).getSettings()).toMatchObject({ agent_enabled: true, autonomous: false, auto_pause_min_spend_ars: 0, auto_pause_days: 7 });
    expect(await createAdsRepo(db, { platform: 'google' }).getSettings()).toMatchObject({ agent_enabled: false, autonomous: false, purchase_action: null });
  });
  it('cada cambio de ajustes queda en la bitácora con valor anterior y nuevo', async () => {
    const g = createAdsRepo(db, { platform: 'google' });
    const { changed } = await g.updateSettings({ agent_enabled: true, auto_pause_days: 7 });
    expect(changed).toEqual(['agent_enabled']);
    expect((await g.listSettingsLog())[0]).toMatchObject({ platform: 'google', field: 'agent_enabled', old_value: false, new_value: true });
  });
  it('línea de base por plataforma', async () => {
    const g = createAdsRepo(db, { platform: 'google' });
    await g.addBaseline({ reason: 'activated', data: { roas: 4 } });
    expect(await createAdsRepo(db).lastBaseline()).toBeUndefined();
    expect((await g.lastBaseline()).data).toEqual({ roas: 4 });
  });
  it('las conversaciones van separadas por plataforma', async () => {
    const meta = createAdsRepo(db), google = createAdsRepo(db, { platform: 'google' });
    const chat = await google.createChat('¿Qué búsquedas venden?');
    await expect(meta.getChat(chat.id)).rejects.toMatchObject({ status: 404 });
    await expect(meta.deleteChat(chat.id)).rejects.toMatchObject({ status: 404 });
    expect(await meta.listChats()).toEqual([]);
    expect((await google.listChats()).map((c) => c.title)).toEqual(['¿Qué búsquedas venden?']);
  });
  it('guarda mensajes en orden con sus acciones', async () => {
    const meta = createAdsRepo(db);
    const chat = await meta.createChat('Hola');
    await meta.addChatMessage({ chatId: chat.id, role: 'user', content: 'Hola' });
    await meta.addChatMessage({ chatId: chat.id, role: 'assistant', content: 'Buenas', actions: [{ type: 'learning', title: 'x' }] });
    const messages = await meta.listChatMessages(chat.id);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages.map((m) => m.actions)).toEqual([[], [{ type: 'learning', title: 'x' }]]);
    expect((await meta.listChats())[0]).toMatchObject({ id: chat.id, message_count: 2 });
  });
  it('borrar la conversación no borra la recomendación', async () => {
    const meta = createAdsRepo(db);
    const chat = await meta.createChat('¿Pausamos?');
    const d = await meta.addDecision({ chatId: chat.id, tool: 'pause_ad', input: {}, status: 'pending' });
    expect(d.chat_id).toBe(chat.id);
    await meta.deleteChat(chat.id);
    expect((await meta.getDecision(d.id)).chat_id).toBeNull();
  });
  it('chatSinceLastRun trae solo lo escrito después de la última corrida terminada', async () => {
    const google = createAdsRepo(db, { platform: 'google' });
    const chat = await google.createChat('Stock');
    await google.addChatMessage({ chatId: chat.id, role: 'user', content: 'antes' });
    const run = await google.startRun('daily');
    await google.finishRun(run.id, { status: 'done' });
    await google.addChatMessage({ chatId: chat.id, role: 'user', content: 'después' });
    await google.addChatMessage({ chatId: chat.id, role: 'assistant', content: 'anotado' });
    expect(await google.chatSinceLastRun()).toEqual([{ content: 'después', created_at: expect.any(Date), chat: 'Stock' }]);
    expect((await createAdsRepo(db).chatSinceLastRun()).map((m) => m.content)).toEqual(['Hola']);
  });
});
