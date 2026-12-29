# Mejoras del agente de pauta (diseño)

Aprobado por Joaquín el 2026-12-29. Orden: A → B → C → D → E, cada una se puede publicar sola.

## Por qué
El análisis de Meta falla con "Meta 17: User request limit reached", el equipo no ve el consumo diario en un lugar, la campaña mayorista casi no aparece y cargar piezas es rígido.

## Datos verificados
- La app de Meta tiene `ads_api_access_tier: development_access`: 60 puntos por cuenta con decaimiento de 300 s, bloqueo de 300 s, lectura 1 y escritura 3 (Full Access: 9000 puntos).
- Los reintentos esperaban 75 s en total: menos que el bloqueo. Cada foto de la cuenta son 11 lecturas o más, y panel, corrida y chat arman cada uno la suya; cada aprobación la descartaba.
- Las corridas fallidas del 28 y 29/12 salieron de "Guardar y analizar ahora", no del botón.
- El gasto diario de Meta (desde 2025-06-17) y Google (desde 2024-11-26) ya está en Firestore.
- Mayorista es otra tienda (altomayorista.com). Los 4 anuncios activos de `altorancho_trafico_mayorista_aon` llevan a altorancho.com.
- Pinterest: app "Altorancho Reportes v2" con acceso Trial (lee anuncios). El token configurado da 401 y nunca sincronizó.

## A. Límite de Meta y de Analizar
- Una sola foto compartida entre panel, corrida y chat. Aprobar o pausar actualiza la foto en memoria en vez de volver a pedirla.
- Las tareas de fondo se dosifican por debajo de 60 puntos cada 5 minutos y, si Meta bloquea, esperan lo que dura el bloqueo. Lo que hace una persona no espera: avisa en cuántos minutos probar, y una recomendación aprobada en ese momento vuelve a quedar pendiente.
- Si Meta informa un nivel superior, la dosificación se apaga sola.
- Analizar: uno cada 2 horas y 3 por día (hora argentina) por plataforma. Incluye "Guardar y analizar ahora". El diario no cuenta. Una corrida que falló sin gastar IA no cuenta, pero pide 5 minutos.

## B. Mayorista
Bloque propio en el Resumen (gasto, visitas, costo por visita, CTR, contra la semana anterior), sección fija en el informe, criterio propio (tráfico, otra tienda, comercios/decoradores/arquitectos) y aviso si un anuncio mayorista lleva a la minorista. Conectar la tienda mayorista queda para después.

## C. Consumos
Pestaña con Meta, Google y total por día y acumulado del mes, leída de Firestore. Actualización extra 8:00 (Meta) y 8:15 (Google).

## D. Piezas
Como en turnos-yoga: editar después de guardar, cambiar feed/historia por separado, aviso de proporción, motivo si falló la publicación y "que el agente decida dónde va". Sigue la publicación manual.

## E. Pinterest
Primero consumo diario, después un agente que solo recomienda (Trial es de lectura). El token lo genera y carga Joaquín.

## Enfoques considerados
- Solo reintentar más tiempo: no evita el bloqueo y hace esperar a la gente. Descartado.
- Solo pedir Full Access: depende de Meta y no baja el consumo. Se recomienda además.
- Compartir la foto + dosificar + límite de uso: elegido.
