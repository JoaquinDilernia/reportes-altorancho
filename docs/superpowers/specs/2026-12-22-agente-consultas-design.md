# Consultas: chat con los agentes de Meta y Google

Aprobado por Joaquín el 2026-12-22.

## Para qué
Que el equipo le pregunte al agente de pauta con los datos de la cuenta, como en el panel de Uniformar
(`DEV-PERSONAL/BOTS/uniformar`, `backend/src/ads/chat.js`, `routes/chats.js`, `frontend/src/pages/ads/Chat.jsx`).

## Enfoques
1. **Portar el chat de Uniformar (elegido):** el módulo `backend/ventas` ya comparte agentes, herramientas y repo.
2. Ampliar el chat flotante de los reportes: no conoce la cuenta en detalle, no deja recomendaciones, pierde la charla al recargar.
3. Usar el backend de Uniformar: mezcla dos clientes.

## Qué hace
- Pestaña "Consultas" en Agente Meta y Agente Google: ejemplos, conversaciones guardadas, repreguntas. Separadas por plataforma.
- El chat nunca ejecuta nada en Meta ni Google, ni con la pausa automática prendida: todo cambio queda pendiente en
  Recomendaciones, marcado "Desde Consultas".
- Puede guardar aprendizajes y pedir piezas. No usa `ask_team` ni `record_outcome`.
- El análisis diario lee lo que el equipo escribió desde la última corrida.
- Consulta de solo lectura por rango de fechas, para períodos fuera de la foto actual (por ejemplo, Black).
- Si falla la respuesta, la consulta queda guardada y se puede reintentar.

## Límites
- Contraseña compartida: no hay autor por mensaje y cualquiera puede borrar conversaciones.
- Migración solo aditiva. La base es la de producción: no se corre nada local contra ella (tests con PGlite).
- El push a `main` despliega el backend; el frontend lo sube Joaquín.

## Fuera de alcance
Otras mejoras de los agentes, respuesta en streaming, cambios al chat flotante de los reportes.

## A criterio de quien lo construye
Forma de la herramienta de fechas, textos de ejemplo, estilos dentro de `agente.css`.
