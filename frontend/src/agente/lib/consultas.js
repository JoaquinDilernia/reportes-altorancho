// Lógica de la pantalla de Consultas, sin React

export function threadState({ messages, answering, sending }) {
  if (sending || answering) return 'answering';
  return messages.at(-1)?.role === 'user' ? 'failed' : 'idle';
}

// La lectura periódica y la respuesta del envío llegan por separado: vale la que tiene más charla
export function latestThread(polled, posted) {
  if (!posted) return polled;
  return polled && polled.messages.length > posted.messages.length ? polled : posted;
}

// Tras un error al enviar: ¿la consulta llegó a guardarse?
export const wasSaved = (thread, message) => Boolean(thread?.messages.slice(-2).some((m) => m.role === 'user' && m.content === message));

// Mismo título que arma el servidor
const titleOf = (message) => message.replace(/\s+/g, ' ').slice(0, 80);
export const savedChat = (chats, knownIds, message) => chats.find((c) => !knownIds.has(c.id) && c.title === titleOf(message));
