import { normalize, nextId, localDay, isDay, cleanCpf } from "./public/model.mjs";
import { personPayments, personIdsWithPayments } from "./pagamentos.mjs";

// Históricos de RH. Unidade e cargo também ficam no cadastro da rede (valor vigente),
// porque tarefas e escalas usam esses campos. O salário fica só no histórico.
const HISTORY = {
  unidade: { table: "tarefas_rh_unidades", column: "unidade", field: "unitId" },
  cargo: { table: "tarefas_rh_cargos", column: "cargo", field: "jobTitle" },
  salario: { table: "tarefas_rh_salarios", column: "valor_centavos" }
};
const TRACKED = ["unidade", "cargo"];
const MAX_SALARY_CENTS = 100_000_000;
const BASIC_FIELDS = ["name", "email", "departmentId", "role", "preferredShiftId", "employmentStatus"];
const valueOf = (person, kind) => String(person?.[HISTORY[kind].field] ?? "").trim();

async function insertRows(db, kind, rows, email, now) {
  const { table, column } = HISTORY[kind];
  // Uma única instrução por lote, com os registros em JSON, para respeitar o limite de consultas do D1.
  for (let start = 0; start < rows.length; start += 500) {
    await db.prepare(
      `INSERT INTO ${table} (pessoa_id, ${column}, data_inicio, origem, motivo, registrado_por, registrado_em)
       SELECT json_extract(value, '$.p'), json_extract(value, '$.v'), json_extract(value, '$.d'),
              json_extract(value, '$.o'), json_extract(value, '$.m'), ?, ?
       FROM json_each(?)`
    ).bind(email, now, JSON.stringify(rows.slice(start, start + 500))).run();
  }
}

async function idsWithHistory(db, kind, ids) {
  if (!ids.length) return new Set();
  const { results } = await db.prepare(
    `SELECT DISTINCT pessoa_id FROM ${HISTORY[kind].table} WHERE pessoa_id IN (SELECT value FROM json_each(?))`
  ).bind(JSON.stringify(ids)).all();
  return new Set(results.map(row => row.pessoa_id));
}

// Registra no histórico as mudanças de unidade e cargo feitas pelo cadastro.
// Quando a pessoa ainda não tem histórico, o valor anterior é guardado como registro "inicial".
export async function recordPeopleChanges(db, before, after, email, day = localDay()) {
  const previous = new Map(before.map(person => [person.id, person]));
  const now = Date.now();
  for (const kind of TRACKED) {
    const changed = after.filter(person => previous.has(person.id)
      ? valueOf(previous.get(person.id), kind) !== valueOf(person, kind)
      : Boolean(valueOf(person, kind)));
    if (!changed.length) continue;
    const known = await idsWithHistory(db, kind, changed.filter(person => previous.has(person.id)).map(person => person.id));
    const rows = [];
    for (const person of changed) {
      const old = previous.get(person.id);
      if (old && !known.has(person.id) && valueOf(old, kind)) {
        rows.push({ p: person.id, v: valueOf(old, kind), d: null, o: "inicial", m: "Valor anterior ao histórico" });
      }
      rows.push({
        p: person.id, v: valueOf(person, kind), d: day,
        o: old ? "alteracao" : "cadastro", m: old ? "Alteração no cadastro" : "Cadastro do funcionário"
      });
    }
    await insertRows(db, kind, rows, email, now);
  }
}

