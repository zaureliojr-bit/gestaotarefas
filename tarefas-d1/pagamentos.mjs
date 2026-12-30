import { isDay } from "./public/model.mjs";

// Pagamentos com recibo (prêmios e outros valores avulsos). Somente o escritório acessa.
// Cada recibo guarda uma cópia do nome, CPF e dados da unidade pagadora, para que a reimpressão
// saia igual mesmo que o cadastro mude depois. Enquanto o lote é rascunho, gravar de novo atualiza a cópia.
const MAX_ITEMS = 300;
const MAX_CENTS = 100_000_000;
const SUMMARY = `id, data_recibo, referente, situacao, quantidade, total_centavos, versao, criado_por, criado_em,
  atualizado_por, atualizado_em, pago_por, pago_em`;

const text = (value, max) => typeof value === "string" && value.trim().length <= max ? value.trim() : null;

function batchOut(row, withItems) {
  const out = {
    id: row.id, dataRecibo: row.data_recibo, referente: row.referente, situacao: row.situacao,
    quantidade: row.quantidade, total: row.total_centavos, versao: row.versao,
    criadoPor: row.criado_por, criadoEm: row.criado_em, atualizadoPor: row.atualizado_por, atualizadoEm: row.atualizado_em,
    pagoPor: row.pago_por, pagoEm: row.pago_em
  };
  if (withItems) {
    out.itens = JSON.parse(row.itens).map((item, index) => ({
      seq: index + 1, pessoaId: item.p, nome: item.n, cpf: item.cpf, unitId: item.u, unidade: item.un,
      razaoSocial: item.rs, cnpj: item.cnpj, endereco: item.end, cidade: item.cid, valor: item.v, referente: item.r
    }));
  }
  return out;
}

async function readBatch(db, id, HttpError) {
  const row = await db.prepare(`SELECT ${SUMMARY}, itens FROM tarefas_pagamentos WHERE id = ?`).bind(id).first();
  if (!row) throw new HttpError(404, "Lote de pagamentos não encontrado.");
  return row;
}

// Valida o lote e monta os recibos com os dados atuais do cadastro.
async function buildBatch(db, data, input, HttpError) {
  const day = input.dataRecibo;
  if (!isDay(day)) throw new HttpError(400, "Informe a data dos recibos.");
  const reference = text(input.referente, 200);
  if (!reference) throw new HttpError(400, "Informe a que se referem os pagamentos, com até 200 caracteres.");
  if (!Array.isArray(input.itens) || !input.itens.length || input.itens.length > MAX_ITEMS) {
    throw new HttpError(400, `Informe o valor de 1 a ${MAX_ITEMS} funcionários.`);
  }
  const people = new Map(data.people.map(person => [person.id, person]));
  const units = new Map(data.units.map(unit => [unit.id, unit]));
  const seen = new Set();
  const rows = input.itens.map(item => {
    const person = people.get(item?.pessoaId);
    if (!person) throw new HttpError(400, "Um dos funcionários não está mais cadastrado. Atualize a lista.");
    if (seen.has(person.id)) throw new HttpError(400, `${person.name} aparece mais de uma vez no lote.`);
    seen.add(person.id);
    if (!Number.isSafeInteger(item.valor) || item.valor <= 0 || item.valor > MAX_CENTS) {
      throw new HttpError(400, `Valor inválido para ${person.name}.`);
    }
    const unit = units.get(person.unitId);
    if (!unit) throw new HttpError(400, `${person.name} está sem unidade cadastrada.`);
    const own = item.referente === undefined || item.referente === null || item.referente === "" ? reference : text(item.referente, 200);
    if (!own) throw new HttpError(400, `O "referente a" de ${person.name} aceita até 200 caracteres.`);
    return {
      p: person.id, n: person.name, cpf: null, u: unit.id, un: unit.name, rs: unit.legalName || unit.name,
      cnpj: unit.cnpj || "", end: unit.address || "", cid: unit.city || "", v: item.valor, r: own
    };
  });
  const { results } = await db.prepare(
    "SELECT pessoa_id, cpf FROM tarefas_rh_funcionarios WHERE pessoa_id IN (SELECT value FROM json_each(?))"
  ).bind(JSON.stringify(rows.map(row => row.p))).all();
  const cpfs = new Map(results.map(row => [row.pessoa_id, row.cpf]));
  for (const row of rows) row.cpf = cpfs.get(row.p) ?? null;
  return { day, reference, rows, total: rows.reduce((sum, row) => sum + row.v, 0) };
}

async function listBatches(db, json) {
  const { results } = await db.prepare(
    `SELECT ${SUMMARY} FROM tarefas_pagamentos ORDER BY data_recibo DESC, id DESC LIMIT 200`
  ).all();
  // Total pago por mês e unidade (só lotes marcados como pagos).
  const { results: months } = await db.prepare(
    `SELECT substr(p.data_recibo, 1, 7) AS mes, json_extract(i.value, '$.un') AS unidade,
            COUNT(*) AS quantidade, SUM(json_extract(i.value, '$.v')) AS total
     FROM tarefas_pagamentos p, json_each(p.itens) i WHERE p.situacao = 'pago'
     GROUP BY mes, unidade ORDER BY mes DESC, unidade LIMIT 240`
  ).all();
  return json({ lotes: results.map(row => batchOut(row, false)), resumo: months });
}

