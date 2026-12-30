-- Recibos assinados devolvidos pelos funcionários (foto ou PDF), anexados a um recibo de lote pago.
-- Fica em tabela própria para não mexer no lote pago, que é bloqueado. Só aceita inclusão:
-- um envio novo para o mesmo recibo passa a valer e o anterior fica guardado como substituído.
CREATE TABLE IF NOT EXISTS tarefas_pagamentos_assinados (
  id INTEGER PRIMARY KEY,
  lote_id INTEGER NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  pessoa_id INTEGER NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('image/jpeg', 'image/png', 'application/pdf')),
  tamanho INTEGER NOT NULL CHECK (tamanho > 0 AND tamanho <= 1048576),
  arquivo_base64 TEXT NOT NULL,
  enviado_por TEXT NOT NULL,
  enviado_em INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tarefas_pagamentos_assinados_recibo ON tarefas_pagamentos_assinados (lote_id, seq);

CREATE TRIGGER IF NOT EXISTS tarefas_pagamentos_assinados_sem_alteracao
BEFORE UPDATE ON tarefas_pagamentos_assinados
BEGIN SELECT RAISE(ABORT, 'Recibo assinado não pode ser alterado'); END;

CREATE TRIGGER IF NOT EXISTS tarefas_pagamentos_assinados_sem_exclusao
BEFORE DELETE ON tarefas_pagamentos_assinados
BEGIN SELECT RAISE(ABORT, 'Recibo assinado não pode ser excluído'); END;
