import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createTestDb } from './helpers/testDb.js';
import { buildAdsApp, queueAnthropic, say } from './helpers/adsFakes.js';
import { buildGadsApp } from './helpers/gadsFakes.js';

const NONE = '00000000-0000-4000-8000-000000000000';

describe('API de consultas', () => {
  let db, ads, gads, anthropic;
  beforeAll(async () => { db = await createTestDb(); });
  afterAll(() => db.close());
  beforeEach(() => {
    anthropic = queueAnthropic();
    ads = buildAdsApp({ db, anthropic }).call;
    gads = buildGadsApp({ db, anthropic }).call;
  });

  for (const [name, base] of [['Meta', '/api/ads'], ['Google', '/api/gads']]) {
    it(`${name}: crea la conversación, repregunta, la lista y la borra`, async () => {
      const call = base === '/api/ads' ? ads : gads;
      anthropic.queue.push(say('Primera'), say('Segunda'));
      const created = await call('post', `${base}/chats`).send({ message: '  ¿Cómo   venimos? ' });
      expect(created.status).toBe(201);
      expect(created.body.chat.title).toBe('¿Cómo venimos?');
      expect(created.body.answering).toBe(false);
      const { id } = created.body.chat;
      const next = await call('post', `${base}/chats/${id}/messages`).send({ message: '¿Y ayer?' });
      expect(next.status).toBe(200);
      expect(next.body.messages.map((m) => m.content)).toEqual(['¿Cómo   venimos?', 'Primera', '¿Y ayer?', 'Segunda']);
      expect((await call('get', `${base}/chats`)).body.chats[0]).toMatchObject({ id, message_count: 4 });
      expect((await call('delete', `${base}/chats/${id}`)).body).toEqual({ ok: true });
      expect((await call('get', `${base}/chats/${id}`)).status).toBe(404);
    });
  }

  it('valida la consulta', async () => {
    expect((await ads('post', '/api/ads/chats').send({ message: '   ' })).status).toBe(400);
    expect((await ads('post', '/api/ads/chats').send({ message: 'a'.repeat(4001) })).status).toBe(400);
    expect((await ads('post', '/api/ads/chats').send({ message: 'a'.repeat(4000) })).status).toBe(201);
  });

  it('una conversación de Google no se abre, sigue ni borra por la ruta de Meta', async () => {
    const { body } = await gads('post', '/api/gads/chats').send({ message: 'Hola' });
    const url = `/api/ads/chats/${body.chat.id}`;
    expect((await ads('get', url)).status).toBe(404);
    expect((await ads('post', `${url}/messages`).send({ message: 'x' })).status).toBe(404);
    expect((await ads('post', `${url}/reply`)).status).toBe(404);
    expect((await ads('delete', url)).status).toBe(404);
    expect((await ads('get', `/api/ads/chats/${NONE}`)).status).toBe(404);
    expect((await ads('get', '/api/ads/chats/no-es-un-id')).status).toBe(404);
  });

  it('si Claude falla, la consulta queda guardada y se puede reintentar', async () => {
    anthropic.queue.push(Object.assign(new Error('se cortó'), { status: 401 }));
    const res = await ads('post', '/api/ads/chats').send({ message: '¿Se corta?' });
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/no pudo contestar: se cortó/);
    const chat = (await ads('get', '/api/ads/chats')).body.chats.find((c) => c.title === '¿Se corta?');
    expect(chat.message_count).toBe(1);
    anthropic.queue.push(say('Ya no.'));
    const retry = await ads('post', `/api/ads/chats/${chat.id}/reply`);
    expect(retry.body.messages.map((m) => m.content)).toEqual(['¿Se corta?', 'Ya no.']);
    expect((await ads('post', `/api/ads/chats/${chat.id}/reply`)).status).toBe(409);
  });

  it('mientras contesta: se avisa, y otro envío o borrar dan 409 sin guardar nada', async () => {
    const { body } = await ads('post', '/api/ads/chats').send({ message: 'Hola' });
    const url = `/api/ads/chats/${body.chat.id}`;
    let release;
    const started = new Promise((ok) => {
      anthropic.queue.push(() => { ok(); return new Promise((r) => { release = () => r(say('Tarde')); }); });
    });
    const slow = ads('post', `${url}/messages`).send({ message: 'Una' }).then((r) => r);
    await started;
    const listed = (await ads('get', '/api/ads/chats')).body.chats;
    expect(listed.filter((c) => c.answering).map((c) => c.id)).toEqual([body.chat.id]);
    const during = await ads('get', url);
    expect(during.body.answering).toBe(true);
    expect((await ads('post', `${url}/messages`).send({ message: 'Dos' })).status).toBe(409);
    expect((await ads('delete', url)).status).toBe(409);
    release();
    expect((await slow).body.messages.map((m) => m.content)).toEqual(['Hola', 'listo', 'Una', 'Tarde']);
    expect((await ads('get', url)).body.answering).toBe(false);
  });

  it('sin agente configurado no se puede preguntar, pero sí leer', async () => {
    const { call } = buildAdsApp({ db });
    expect((await call('post', '/api/ads/chats').send({ message: 'Hola' })).status).toBe(503);
    expect((await call('get', '/api/ads/chats')).status).toBe(200);
    const sinGoogle = buildGadsApp({ db, gads: null, anthropic }).call;
    expect((await sinGoogle('post', '/api/gads/chats').send({ message: 'Hola' })).status).toBe(503);
  });

  it('pide la contraseña del panel', async () => {
    expect((await ads('get', '/api/ads/chats').set('authorization', 'Bearer otra')).status).toBe(401);
  });
});