function expectVersion(input, HttpError) {
  if (!Number.isSafeInteger(input.versao)) throw new HttpError(400, "Versão do lote ausente. Reabra o lote.");
  return input.versao;
}

async function changed(db, id, HttpError) {
  const row = await db.prepare("SELECT situacao FROM tarefas_pagamentos WHERE id = ?").bind(id).first();
  if (!row) throw new HttpError(404, "Lote de pagamentos não encontrado.");
  if (row.situacao === "pago") throw new HttpError(409, "Este lote já foi marcado como pago e não pode mais ser alterado.");
  throw new HttpError(409, "O lote foi alterado em outra sessão. Reabra o lote e tente novamente.");
}

export async function paymentsRoute(request, db, viewer, id, action, deps) {
  const { load, body, json, HttpError } = deps;
  if (viewer.role !== "office") throw new HttpError(403, "Os pagamentos são reservados ao escritório.");
  const now = Date.now();

  if (id === null) {
    if (request.method === "GET") return listBatches(db, json);
    if (request.method !== "POST") throw new HttpError(404, "Rota não encontrada.");
    const { data } = await load(db);
    const batch = await buildBatch(db, data, await body(request), HttpError);
    const row = await db.prepare(
      `INSERT INTO tarefas_pagamentos (data_recibo, referente, situacao, itens, quantidade, total_centavos,
         criado_por, criado_em, atualizado_por, atualizado_em)
       VALUES (?, ?, 'rascunho', ?, ?, ?, ?, ?, ?, ?) RETURNING id`
    ).bind(batch.day, batch.reference, JSON.stringify(batch.rows), batch.rows.length, batch.total,
      viewer.email, now, viewer.email, now).first();
    return json(batchOut(await readBatch(db, row.id, HttpError), true), 201);
  }

  if (action === null && request.method === "GET") return json(batchOut(await readBatch(db, id, HttpError), true));

  if (action === null && request.method === "PUT") {
    const input = await body(request);
    const version = expectVersion(input, HttpError);
    const { data } = await load(db);
    const batch = await buildBatch(db, data, input, HttpError);
    const result = await db.prepare(
      `UPDATE tarefas_pagamentos SET data_recibo = ?, referente = ?, itens = ?, quantidade = ?, total_centavos = ?,
         versao = versao + 1, atualizado_por = ?, atualizado_em = ?
       WHERE id = ? AND versao = ? AND situacao = 'rascunho'`
    ).bind(batch.day, batch.reference, JSON.stringify(batch.rows), batch.rows.length, batch.total,
      viewer.email, now, id, version).run();
    if (!result.meta.changes) await changed(db, id, HttpError);
    return json(batchOut(await readBatch(db, id, HttpError), true));
  }

  if (action === "pagar" && request.method === "POST") {
    const version = expectVersion(await body(request), HttpError);
    const result = await db.prepare(
      `UPDATE tarefas_pagamentos SET situacao = 'pago', versao = versao + 1, pago_por = ?, pago_em = ?,
         atualizado_por = ?, atualizado_em = ?
       WHERE id = ? AND versao = ? AND situacao = 'rascunho'`
    ).bind(viewer.email, now, viewer.email, now, id, version).run();
    if (!result.meta.changes) await changed(db, id, HttpError);
    return json(batchOut(await readBatch(db, id, HttpError), true));
  }

  if (action === null && request.method === "DELETE") {
    const version = expectVersion(await body(request), HttpError);
    const result = await db.prepare(
      "DELETE FROM tarefas_pagamentos WHERE id = ? AND versao = ? AND situacao = 'rascunho'"
    ).bind(id, version).run();
    if (!result.meta.changes) await changed(db, id, HttpError);
    return json({ ok: true });
  }
  throw new HttpError(404, "Rota não encontrada.");
}

// Pagamentos de um funcionário, para o histórico do RH (mais recentes primeiro).
export async function personPayments(db, personId) {
  const { results } = await db.prepare(
    `SELECT p.id AS lote, p.data_recibo, p.situacao, i.key + 1 AS seq,
            json_extract(i.value, '$.v') AS valor, json_extract(i.value, '$.r') AS referente,
            json_extract(i.value, '$.un') AS unidade
     FROM tarefas_pagamentos p, json_each(p.itens) i
     WHERE json_extract(i.value, '$.p') = ?
     ORDER BY p.data_recibo DESC, p.id DESC LIMIT 200`
  ).bind(personId).all();
  return results;
}

// Quem já recebeu pagamento não pode ser excluído: o código da pessoa seria reaproveitado
// e o histórico passaria a apontar para outro funcionário. Antes da migração 0008 não há pagamentos.
export async function personIdsWithPayments(db, ids) {
  try {
    const { results } = await db.prepare(
      `SELECT DISTINCT json_extract(i.value, '$.p') AS pessoa_id FROM tarefas_pagamentos p, json_each(p.itens) i
       WHERE json_extract(i.value, '$.p') IN (SELECT value FROM json_each(?))`
    ).bind(JSON.stringify(ids)).all();
    return new Set(results.map(row => row.pessoa_id));
  } catch (error) {
    if (/no such table: tarefas_pagamentos/.test(String(error?.message))) return new Set();
    throw error;
  }
}
