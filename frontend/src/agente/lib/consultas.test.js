import { describe, it, expect } from 'vitest';
import { latestThread, savedChat, threadState, wasSaved } from './consultas.js';

const u = (content) => ({ role: 'user', content });
const a = (content) => ({ role: 'assistant', content });

describe('estado de la conversación', () => {
  it('contestando si se está enviando o si el servidor sigue con la respuesta', () => {
    expect(threadState({ messages: [u('Hola')], answering: true, sending: false })).toBe('answering');
    expect(threadState({ messages: [u('Hola'), a('Buenas')], answering: false, sending: true })).toBe('answering');
  });
  it('falló si la última consulta quedó sin respuesta', () => {
    expect(threadState({ messages: [u('Hola')], answering: false, sending: false })).toBe('failed');
  });
  it('lista para escribir si está contestada o vacía', () => {
    expect(threadState({ messages: [u('Hola'), a('Buenas')], answering: false, sending: false })).toBe('idle');
    expect(threadState({ messages: [], answering: false, sending: false })).toBe('idle');
  });
});

describe('la charla más nueva', () => {
  it('la respuesta recién llegada le gana a una lectura vieja, y una lectura con más mensajes a la respuesta', () => {
    const polled = { messages: [u('Hola')], answering: true };
    const posted = { messages: [u('Hola'), a('Buenas')], answering: false };
    expect(latestThread(polled, posted)).toBe(posted);
    expect(latestThread({ messages: [...posted.messages, u('¿Y ayer?')], answering: true }, posted).messages).toHaveLength(3);
    expect(latestThread(null, null)).toBeNull();
    expect(latestThread(polled, null)).toBe(polled);
  });
});

describe('después de un error al enviar', () => {
  it('sabe si la consulta quedó guardada (se reintenta) o no (se devuelve el texto)', () => {
    expect(wasSaved({ messages: [u('Hola'), a('Buenas'), u('¿Y ayer?')] }, '¿Y ayer?')).toBe(true);
    expect(wasSaved({ messages: [u('Hola'), a('Buenas'), u('¿Y ayer?'), a('Bien')] }, '¿Y ayer?')).toBe(true);
    expect(wasSaved({ messages: [u('Hola'), a('Buenas')] }, '¿Y ayer?')).toBe(false);
    expect(wasSaved(null, 'Hola')).toBe(false);
  });
  it('encuentra la conversación nueva por su título, sin confundirla con una anterior', () => {
    const before = new Set(['1']);
    const chats = [{ id: '2', title: '¿Cómo venimos?' }, { id: '1', title: '¿Cómo venimos?' }];
    expect(savedChat(chats, before, '¿Cómo   venimos?')?.id).toBe('2');
    expect(savedChat([chats[1]], before, '¿Cómo venimos?')).toBeUndefined();
  });
});
