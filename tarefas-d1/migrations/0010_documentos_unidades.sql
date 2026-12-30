-- Documentos das unidades (alvará, licença sanitária, AVCB, cartão CNPJ...). O arquivo fica dividido
-- em partes de até 512 KB em outra tabela, para caber no limite de tamanho de um valor do D1 e do Turso,
-- e a lista de documentos não carrega o conteúdo. "completo" só vira 1 depois de gravadas todas as partes.
CREATE TABLE IF NOT EXISTS tarefas_documentos (
  id INTEGER PRIMARY KEY,
  unidade TEXT NOT NULL,
  titulo TEXT NOT NULL,
  categoria TEXT NOT NULL,
  validade TEXT CHECK (validade IS NULL OR validade GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  restrito INTEGER NOT NULL DEFAULT 0 CHECK (restrito IN (0, 1)),
  nome_arquivo TEXT NOT NULL,
  tipo TEXT NOT NULL CHECK (tipo IN ('image/jpeg', 'image/png', 'application/pdf')),
  tamanho INTEGER NOT NULL CHECK (tamanho > 0),
  partes INTEGER NOT NULL CHECK (partes > 0),
  completo INTEGER NOT NULL DEFAULT 0 CHECK (completo IN (0, 1)),
  substitui INTEGER,
  enviado_por TEXT NOT NULL,
  enviado_em INTEGER NOT NULL,
  atualizado_por TEXT NOT NULL,
  atualizado_em INTEGER NOT NULL,
  arquivado_por TEXT,
  arquivado_em INTEGER
);
CREATE INDEX IF NOT EXISTS tarefas_documentos_unidade ON tarefas_documentos (unidade, arquivado_em);

CREATE TABLE IF NOT EXISTS tarefas_documentos_partes (
  documento_id INTEGER NOT NULL,
  parte INTEGER NOT NULL CHECK (parte >= 0),
  dados_base64 TEXT NOT NULL,
  PRIMARY KEY (documento_id, parte)
);

-- O conteúdo de um documento não muda nem some: uma versão nova é outro documento, e a anterior é arquivada.
CREATE TRIGGER IF NOT EXISTS tarefas_documentos_partes_sem_alteracao
BEFORE UPDATE ON tarefas_documentos_partes
BEGIN SELECT RAISE(ABORT, 'Arquivo de documento não pode ser alterado'); END;

CREATE TRIGGER IF NOT EXISTS tarefas_documentos_partes_sem_exclusao
BEFORE DELETE ON tarefas_documentos_partes
BEGIN SELECT RAISE(ABORT, 'Arquivo de documento não pode ser excluído'); END;

CREATE TRIGGER IF NOT EXISTS tarefas_documentos_sem_exclusao
BEFORE DELETE ON tarefas_documentos
BEGIN SELECT RAISE(ABORT, 'Documento não pode ser excluído. Arquive-o.'); END;