// Funcionários com dados de RH não podem ser excluídos: o histórico precisa ser preservado
// e o código da pessoa não pode ser reaproveitado por outro cadastro.
export async function assertRemovable(db, before, after, HttpError) {
  const kept = new Set(after.map(person => person.id));
  const removed = before.filter(person => !kept.has(person.id));
  if (!removed.length) return;
  const row = await db.prepare(
    `SELECT pessoa_id FROM (
       SELECT pessoa_id FROM tarefas_rh_funcionarios UNION ALL SELECT pessoa_id FROM tarefas_rh_salarios
       UNION ALL SELECT pessoa_id FROM tarefas_rh_cargos UNION ALL SELECT pessoa_id FROM tarefas_rh_unidades
     ) WHERE pessoa_id IN (SELECT value FROM json_each(?)) LIMIT 1`
  ).bind(JSON.stringify(removed.map(person => person.id))).first();
  const paid = row ? null : [...await personIdsWithPayments(db, removed.map(person => person.id))][0];
  const blocked = row?.pessoa_id ?? paid;
  if (blocked !== undefined && blocked !== null) {
    const name = removed.find(person => person.id === blocked)?.name ?? "O funcionário";
    throw new HttpError(409, `${name} tem histórico de RH ou pagamentos e não pode ser excluído. Altere a situação para Desligado.`);
  }
}

function cleanPersonFields(fields, HttpError) {
  const clean = {};
  for (const [key, value] of Object.entries(fields)) {
    if (["name", "jobTitle"].includes(key)) {
      if (typeof value !== "string" || value.trim().length > 100) throw new HttpError(400, "Nome e cargo aceitam até 100 caracteres.");
      clean[key] = value.trim();
    } else if (key === "email") {
      const email = typeof value === "string" ? value.trim().toLowerCase() : null;
      if (email === null || email.length > 150 || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        throw new HttpError(400, "Informe um e-mail válido.");
      }
      clean.email = email;
    } else if ([...BASIC_FIELDS, "unitId"].includes(key)) {
      clean[key] = value;
    } else if (key !== "id") {
      throw new HttpError(400, "Campo de cadastro inválido.");
    }
  }
  return clean;
}

// Cadastro e edição de um funcionário por vez. O gestor só alcança a própria unidade
// e não altera unidade nem cargo (transferências e promoções ficam com o escritório).
export async function peopleRoute(request, db, viewer, id, deps) {
  const { load, persist, body, json, HttpError, snapshot, checkUnitAccess } = deps;
  const office = viewer.role === "office";
  if (!office && viewer.role !== "manager") {
    throw new HttpError(403, "O cadastro de funcionários é reservado ao escritório e ao gestor da unidade.");
  }
  const input = await body(request);
  if (!Number.isSafeInteger(input.revision) || !input.person || typeof input.person !== "object" || Array.isArray(input.person)) {
    throw new HttpError(400, "Dados do funcionário inválidos.");
  }
  const current = await load(db);
  checkUnitAccess(current.data, viewer);
  if (input.revision !== current.revision) throw new HttpError(409, "Os dados mudaram. Feche a edição, sincronize e tente novamente.");
  const fields = cleanPersonFields(input.person, HttpError);
  const next = structuredClone(current.data);
  let person;
  let allowed;
  if (id === null) {
    if (!office && fields.unitId !== undefined && fields.unitId !== viewer.unitId) {
      throw new HttpError(403, "Cadastre apenas funcionários da sua unidade.");
    }
    person = {
      id: nextId(next.people), name: "", email: "", departmentId: null, role: "Funcionário",
      unitId: office ? null : viewer.unitId, jobTitle: "", employmentStatus: "Ativo", preferredShiftId: null
    };
    next.people.push(person);
    allowed = [...BASIC_FIELDS, "jobTitle", ...(office ? ["unitId"] : [])];
  } else {
    person = next.people.find(row => row.id === id);
    if (!person || (!office && person.unitId !== viewer.unitId)) throw new HttpError(404, "Funcionário não encontrado.");
    allowed = office ? [...BASIC_FIELDS, "jobTitle", "unitId"] : BASIC_FIELDS;
  }
  for (const [key, value] of Object.entries(fields)) {
    if (allowed.includes(key)) person[key] = value;
    else if ((value ?? "") !== (person[key] ?? "")) {
      throw new HttpError(403, "Somente o escritório altera a unidade e o cargo do funcionário.");
    }
  }
  if (!person.name) throw new HttpError(400, "Informe o nome do funcionário.");
  if (!next.units.some(unit => unit.id === person.unitId)) throw new HttpError(400, "Selecione uma unidade cadastrada.");
  if (person.email && next.people.some(row => row.id !== person.id && row.email.trim().toLowerCase() === person.email)) {
    throw new HttpError(409, "Este e-mail já está cadastrado.");
  }
  let saved;
  try {
    saved = normalize(next);
  } catch {
    throw new HttpError(400, "Confira o departamento, o turno, a situação e o perfil do funcionário.");
  }
  if (!await persist(db, current.revision, saved)) {
    throw new HttpError(409, "Os dados mudaram. Feche a edição, sincronize e tente novamente.");
  }
  await recordPeopleChanges(db, current.data.people, saved.people, viewer.email);
  return json(snapshot(saved, current.revision + 1, viewer), id === null ? 201 : 200);
}

