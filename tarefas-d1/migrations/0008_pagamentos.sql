-- Pagamentos com recibo (prêmios, bonificações e outros valores avulsos). Somente o escritório acessa.
-- Cada lote guarda os recibos em JSON, com nome, CPF e dados da unidade copiados no momento da gravação,
-- para que a reimpressão saia igual mesmo que o cadastro mude depois. Assim a gravação é uma única
-- instrução, o que mantém o lote consistente também no Turso (sem transação entre consultas).
CREATE TABLE IF NOT EXISTS tarefas_pagamentos (
  id INTEGER PRIMARY KEY,
  data_recibo TEXT NOT NULL CHECK (data_recibo GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  referente TEXT NOT NULL,
  situacao TEXT NOT NULL CHECK (situacao IN ('rascunho', 'pago')),
  itens TEXT NOT NULL CHECK (json_valid(itens) AND json_type(itens) = 'array'),
  quantidade INTEGER NOT NULL CHECK (quantidade > 0),
  total_centavos INTEGER NOT NULL CHECK (total_centavos > 0),
  versao INTEGER NOT NULL DEFAULT 1,
  criado_por TEXT NOT NULL,
  criado_em INTEGER NOT NULL,
  atualizado_por TEXT NOT NULL,
  atualizado_em INTEGER NOT NULL,
  pago_por TEXT,
  pago_em INTEGER
);
CREATE INDEX IF NOT EXISTS tarefas_pagamentos_data ON tarefas_pagamentos (data_recibo);

-- Depois de marcado como pago, o lote não muda nem é excluído: só pode ser reimpresso.
CREATE TRIGGER IF NOT EXISTS tarefas_pagamentos_pago_sem_alteracao
BEFORE UPDATE ON tarefas_pagamentos WHEN OLD.situacao = 'pago'
BEGIN SELECT RAISE(ABORT, 'Lote pago não pode ser alterado'); END;

CREATE TRIGGER IF NOT EXISTS tarefas_pagamentos_pago_sem_exclusao
BEFORE DELETE ON tarefas_pagamentos WHEN OLD.situacao = 'pago'
BEGIN SELECT RAISE(ABORT, 'Lote pago não pode ser excluído'); END;
