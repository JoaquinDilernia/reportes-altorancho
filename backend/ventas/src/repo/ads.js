export const httpError = (status, msg) => Object.assign(new Error(msg), { status });
const notFound = (msg) => httpError(404, msg);
const conflict = (msg) => httpError(409, msg);

const MEDIA_COLS = `
  (SELECT row_to_json(m) FROM ad_creative_media m WHERE m.creative_id = c.id AND m.slot = 'feed') AS feed,
  (SELECT row_to_json(m) FROM ad_creative_media m WHERE m.creative_id = c.id AND m.slot = 'story') AS story,
  (SELECT row_to_json(m) FROM ad_creative_media m WHERE m.creative_id = c.id AND m.slot = 'landscape') AS landscape,
  (SELECT row_to_json(m) FROM ad_creative_media m WHERE m.creative_id = c.id AND m.slot = 'square') AS square,
  (SELECT row_to_json(m) FROM ad_creative_media m WHERE m.creative_id = c.id AND m.slot = 'portrait') AS portrait`;

// Todo lo que lee o escribe se limita a la plataforma del repo ('meta' | 'google')
export function createAdsRepo(db, { platform = 'meta' } = {}) {
  const one = async (sql, params, msg) => {
    const { rows } = await db.query(sql, params);
    if (!rows[0] && msg) throw notFound(msg);
    return rows[0];
  };

  return {
    platform,
    getSettings: () => one(
      `SELECT agent_enabled, autonomous, auto_pause_min_spend_ars, auto_pause_days, purchase_action, monthly_cap_ars, business_notes, updated_at
       FROM ad_settings WHERE platform = $1`,
      [platform],
    ),
    // Devuelve los ajustes y los campos que cambiaron de verdad; cada cambio queda en la bitácora
    async updateSettings(patch) {
      const before = await this.getSettings();
      const cols = Object.keys(patch);
      if (!cols.length) return { settings: before, changed: [] };
      const set = cols.map((c, i) => `${c} = $${i + 2}`).join(', ');
      await db.query(`UPDATE ad_settings SET ${set}, updated_at = now() WHERE platform = $1`, [platform, ...Object.values(patch)]);
      const changed = cols.filter((c) => before[c] !== patch[c]);
      for (const field of changed) {
        await db.query(
          'INSERT INTO ad_settings_log (platform, field, old_value, new_value) VALUES ($1, $2, $3, $4)',
          [platform, field, JSON.stringify(before[field] ?? null), JSON.stringify(patch[field] ?? null)],
        );
      }
      return { settings: await this.getSettings(), changed };
    },
    async listSettingsLog(limit = 50) {
      const { rows } = await db.query('SELECT * FROM ad_settings_log WHERE platform = $1 ORDER BY changed_at DESC LIMIT $2', [platform, limit]);
      return rows;
    },
    addBaseline: ({ reason, data }) => one(
      'INSERT INTO ad_baselines (platform, reason, data) VALUES ($1, $2, $3) RETURNING *', [platform, reason, JSON.stringify(data ?? {})],
    ),
    lastBaseline: () => one('SELECT * FROM ad_baselines WHERE platform = $1 ORDER BY taken_at DESC LIMIT 1', [platform]),

    startRun: (kind) => one('INSERT INTO ad_runs (kind, platform) VALUES ($1, $2) RETURNING *', [kind, platform]),
    finishRun: (id, { status, report = '', error = null, inputTokens = 0, outputTokens = 0 }) => one(
      `UPDATE ad_runs SET status = $2, report = $3, error = $4, input_tokens = $5, output_tokens = $6, finished_at = now()
        WHERE id = $1 AND platform = $7 RETURNING *`,
      [id, status, report, error, inputTokens, outputTokens, platform],
    ),
    runningRun: () => one(
      "SELECT * FROM ad_runs WHERE platform = $1 AND status = 'running' AND started_at > now() - interval '30 minutes' ORDER BY started_at DESC LIMIT 1",
      [platform],
    ),
    // Para el cupo de Analizar: alcanza con el último día y las 2 horas entre corridas
    async recentManualRuns() {
      const { rows } = await db.query(
        `SELECT status, input_tokens, started_at, finished_at FROM ad_runs
          WHERE platform = $1 AND kind = 'manual' AND started_at > now() - interval '26 hours'`,
        [platform],
      );
      return rows;
    },
    // Corridas que quedaron 'running' por un reinicio del servidor
    markStaleRuns: () => db.query(
      "UPDATE ad_runs SET status = 'failed', error = 'El servidor se reinició durante el análisis.', finished_at = now() WHERE status = 'running' AND platform = $1",
      [platform],
    ),
    async listRuns(limit = 10) {
      const { rows } = await db.query('SELECT * FROM ad_runs WHERE platform = $2 ORDER BY started_at DESC LIMIT $1', [limit, platform]);
      return rows;
    },

    addDecision: (d) => one(
      `INSERT INTO ad_decisions (run_id, tool, input, title, reason, expected_impact, status, result, error, platform, chat_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [d.runId ?? null, d.tool, d.input ?? {}, d.title ?? '', d.reason ?? '', d.expectedImpact ?? '', d.status, d.result ?? null, d.error ?? null, platform, d.chatId ?? null],
    ),
    getDecision: (id) => one('SELECT * FROM ad_decisions WHERE id = $1 AND platform = $2', [id, platform], 'No existe esa recomendación.'),
    async listDecisions({ status, limit = 50 } = {}) {
      const { rows } = await db.query(
        // Sin estado: todas menos las archivadas (no son historia para el agente ni para el panel)
        "SELECT * FROM ad_decisions WHERE platform = $3 AND ($1::text IS NULL AND status <> 'archived' OR status = $1) ORDER BY created_at DESC LIMIT $2",
        [status ?? null, limit, platform],
      );
      return rows;
    },
    // Empezar de cero: archiva lo pendiente y descarta las preguntas abiertas. Lo aprendido queda.
    async archiveBacklog() {
      return db.tx(async (t) => {
        const d = await t.query("UPDATE ad_decisions SET status = 'archived', decided_at = now() WHERE status = 'pending' AND platform = $1", [platform]);
        const q = await t.query("UPDATE ad_questions SET status = 'dismissed' WHERE status = 'open' AND platform = $1", [platform]);
        return { decisions: d.rowCount ?? d.affectedRows ?? 0, questions: q.rowCount ?? q.affectedRows ?? 0 };
      });
    },
    countPending: async () => (await one("SELECT count(*)::int AS n FROM ad_decisions WHERE status = 'pending' AND platform = $1", [platform])).n,
    // Marca la decisión como tomada solo si seguía pendiente (evita doble aprobación)
    async claimPending(id, status) {
      const { rows } = await db.query(
        "UPDATE ad_decisions SET status = $2, decided_at = now() WHERE id = $1 AND status = 'pending' AND platform = $3 RETURNING *",
        [id, status, platform],
      );
      if (!rows[0]) {
        await this.getDecision(id);
        throw conflict('Esta recomendación ya fue resuelta.');
      }
      return rows[0];
    },
    setDecisionResult: (id, { status, result = null, error = null }) => one(
      'UPDATE ad_decisions SET status = $2, result = $3, error = $4 WHERE id = $1 AND platform = $5 RETURNING *', [id, status, result, error, platform],
    ),
    // La plataforma no la dejó ejecutar todavía (límite de llamadas): vuelve a esperar aprobación
    releaseDecision: (id) => one(
      "UPDATE ad_decisions SET status = 'pending', decided_at = NULL WHERE id = $1 AND platform = $2 RETURNING *", [id, platform],
    ),
    recordOutcome: (id, outcome) => one(
      'UPDATE ad_decisions SET outcome = $2 WHERE id = $1 AND platform = $3 RETURNING id', [id, outcome, platform], 'No existe esa decisión.',
    ),
    async executedWithoutOutcome(olderThanHours = 48) {
      const { rows } = await db.query(
        `SELECT id, tool, input, title, reason, created_at, decided_at FROM ad_decisions
         WHERE platform = $2 AND status = 'executed' AND outcome IS NULL AND coalesce(decided_at, created_at) < now() - make_interval(hours => $1)
         ORDER BY created_at LIMIT 20`,
        [olderThanHours, platform],
      );
      return rows;
    },

    // headlines/long_headline/descriptions/youtube_url son de Google (headlines y descriptions van como JSON)
    createCreative: (c) => one(
      `INSERT INTO ad_creatives (name, copy, headline, link, notes, platform, headlines, long_headline, descriptions, youtube_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [c.name, c.copy, c.headline ?? '', c.link, c.notes ?? '', platform, c.headlines ?? '[]', c.long_headline ?? '', c.descriptions ?? '[]', c.youtube_url ?? null],
    ),
    getCreative: (id) => one(
      `SELECT c.*, ${MEDIA_COLS} FROM ad_creatives c WHERE c.id = $1 AND c.platform = $2`, [id, platform], 'No existe esa pieza.',
    ),
    async updateCreative(id, patch) {
      const cols = Object.keys(patch);
      if (!cols.length) return this.getCreative(id);
      const set = cols.map((c, i) => `${c} = $${i + 3}`).join(', ');
      await one(`UPDATE ad_creatives SET ${set} WHERE id = $1 AND platform = $2 RETURNING id`, [id, platform, ...Object.values(patch)], 'No existe esa pieza.');
      return this.getCreative(id);
    },
    // La pieza se reclama antes de tocar Meta: un segundo "Publicar" a la vez recibe 409
    async claimCreative(id) {
      const { rows } = await db.query(
        "UPDATE ad_creatives SET status = 'publishing', publish_error = NULL WHERE id = $1 AND status = 'unused' AND platform = $2 RETURNING id", [id, platform],
      );
      if (rows[0]) return this.getCreative(id);
      const c = await this.getCreative(id);
      if (c.status === 'used') throw conflict(`La pieza "${c.name}" ya se publicó (anuncio ${c.meta_ad_id}).`);
      if (c.status === 'publishing') throw conflict(`La pieza "${c.name}" se está publicando. Esperá a que termine.`);
      throw conflict(`La pieza "${c.name}" está archivada.`);
    },
    releaseCreative: (id, error = null) => db.query(
      "UPDATE ad_creatives SET status = 'unused', publish_error = $3 WHERE id = $1 AND status = 'publishing' AND platform = $2", [id, platform, error],
    ),
    // Al arrancar: lo que quedó publicándose se cortó con el reinicio, y no se sabe si el anuncio llegó a crearse
    releaseStuckCreatives: () => db.query(
      "UPDATE ad_creatives SET status = 'unused', publish_error = $2 WHERE status = 'publishing' AND platform = $1",
      [platform, 'El servidor se reinició mientras se publicaba. Antes de volver a publicarla, fijate en la plataforma si el anuncio quedó creado.'],
    ),
    markCreativeUsed: (id, adId, adsetId) => one(
      "UPDATE ad_creatives SET status = 'used', meta_ad_id = $2, meta_adset_id = $3, used_at = now() WHERE id = $1 AND platform = $4 RETURNING *",
      [id, adId, adsetId, platform],
    ),
    async listCreatives({ status } = {}) {
      const { rows } = await db.query(
        `SELECT c.*, ${MEDIA_COLS} FROM ad_creatives c WHERE c.platform = $2 AND ($1::text IS NULL OR c.status = $1) ORDER BY c.created_at DESC`,
        [status ?? null, platform],
      );
      return rows;
    },
    // Una pieza tiene a lo sumo un archivo por ubicación: subir otro lo reemplaza
    setMedia: (creativeId, slot, m) => one(
      `INSERT INTO ad_creative_media (creative_id, slot, kind, image_hash, image_url, video_id, thumbnail_url, original_name, asset_name)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (creative_id, slot) DO UPDATE SET kind = EXCLUDED.kind, image_hash = EXCLUDED.image_hash, image_url = EXCLUDED.image_url,
         video_id = EXCLUDED.video_id, thumbnail_url = EXCLUDED.thumbnail_url, original_name = EXCLUDED.original_name,
         asset_name = EXCLUDED.asset_name, created_at = now()
       RETURNING *`,
      [creativeId, slot, m.kind, m.imageHash ?? null, m.imageUrl ?? null, m.videoId ?? null, m.thumbnailUrl ?? null, m.originalName ?? '', m.assetName ?? null],
    ),
    removeMedia: (creativeId, slot) => db.query('DELETE FROM ad_creative_media WHERE creative_id = $1 AND slot = $2', [creativeId, slot]),
    setThumbnail: (creativeId, slot, url) => db.query(
      'UPDATE ad_creative_media SET thumbnail_url = $3 WHERE creative_id = $1 AND slot = $2', [creativeId, slot, url],
    ),

    addRequest: (r) => one(
      'INSERT INTO ad_creative_requests (concept, style_notes, reason, platform) VALUES ($1, $2, $3, $4) RETURNING *',
      [r.concept, r.styleNotes ?? '', r.reason ?? '', platform],
    ),
    async listRequests({ status = 'open' } = {}) {
      const { rows } = await db.query(
        'SELECT * FROM ad_creative_requests WHERE status = $1 AND platform = $2 ORDER BY created_at DESC LIMIT 50', [status, platform],
      );
      return rows;
    },
    closeRequest: (id) => one(
      "UPDATE ad_creative_requests SET status = 'done', closed_at = now() WHERE id = $1 AND platform = $2 RETURNING *", [id, platform], 'No existe ese pedido.',
    ),

    async upsertLearning({ learning_id: id, text, evidence, status = 'active' }) {
      if (id) {
        return one('UPDATE ad_learnings SET text = $2, evidence = $3, status = $4, updated_at = now() WHERE id = $1 AND platform = $5 RETURNING *',
          [id, text, evidence ?? '', status, platform], 'No existe ese aprendizaje.');
      }
      return one('INSERT INTO ad_learnings (text, evidence, status, platform) VALUES ($1, $2, $3, $4) RETURNING *', [text, evidence ?? '', status, platform]);
    },
    async listLearnings({ activeOnly = false } = {}) {
      const { rows } = await db.query(
        `SELECT * FROM ad_learnings WHERE platform = $2 AND ($1::boolean = false OR status = 'active') ORDER BY updated_at DESC LIMIT 100`, [activeOnly, platform],
      );
      return rows;
    },
    async deleteLearning(id) {
      const { rowCount } = await db.query('DELETE FROM ad_learnings WHERE id = $1 AND platform = $2', [id, platform]);
      if (!rowCount) throw notFound('No existe ese aprendizaje.');
    },

    // quick_answers es jsonb: el array va serializado (pg mandaría un array de Postgres)
    addQuestion: (q) => one(
      'INSERT INTO ad_questions (run_id, question, why, quick_answers, platform) VALUES ($1, $2, $3, $4, $5) RETURNING *',
      [q.runId ?? null, q.question, q.why ?? '', JSON.stringify(q.quickAnswers ?? []), platform],
    ),
    getQuestion: (id) => one('SELECT * FROM ad_questions WHERE id = $1 AND platform = $2', [id, platform], 'No existe esa pregunta.'),
    async listQuestions({ status = 'open', limit = 30 } = {}) {
      const { rows } = await db.query(
        'SELECT * FROM ad_questions WHERE status = $1 AND platform = $3 ORDER BY coalesce(answered_at, created_at) DESC LIMIT $2',
        [status, limit, platform],
      );
      return rows;
    },
    countOpenQuestions: async () => (await one("SELECT count(*)::int AS n FROM ad_questions WHERE status = 'open' AND platform = $1", [platform])).n,
    // Solo si sigue abierta: evita responder dos veces la misma
    async answerQuestion(id, answer) {
      const { rows } = await db.query(
        "UPDATE ad_questions SET status = 'answered', answer = $2, answered_at = now() WHERE id = $1 AND status = 'open' AND platform = $3 RETURNING id",
        [id, answer, platform],
      );
      if (!rows[0]) {
        await this.getQuestion(id);
        throw conflict('Esta pregunta ya fue respondida o descartada.');
      }
      return this.getQuestion(id);
    },
    async dismissQuestion(id) {
      const { rows } = await db.query(
        "UPDATE ad_questions SET status = 'dismissed' WHERE id = $1 AND status = 'open' AND platform = $2 RETURNING id", [id, platform],
      );
      if (!rows[0]) {
        await this.getQuestion(id);
        throw conflict('Esta pregunta ya fue respondida o descartada.');
      }
      return this.getQuestion(id);
    },
    // Respondidas desde que ARRANCÓ la última corrida terminada: lo que se contestó durante esa corrida no lo vio
    async answeredSinceLastRun() {
      const { rows } = await db.query(
        `SELECT question, answer, answered_at FROM ad_questions
         WHERE platform = $1 AND status = 'answered'
           AND answered_at > coalesce((SELECT max(started_at) FROM ad_runs WHERE status = 'done' AND platform = $1), '-infinity'::timestamptz)
         ORDER BY answered_at LIMIT 20`,
        [platform],
      );
      return rows;
    },

    // Consultas del equipo al agente
    createChat: (title) => one('INSERT INTO ad_chats (title, platform) VALUES ($1, $2) RETURNING *', [title, platform]),
    getChat: (id) => one('SELECT * FROM ad_chats WHERE id = $1 AND platform = $2', [id, platform], 'No existe esa conversación.'),
    async listChats(limit = 30) {
      const { rows } = await db.query(
        `SELECT c.*, (SELECT count(*)::int FROM ad_chat_messages m WHERE m.chat_id = c.id) AS message_count
         FROM ad_chats c WHERE c.platform = $2 ORDER BY c.updated_at DESC LIMIT $1`,
        [limit, platform],
      );
      return rows;
    },
    deleteChat: (id) => one('DELETE FROM ad_chats WHERE id = $1 AND platform = $2 RETURNING id', [id, platform], 'No existe esa conversación.'),
    // actions es jsonb: el array va serializado
    async addChatMessage({ chatId, role, content, actions = [] }) {
      const msg = await one(
        'INSERT INTO ad_chat_messages (chat_id, role, content, actions) VALUES ($1, $2, $3, $4) RETURNING *',
        [chatId, role, content, JSON.stringify(actions)],
      );
      await db.query('UPDATE ad_chats SET updated_at = now() WHERE id = $1', [chatId]);
      return msg;
    },
    async listChatMessages(chatId) {
      const { rows } = await db.query('SELECT * FROM ad_chat_messages WHERE chat_id = $1 ORDER BY id', [chatId]);
      return rows;
    },
    // Lo que el equipo escribió desde que ARRANCÓ la última corrida terminada (igual que las respuestas)
    async chatSinceLastRun() {
      const { rows } = await db.query(
        `SELECT m.content, m.created_at, c.title AS chat
         FROM ad_chat_messages m JOIN ad_chats c ON c.id = m.chat_id
         WHERE m.role = 'user' AND c.platform = $1
           AND m.created_at > coalesce((SELECT max(started_at) FROM ad_runs WHERE status = 'done' AND platform = $1), '-infinity'::timestamptz)
         ORDER BY m.id DESC LIMIT 40`,
        [platform],
      );
      return rows.reverse();
    },

    // Reserva antes de llamar a Meta: si el post ya está (o se está promocionando) en ese conjunto, 409
    async reserveIgPromotion(p) {
      const { rows } = await db.query(
        `INSERT INTO ad_ig_promotions (ig_media_id, permalink, meta_adset_id, adset_name)
         VALUES ($1, $2, $3, $4) ON CONFLICT (ig_media_id, meta_adset_id) DO NOTHING RETURNING *`,
        [p.igMediaId, p.permalink ?? '', p.adsetId, p.adsetName ?? ''],
      );
      if (!rows[0]) throw conflict('Ese post ya está promocionado en ese conjunto.');
      return rows[0];
    },
    completeIgPromotion: (id, adId) => one('UPDATE ad_ig_promotions SET meta_ad_id = $2 WHERE id = $1 RETURNING *', [id, adId]),
    releaseIgPromotion: (id) => db.query('DELETE FROM ad_ig_promotions WHERE id = $1 AND meta_ad_id IS NULL', [id]),
    async listIgPromotions() {
      const { rows } = await db.query('SELECT * FROM ad_ig_promotions WHERE meta_ad_id IS NOT NULL ORDER BY created_at DESC LIMIT 500');
      return rows;
    },
  };
}