function current(rows, day) {
  return rows.filter(row => row.data_inicio === null || row.data_inicio <= day)
    .sort((a, b) => (a.data_inicio ?? "").localeCompare(b.data_inicio ?? "") || a.id - b.id).at(-1) ?? null;
}

async function hrProfile(db, person, json) {
  const record = await db.prepare(
    "SELECT cpf, data_admissao, atualizado_por, atualizado_em FROM tarefas_rh_funcionarios WHERE pessoa_id = ?"
  ).bind(person.id).first();
  const day = localDay();
  const history = {};
  const vigente = {};
  for (const [kind, { table, column, field }] of Object.entries(HISTORY)) {
    const { results } = await db.prepare(
      `SELECT id, ${column} AS valor, data_inicio, origem, motivo, registrado_por, registrado_em
       FROM ${table} WHERE pessoa_id = ? ORDER BY COALESCE(data_inicio, ''), id`
    ).bind(person.id).all();
    history[kind] = results;
    const row = current(results, day);
    vigente[kind] = row ? row.valor : field ? (person[field] || null) : null;
  }
  return json({
    pessoa: { id: person.id, name: person.name, unitId: person.unitId ?? null, jobTitle: person.jobTitle ?? "" },
    cadastro: { cpf: record?.cpf ?? null, admissao: record?.data_admissao ?? null,
      atualizadoPor: record?.atualizado_por ?? null, atualizadoEm: record?.atualizado_em ?? null },
    historico: history,
    vigente,
    pagamentos: await personPayments(db, person.id).catch(error => {
      if (/no such table: tarefas_pagamentos/.test(String(error?.message))) return [];
      throw error;
    })
  });
}

// Mantém unidade e cargo do cadastro da rede iguais ao valor vigente do histórico.
async function syncCurrent(db, personId, kind, deps) {
  const { load, persist, HttpError } = deps;
  const { table, column, field } = HISTORY[kind];
  const { results } = await db.prepare(
    `SELECT id, ${column} AS valor, data_inicio FROM ${table} WHERE pessoa_id = ?`
  ).bind(personId).all();
  const value = current(results, localDay())?.valor;
  if (value === undefined) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = await load(db);
    const person = state.data.people.find(row => row.id === personId);
    if (!person || (person[field] ?? "") === value) return;
    person[field] = value;
    if (await persist(db, state.revision, state.data)) return;
  }
  throw new HttpError(409, "O histórico foi gravado, mas o cadastro mudou ao mesmo tempo. Sincronize e confira a unidade e o cargo.");
}

