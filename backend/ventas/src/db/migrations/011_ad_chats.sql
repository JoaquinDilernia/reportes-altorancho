-- Consultas al agente de pauta desde el panel: conversaciones del equipo con el agente de cada plataforma.
-- El chat no ejecuta nada: lo que propone queda como recomendación pendiente (ad_decisions.chat_id).
CREATE TABLE ad_chats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  platform text NOT NULL DEFAULT 'meta' CHECK (platform IN ('meta','google')),
  title text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ad_chats_recent ON ad_chats (platform, updated_at DESC);

CREATE TABLE ad_chat_messages (
  -- Correlativo: es el orden de la charla
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chat_id uuid NOT NULL REFERENCES ad_chats(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user','assistant')),
  content text NOT NULL,
  -- Lo que hizo el agente al contestar: [{ type: 'recommendation' | 'learning' | 'request', id, title }]
  actions jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ad_chat_messages_chat ON ad_chat_messages (chat_id, id);

ALTER TABLE ad_decisions ADD COLUMN chat_id uuid REFERENCES ad_chats(id) ON DELETE SET NULL;
