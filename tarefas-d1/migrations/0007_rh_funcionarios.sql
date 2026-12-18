-- Dados de RH ficam fora do registro JSON da rede para nunca serem enviados com o painel geral.
CREATE TABLE IF NOT EXISTS tarefas_rh_funcionarios (
  pessoa_id INTEGER PRIMARY KEY,
  cpf TEXT UNIQUE CHECK (cpf IS NULL OR (length(cpf) = 11 AND cpf NOT GLOB '*[^0-9]*')),
  data_admissao TEXT CHECK (data_admissao IS NULL OR data_admissao GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  atualizado_por TEXT NOT NULL,
  atualizado_em INTEGER NOT NULL
);

-- Históricos: só aceitam inclusão. Uma correção é um novo registro com origem 'correcao'.
-- data_inicio vazia só é aceita no registro 'inicial', que guarda o valor anterior ao histórico.
CREATE TABLE IF NOT EXISTS tarefas_rh_salarios (
  id INTEGER PRIMARY KEY,
  pessoa_id INTEGER NOT NULL,
  valor_centavos INTEGER NOT NULL CHECK (valor_centavos > 0),
  data_inicio TEXT NOT NULL CHECK (data_inicio GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  origem TEXT NOT NULL CHECK (origem IN ('alteracao', 'correcao')),
  motivo TEXT NOT NULL,
  registrado_por TEXT NOT NULL,
  registrado_em INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tarefas_rh_salarios_pessoa ON tarefas_rh_salarios (pessoa_id, data_inicio);

CREATE TABLE IF NOT EXISTS tarefas_rh_cargos (
  id INTEGER PRIMARY KEY,
  pessoa_id INTEGER NOT NULL,
  cargo TEXT NOT NULL,
  data_inicio TEXT CHECK (data_inicio IS NULL OR data_inicio GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  origem TEXT NOT NULL CHECK (origem IN ('inicial', 'cadastro', 'alteracao', 'correcao')),
  motivo TEXT NOT NULL,
  registrado_por TEXT NOT NULL,
  registrado_em INTEGER NOT NULL,
  CHECK (data_inicio IS NOT NULL OR origem = 'inicial')
);
CREATE INDEX IF NOT EXISTS tarefas_rh_cargos_pessoa ON tarefas_rh_cargos (pessoa_id, data_inicio);

CREATE TABLE IF NOT EXISTS tarefas_rh_unidades (
  id INTEGER PRIMARY KEY,
  pessoa_id INTEGER NOT NULL,
  unidade TEXT NOT NULL,
  data_inicio TEXT CHECK (data_inicio IS NULL OR data_inicio GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  origem TEXT NOT NULL CHECK (origem IN ('inicial', 'cadastro', 'alteracao', 'correcao')),
  motivo TEXT NOT NULL,
  registrado_por TEXT NOT NULL,
  registrado_em INTEGER NOT NULL,
  CHECK (data_inicio IS NOT NULL OR origem = 'inicial')
);
CREATE INDEX IF NOT EXISTS tarefas_rh_unidades_pessoa ON tarefas_rh_unidades (pessoa_id, data_inicio);

CREATE TRIGGER IF NOT EXISTS tarefas_rh_salarios_sem_alteracao BEFORE UPDATE ON tarefas_rh_salarios
BEGIN SELECT RAISE(ABORT, 'O historico de salario nao pode ser alterado.'); END;
CREATE TRIGGER IF NOT EXISTS tarefas_rh_salarios_sem_exclusao BEFORE DELETE ON tarefas_rh_salarios
BEGIN SELECT RAISE(ABORT, 'O historico de salario nao pode ser excluido.'); END;
CREATE TRIGGER IF NOT EXISTS tarefas_rh_cargos_sem_alteracao BEFORE UPDATE ON tarefas_rh_cargos
BEGIN SELECT RAISE(ABORT, 'O historico de cargo nao pode ser alterado.'); END;
CREATE TRIGGER IF NOT EXISTS tarefas_rh_cargos_sem_exclusao BEFORE DELETE ON tarefas_rh_cargos
BEGIN SELECT RAISE(ABORT, 'O historico de cargo nao pode ser excluido.'); END;
CREATE TRIGGER IF NOT EXISTS tarefas_rh_unidades_sem_alteracao BEFORE UPDATE ON tarefas_rh_unidades
BEGIN SELECT RAISE(ABORT, 'O historico de unidade nao pode ser alterado.'); END;
CREATE TRIGGER IF NOT EXISTS tarefas_rh_unidades_sem_exclusao BEFORE DELETE ON tarefas_rh_unidades
BEGIN SELECT RAISE(ABORT, 'O historico de unidade nao pode ser excluido.'); END;