// Importação em lote de CPF, admissão e salário vigente (planilha de controle). Somente o escritório.
// Campos vazios não apagam dados já gravados. Um salário igual ao vigente não gera novo lançamento,
// então importar o mesmo arquivo duas vezes não duplica o histórico.
export async function hrImport(request, db, viewer, deps) {
  const { load, body, json, HttpError } = deps;
  if (viewer.role !== "office") throw new HttpError(403, "Os dados de RH são reservados ao escritório.");
  const input = await body(request);
  const reference = input.referencia;
  if (!isDay(reference) || reference > localDay()) throw new HttpError(400, "Informe a data de referência da planilha.");
  if (!Array.isArray(input.registros) || !input.registros.length || input.registros.length > 1000) {
    throw new HttpError(400, "Envie de 1 a 1.000 registros.");
  }
  const { data } = await load(db);
  const people = new Map(data.people.map(person => [person.id, person]));
  const skipped = [];
  const records = [];
  const seen = new Set();
  const cpfs = new Map();
  for (const row of input.registros) {
    const person = people.get(row?.pessoaId);
    if (!person || seen.has(person.id)) {
      skipped.push({ nome: person?.name ?? "Registro", motivo: person ? "Funcionário repetido no arquivo." : "Funcionário não encontrado." });
      continue;
    }
    seen.add(person.id);
    const cpf = row.cpf ? cleanCpf(row.cpf) : null;
    const admission = isDay(row.admissao) ? row.admissao : null;
    const salary = Number.isSafeInteger(row.salario) && row.salario > 0 && row.salario <= MAX_SALARY_CENTS ? row.salario : null;
    if (row.cpf && !cpf) skipped.push({ nome: person.name, motivo: "CPF inválido. O CPF não foi gravado." });
    if (row.admissao && !admission) skipped.push({ nome: person.name, motivo: "Data de admissão inválida. A data não foi gravada." });
    if (row.salario != null && salary === null) skipped.push({ nome: person.name, motivo: "Salário inválido. O salário não foi gravado." });
    const record = { p: person.id, c: cpf, a: admission, s: salary, name: person.name };
    if (cpf) {
      if (cpfs.has(cpf)) {
        skipped.push({ nome: person.name, motivo: `CPF repetido no arquivo (também em ${cpfs.get(cpf).name}). O CPF não foi gravado.` });
        cpfs.get(cpf).c = null;
        record.c = null;
      } else cpfs.set(cpf, record);
    }
    records.push(record);
  }
  if (cpfs.size) {
    const { results } = await db.prepare(
      "SELECT pessoa_id, cpf FROM tarefas_rh_funcionarios WHERE cpf IN (SELECT value FROM json_each(?))"
    ).bind(JSON.stringify([...cpfs.keys()])).all();
    for (const row of results) {
      const record = cpfs.get(row.cpf);
      if (record.c && record.p !== row.pessoa_id) {
        skipped.push({ nome: record.name, motivo: `CPF já cadastrado para ${people.get(row.pessoa_id)?.name ?? "outro funcionário"}. O CPF não foi gravado.` });
        record.c = null;
      }
    }
  }
  const now = Date.now();
  const profiles = records.filter(record => record.c || record.a).map(({ p, c, a }) => ({ p, c, a }));
  if (profiles.length) {
    await db.prepare(
      `INSERT INTO tarefas_rh_funcionarios (pessoa_id, cpf, data_admissao, atualizado_por, atualizado_em)
       SELECT json_extract(value, '$.p'), json_extract(value, '$.c'), json_extract(value, '$.a'), ?, ? FROM json_each(?) WHERE true
       ON CONFLICT(pessoa_id) DO UPDATE SET cpf = COALESCE(excluded.cpf, cpf),
         data_admissao = COALESCE(excluded.data_admissao, data_admissao),
         atualizado_por = excluded.atualizado_por, atualizado_em = excluded.atualizado_em`
    ).bind(viewer.email, now, JSON.stringify(profiles)).run();
  }
  const withSalary = records.filter(record => record.s);
  let salaries = 0;
  if (withSalary.length) {
    const { results } = await db.prepare(
      `SELECT id, pessoa_id, valor_centavos AS valor, data_inicio FROM tarefas_rh_salarios
       WHERE pessoa_id IN (SELECT value FROM json_each(?))`
    ).bind(JSON.stringify(withSalary.map(record => record.p))).all();
    const rows = withSalary.filter(record =>
      current(results.filter(row => row.pessoa_id === record.p), reference)?.valor !== record.s
    ).map(record => ({ p: record.p, v: record.s, d: reference, o: "alteracao", m: "Importação da planilha de controle" }));
    await insertRows(db, "salario", rows, viewer.email, now);
    salaries = rows.length;
  }
  return json({ cadastros: profiles.length, salarios: salaries, avisos: skipped });
}

