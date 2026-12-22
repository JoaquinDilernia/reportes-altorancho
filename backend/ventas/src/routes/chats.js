import { httpError } from '../repo/ads.js';
import { wrap, uuidParam, text } from './agentRoutes.js';

const messageOf = (req) => text(req.body?.message, { max: 4000, required: true, label: 'la consulta' });

// Consultas al agente bajo `base` ('/ads' | '/gads'). El chat contesta en el mismo pedido (tarda unos segundos);
// si falla, la consulta queda guardada y se reintenta con /reply. chatReply puede faltar: se lee pero no se pregunta.
export function mountChatRoutes(r, { base, repo, chatReply, missing }) {
  const needChat = (_req, _res, next) => next(chatReply ? undefined : httpError(503, missing));
  const thread = async (id) => ({
    chat: await repo.getChat(id),
    messages: await repo.listChatMessages(id),
    answering: chatReply?.isBusy(id) ?? false,
  });

  r.get(`${base}/chats`, wrap(async (_req, res) => {
    const chats = await repo.listChats();
    res.json({ chats: chats.map((c) => ({ ...c, answering: chatReply?.isBusy(c.id) ?? false })) });
  }));
  r.get(`${base}/chats/:id`, wrap(async (req, res) => res.json(await thread(uuidParam(req.params.id)))));

  r.post(`${base}/chats`, needChat, wrap(async (req, res) => {
    const message = messageOf(req);
    const chat = await repo.createChat(message.replace(/\s+/g, ' ').slice(0, 80));
    await chatReply(chat.id, message);
    res.status(201).json(await thread(chat.id));
  }));
  r.post(`${base}/chats/:id/messages`, needChat, wrap(async (req, res) => {
    const { id } = await repo.getChat(uuidParam(req.params.id));
    await chatReply(id, messageOf(req));
    res.json(await thread(id));
  }));
  r.post(`${base}/chats/:id/reply`, needChat, wrap(async (req, res) => {
    const { id } = await repo.getChat(uuidParam(req.params.id));
    await chatReply(id);
    res.json(await thread(id));
  }));

  r.delete(`${base}/chats/:id`, wrap(async (req, res) => {
    const { id } = await repo.getChat(uuidParam(req.params.id));
    if (chatReply?.isBusy(id)) throw httpError(409, 'El agente está contestando: esperá a que termine para borrarla.');
    await repo.deleteChat(id);
    res.json({ ok: true });
  }));
}
