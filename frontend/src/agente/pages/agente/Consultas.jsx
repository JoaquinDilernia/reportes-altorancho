import { useEffect, useRef, useState } from 'react';
import { usePolling } from '../../hooks/usePolling.js';
import { fmtRelative } from '../../lib/format.js';
import { latestThread, savedChat, threadState, wasSaved } from '../../lib/consultas.js';
import { ConfirmButton, Report, useAction } from './shared.jsx';

const EXAMPLES = {
  meta: ['¿Qué campaña rindió mejor esta semana?', '¿En qué anuncios estamos gastando de más?', '¿Cómo nos fue en Black?', '¿Qué post de Instagram promocionarías?'],
  google: ['¿Qué campaña rindió mejor esta semana?', '¿En qué búsquedas estamos gastando de más?', '¿Cómo nos fue en Black?', '¿Cómo venimos con el tope del mes?'],
  pinterest: ['¿Qué campaña rindió mejor esta semana?', '¿Por qué subió el gasto?', '¿Qué pin está gastando de más?', '¿Qué pines nuevos probarías?'],
};
const ACTION = { recommendation: 'Recomendación pendiente', learning: 'Aprendizaje anotado', request: 'Pieza pedida' };
const GONE = /no existe esa conversación/i;

// Consultas al agente: contesta con los datos de la cuenta y lo que sugiere queda en Recomendaciones
export default function Consultas({ api, base, platform, label, canAsk, onGoToRecommendations, onChange }) {
  const key = `ar_consultas_${platform}`;
  const [openId, setOpenIdState] = useState(() => {
    try { return localStorage.getItem(key); } catch { return null; }
  });
  const setOpenId = (id) => {
    setOpenIdState(id);
    try {
      if (id) localStorage.setItem(key, id);
      else localStorage.removeItem(key);
    } catch { /* sin storage */ }
  };
  return openId
    ? <Thread key={openId} id={openId} {...{ api, base, canAsk, onGoToRecommendations, onChange }} onBack={() => setOpenId(null)} />
    : <ChatList {...{ api, base, label, canAsk, onChange }} examples={EXAMPLES[platform]} onOpen={setOpenId} />;
}

function Composer({ text, setText, onSend, disabled, placeholder }) {
  const send = () => { if (text.trim() && !disabled) onSend(text.trim()); };
  return (
    <div className="chat-composer">
      <textarea className="input" rows={2} maxLength={4000} value={text} placeholder={placeholder} aria-label="Tu consulta" disabled={disabled}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }} />
      <button type="button" className="btn" disabled={disabled || !text.trim()} onClick={send}>Preguntar</button>
    </div>
  );
}

const Thinking = () => <p className="muted" role="status">El agente está mirando la cuenta. Puede tardar un minuto…</p>;