// Dados de RH (CPF, admissão, salário e históricos): somente o escritório.
export async function hrRoute(request, db, viewer, personId, action, deps) {
  const { load, body, json, HttpError } = deps;
  if (viewer.role !== "office") throw new HttpError(403, "Os dados de RH são reservados ao escritório.");
  const { data } = await load(db);
  const person = data.people.find(row => row.id === personId);
  if (!person) throw new HttpError(404, "Funcionário não encontrado.");
  if (request.method === "GET" && action === null) return hrProfile(db, person, json);

  if (request.method === "PUT" && action === null) {
    const input = await body(request);
    const cpf = input.cpf === null || input.cpf === "" ? null : cleanCpf(input.cpf);
    if (cpf === null && input.cpf) throw new HttpError(400, "CPF inválido. Confira os dígitos.");
    const admission = input.admissao === null || input.admissao === "" ? null : input.admissao;
    if (admission !== null && !isDay(admission)) throw new HttpError(400, "Data de admissão inválida.");
    if (cpf && await db.prepare("SELECT 1 AS found FROM tarefas_rh_funcionarios WHERE cpf = ? AND pessoa_id <> ?").bind(cpf, personId).first()) {
      throw new HttpError(409, "Este CPF já está cadastrado para outro funcionário.");
    }
    await db.prepare(
      `INSERT INTO tarefas_rh_funcionarios (pessoa_id, cpf, data_admissao, atualizado_por, atualizado_em)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(pessoa_id) DO UPDATE SET cpf = excluded.cpf, data_admissao = excluded.data_admissao,
         atualizado_por = excluded.atualizado_por, atualizado_em = excluded.atualizado_em`
    ).bind(personId, cpf, admission, viewer.email, Date.now()).run();
    return hrProfile(db, person, json);
  }

  if (request.method === "POST" && action === "historico") {
    const input = await body(request);
    const kind = input.tipo;
    if (!Object.hasOwn(HISTORY, kind)) throw new HttpError(400, "Escolha salário, cargo ou unidade.");
    if (!isDay(input.inicio)) throw new HttpError(400, "Informe a data de início.");
    const reason = typeof input.motivo === "string" ? input.motivo.trim() : "";
    if (!reason || reason.length > 200) throw new HttpError(400, "Informe o motivo com até 200 caracteres.");
    let value = input.valor;
    if (kind === "salario") {
      if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_SALARY_CENTS) throw new HttpError(400, "Informe um salário válido.");
    } else {
      if (input.inicio > localDay()) {
        throw new HttpError(400, "Mudanças de cargo e unidade são registradas a partir da data em que acontecem. Datas futuras ainda não são aceitas.");
      }
      value = typeof value === "string" ? value.trim() : "";
      if (!value || value.length > 100) throw new HttpError(400, kind === "cargo" ? "Informe o cargo." : "Selecione a unidade.");
      if (kind === "unidade" && !data.units.some(unit => unit.id === value)) throw new HttpError(400, "Unidade não cadastrada.");
    }
    const rows = [];
    if (kind !== "salario" && !(await idsWithHistory(db, kind, [personId])).has(personId) &&
        valueOf(person, kind) && valueOf(person, kind) !== value) {
      rows.push({ p: personId, v: valueOf(person, kind), d: null, o: "inicial", m: "Valor anterior ao histórico" });
    }
    rows.push({ p: personId, v: value, d: input.inicio, o: input.correcao === true ? "correcao" : "alteracao", m: reason });
    await insertRows(db, kind, rows, viewer.email, Date.now());
    if (kind !== "salario") await syncCurrent(db, personId, kind, deps);
    const { data: fresh } = await load(db);
    return hrProfile(db, fresh.people.find(row => row.id === personId) ?? person, json);
  }
  throw new HttpError(404, "Rota não encontrada.");
}
