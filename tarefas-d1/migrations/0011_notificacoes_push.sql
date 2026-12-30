-- Notificações push do Chat geral. Cada linha é um aparelho (navegador) que ativou as notificações.
CREATE TABLE IF NOT EXISTS tarefas_push (
  endpoint TEXT PRIMARY KEY,
  email TEXT NOT NULL COLLATE NOCASE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  criado_em INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS tarefas_push_email ON tarefas_push (email);

-- Par de chaves VAPID que identifica o servidor nos serviços de push; criado pelo próprio sistema no primeiro uso.
CREATE TABLE IF NOT EXISTS tarefas_push_chave (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  publica TEXT NOT NULL,
  privada TEXT NOT NULL,
  criada_em INTEGER NOT NULL
);
