import { isDay } from "./public/model.mjs";

// Pagamentos com recibo (prêmios e outros valores avulsos). Somente o escritório acessa.
// Cada recibo guarda uma cópia do nome, CPF e dados da unidade pagadora, para que a reimpressão
// saia igual mesmo que o cadastro mude depois. Enquanto o lote é rascunho, gravar de novo atualiza a cópia.
const MAX_ITEMS = 300;
const MAX_CENTS = 100_000_000;
const SUMMARY = `id, data_recibo, referente, situacao, quantidade, total_centavos, versao, criado_por, criado_em,
  atualizado_por, atualizado_em, pago_por, pago_em`;

const SIGNED_LIMIT = 1024 * 1024;
const SIGNED_TABLE = /no such table: tarefas_pagamentos_assinados/;

// Antes da migração 0009 não há recibos assinados: as consultas devolvem o valor vazio.
async function withSigned(query, empty) {
  try {
    return await query();
  } catch (error) {
    if (SIGNED_TABLE.test(String(error?.message))) return empty;
    throw error;
  }
}

// Envios de recibo assinado de um lote, sem o arquivo. O mais recente de cada recibo é o que vale.
async function signedOf(db, batchId) {
  const { results } = await withSigned(() => db.prepare(
    `SELECT id, seq, tipo, tamanho, enviado_por, enviado_em FROM tarefas_pagamentos_assinados
     WHERE lote_id = ? ORDER BY seq, id`
  ).bind(batchId).all(), { results: [] });
  const latest = new Map(results.map(row => [row.seq, row.id]));
  return results.map(row => ({
    id: row.id, seq: row.seq, tipo: row.tipo, tamanho: row.tamanho, enviadoPor: row.enviado_por,
    enviadoEm: row.enviado_em, substituido: latest.get(row.seq) !== row.id
  }));
}

async function fullBatch(db, id, HttpError) {
  const out = batchOut(await readBatch(db, id, HttpError), true);
  out.assinados = await signedOf(db, id);
  return out;
}

function fileType(bytes) {
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) return "image/png";
  if (bytes.length >= 5 && String.fromCharCode(...bytes.slice(0, 5)) === "%PDF-") return "application/pdf";
  return null;
}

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
  const { results: signed } = await withSigned(() => db.prepare(
    "SELECT lote_id, COUNT(DISTINCT seq) AS n FROM tarefas_pagamentos_assinados GROUP BY lote_id"
  ).all(), { results: [] });
  const counts = new Map(signed.map(row => [row.lote_id, row.n]));
  return json({
    lotes: results.map(row => ({ ...batchOut(row, false), assinados: counts.get(row.id) ?? 0 })),
    resumo: months
  });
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

// Recibo assinado (foto ou PDF) de um recibo de lote pago. Um envio novo substitui o anterior, que fica guardado.
async function attachSigned(request, db, viewer, id, seq, deps) {
  const { body, HttpError } = deps;
  const row = await readBatch(db, id, HttpError);
  if (row.situacao !== "pago") throw new HttpError(409, "Marque o lote como pago antes de anexar os recibos assinados.");
  const item = JSON.parse(row.itens)[seq - 1];
  if (!item) throw new HttpError(404, "Recibo não encontrado neste lote.");
  const input = await body(request, Math.ceil(SIGNED_LIMIT / 3) * 4 + 1024);
  let bytes;
  try {
    if (typeof input.arquivo !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.arquivo)) throw new Error();
    bytes = Uint8Array.from(atob(input.arquivo), char => char.charCodeAt(0));
  } catch {
    throw new HttpError(400, "Arquivo inválido.");
  }
  if (!bytes.length || bytes.length > SIGNED_LIMIT) throw new HttpError(413, "Envie um arquivo de até 1 MB.");
  const type = fileType(bytes);
  if (!type) throw new HttpError(415, "Envie uma foto (JPG ou PNG) ou um PDF.");
  await db.prepare(
    `INSERT INTO tarefas_pagamentos_assinados (lote_id, seq, pessoa_id, tipo, tamanho, arquivo_base64, enviado_por, enviado_em)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, seq, item.p, type, bytes.length, input.arquivo, viewer.email, Date.now()).run();
}

// Arquivo de um recibo assinado. Imagens abrem no navegador; PDF é baixado.
export async function signedFile(db, viewer, fileId, HttpError) {
  if (viewer.role !== "office") throw new HttpError(403, "Os pagamentos são reservados ao escritório.");
  const row = await db.prepare(
    "SELECT lote_id, seq, tipo, arquivo_base64 FROM tarefas_pagamentos_assinados WHERE id = ?"
  ).bind(fileId).first();
  if (!row) throw new HttpError(404, "Recibo assinado não encontrado.");
  const bytes = Uint8Array.from(atob(row.arquivo_base64), char => char.charCodeAt(0));
  const pdf = row.tipo === "application/pdf";
  const name = `recibo-${row.lote_id}-${row.seq}-assinado.${pdf ? "pdf" : row.tipo === "image/png" ? "png" : "jpg"}`;
  return new Response(bytes, {
    headers: {
      "Content-Type": row.tipo,
      "Content-Disposition": `${pdf ? "attachment" : "inline"}; filename="${name}"`,
      "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self'",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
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

  if (action === null && request.method === "GET") return json(await fullBatch(db, id, HttpError));

  if (typeof action === "object" && action?.assinado && request.method === "POST") {
    await attachSigned(request, db, viewer, id, action.assinado, deps);
    return json(await fullBatch(db, id, HttpError), 201);
  }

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
    return json(await fullBatch(db, id, HttpError));
  }

  if (action === "pagar" && request.method === "POST") {
    const version = expectVersion(await body(request), HttpError);
    const result = await db.prepare(
      `UPDATE tarefas_pagamentos SET situacao = 'pago', versao = versao + 1, pago_por = ?, pago_em = ?,
         atualizado_por = ?, atualizado_em = ?
       WHERE id = ? AND versao = ? AND situacao = 'rascunho'`
    ).bind(viewer.email, now, viewer.email, now, id, version).run();
    if (!result.meta.changes) await changed(db, id, HttpError);
    return json(await fullBatch(db, id, HttpError));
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
  const query = signed => db.prepare(
    `SELECT p.id AS lote, p.data_recibo, p.situacao, i.key + 1 AS seq,
            json_extract(i.value, '$.v') AS valor, json_extract(i.value, '$.r') AS referente,
            json_extract(i.value, '$.un') AS unidade,
            ${signed ? `(SELECT MAX(a.id) FROM tarefas_pagamentos_assinados a WHERE a.lote_id = p.id AND a.seq = i.key + 1)` : "NULL"} AS assinado
     FROM tarefas_pagamentos p, json_each(p.itens) i
     WHERE json_extract(i.value, '$.p') = ?
     ORDER BY p.data_recibo DESC, p.id DESC LIMIT 200`
  ).bind(personId).all();
  const { results } = await withSigned(() => query(true), null) ?? await query(false);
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