function ChatList({ api, base, label, canAsk, examples, onOpen, onChange }) {
  // Si hay una contestándose (por ejemplo, se recargó la página), la lista se vuelve a pedir cada 3 s
  const [fast, setFast] = useState(false);
  const chats = usePolling(() => api.get(`${base}/chats`).then((r) => {
    setFast(r.chats.some((c) => c.answering));
    return r.chats;
  }), [api, base], fast ? 3000 : 60_000);
  const { busy, error, run } = useAction();
  const [text, setText] = useState('');
  const [asking, setAsking] = useState('');
  const list = chats.data || [];

  async function ask(message) {
    setAsking(message);
    const known = new Set(list.map((c) => c.id));
    const res = await run('ask', () => api.post(`${base}/chats`, { message }));
    if (res) {
      onChange?.();
      return onOpen(res.chat.id);
    }
    // Falló la respuesta, pero la consulta puede haber quedado guardada: se abre para reintentar
    const now = await api.get(`${base}/chats`).then((r) => r.chats).catch(() => []);
    const saved = savedChat(now, known, message);
    if (saved) return onOpen(saved.id);
    return setText(message);
  }

  return (
    <>
      <section className="rec">
        <div className="rec-title">Preguntale al agente</div>
        <p className="note">Contesta con los datos de {label} de este momento. No cambia nada en la cuenta: si recomienda algo, lo deja en Recomendaciones para aprobar.</p>
        {busy ? (
          <div className="chat-thread">
            <div className="chat-bubble mine">{asking}</div>
            <Thinking />
          </div>
        ) : (
          <>
            <div className="reasons" style={{ marginTop: 10 }}>
              {examples.map((q) => <button key={q} type="button" className="chip" disabled={!canAsk} onClick={() => ask(q)}>{q}</button>)}
            </div>
            <Composer text={text} setText={setText} onSend={ask} disabled={!canAsk} placeholder="Escribí tu consulta…" />
          </>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </section>

      <h2 className="section-title">Conversaciones</h2>
      {chats.error && <p className="error">{chats.error}</p>}
      {chats.data && list.length === 0 && <p className="muted">Todavía no hay consultas.</p>}
      {list.map((c) => (
        <button key={c.id} type="button" className="chat-row" onClick={() => onOpen(c.id)}>
          <span>{c.title || 'Consulta'}</span>
          <span className="note">{c.answering ? 'El agente está contestando…' : `${fmtRelative(c.updated_at)} · ${c.message_count === 1 ? '1 mensaje' : `${c.message_count} mensajes`}`}</span>
        </button>
      ))}
    </>
  );
}

function Thread({ api, base, id, canAsk, onBack, onGoToRecommendations, onChange }) {
  const url = `${base}/chats/${id}`;
  const [posted, setPosted] = useState(null);
  const [text, setText] = useState('');
  const [asking, setAsking] = useState(null);
  const [fast, setFast] = useState(false);
  const { busy, error, run, setError } = useAction();
  // Mientras contesta (también si se recargó la página) la charla se vuelve a pedir cada 3 s
  const polled = usePolling(() => api.get(url).then((t) => {
    setFast(t.answering);
    return t;
  }), [api, url], fast ? 3000 : 60_000);
  const thread = latestThread(polled.data, posted);
  const messages = thread?.messages || [];
  const state = threadState({ messages, answering: thread?.answering, sending: busy === 'ask' });
  const gone = GONE.test(polled.error || '');
  const end = useRef(null);

  useEffect(() => { if (gone) onBack(); }, [gone]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { end.current?.scrollIntoView({ block: 'nearest' }); }, [messages.length, state]);

  async function send(path, body) {
    const res = await run('ask', () => api.post(`${url}/${path}`, body));
    if (res) {
      setPosted(res);
      onChange?.();
    }
    return res;
  }
  async function ask(message) {
    setAsking(message);
    setText('');
    if (!await send('messages', { message })) {
      const now = await api.get(url).catch(() => null);
      if (!wasSaved(now, message)) setText(message);
      polled.reload();
    }
    setAsking(null);
  }
  async function retry() {
    if (!await send('reply')) polled.reload();
  }
  async function remove() {
    if (await run('delete', () => api.del(url))) onBack();
  }
  // La consulta recién enviada se ve enseguida, hasta que vuelve guardada del servidor
  const pending = asking && !wasSaved(thread, asking) ? asking : null;

  return (
    <section className="rec">
      <div className="rec-head" style={{ justifyContent: 'space-between' }}>
        <button type="button" className="chip" onClick={onBack}>← Conversaciones</button>
        <span className="chat-actions">
          <ConfirmButton className="chip" label="Borrar" confirmLabel="Sí, borrar" disabled={!!busy || state === 'answering'} onConfirm={remove} />
        </span>
      </div>
      {!thread && !polled.error && <p className="muted">Cargando…</p>}
      {polled.error && !gone && <p className="error">{polled.error}</p>}
      <div className="chat-thread" aria-live="polite">
        {messages.map((m) => (m.role === 'user'
          ? <div key={m.id} className="chat-bubble mine">{m.content}<span className="note">{fmtRelative(m.created_at)}</span></div>
          : (
            <div key={m.id} className="chat-bubble">
              <Report text={m.content} />
              {m.actions.length > 0 && (
                <div className="chat-actions">
                  {m.actions.map((a, i) => <span key={a.id ?? i} className="badge">{ACTION[a.type] ?? a.type}: {a.title}</span>)}
                  {m.actions.some((a) => a.type === 'recommendation') && (
                    <button type="button" className="chip" onClick={onGoToRecommendations}>Ver en Recomendaciones</button>
                  )}
                </div>
              )}
              <span className="note">Agente · {fmtRelative(m.created_at)}</span>
            </div>
          )))}
        {pending && <div className="chat-bubble mine">{pending}</div>}
        {state === 'answering' && <Thinking />}
        {state === 'failed' && (
          <div className="banner error">
            No pude contestar esta consulta.{' '}
            <button type="button" className="chip" disabled={!canAsk} onClick={() => { setError(null); retry(); }}>Reintentar</button>
          </div>
        )}
        <div ref={end} />
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <Composer text={text} setText={setText} onSend={ask} disabled={!canAsk || !thread || state !== 'idle'} placeholder="Seguí la charla…" />
    </section>
  );
}
