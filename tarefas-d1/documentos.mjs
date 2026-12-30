import { isDay, DOCUMENT_CATEGORIES } from "./public/model.mjs";

// Documentos das unidades. Escritório e gestor de rede veem todas as unidades; gestor e colaborador, só a sua.
// Documentos marcados como restritos ficam fora do alcance do colaborador. O escritório envia para qualquer
// unidade e o gestor, para a própria. Só o escritório arquiva; enviar uma versão nova arquiva a anterior.
export const DOCUMENT_LIMIT = 4 * 1024 * 1024;
const PART_CHARS = 700_000; // múltiplo de 4: cada parte é um base64 válido por si só (cerca de 512 KB).
const FIELDS = `id, unidade, titulo, categoria, validade, restrito, nome_arquivo, tipo, tamanho, substitui,
  enviado_por, enviado_em, atualizado_por, atualizado_em, arquivado_por, arquivado_em`;
const FILE_NAME = /^[^/\\\p{C}]{1,150}\.(?:pdf|jpe?g|png)$/iu;

const allUnits = viewer => viewer.role === "office" || viewer.role === "network_manager";
const canSee = (viewer, doc) => (allUnits(viewer) || doc.unidade === viewer.unitId) &&
  (viewer.role !== "employee" || !doc.restrito);
const canSend = (viewer, unitId) => viewer.role === "office" || (viewer.role === "manager" && viewer.unitId === unitId);

function out(row) {
  return {
    id: row.id, unitId: row.unidade, titulo: row.titulo, categoria: row.categoria, validade: row.validade,
    restrito: row.restrito === 1, nomeArquivo: row.nome_arquivo, tipo: row.tipo, tamanho: row.tamanho,
    substitui: row.substitui, enviadoPor: row.enviado_por, enviadoEm: row.enviado_em,
    atualizadoPor: row.atualizado_por, atualizadoEm: row.atualizado_em,
    arquivadoPor: row.arquivado_por, arquivadoEm: row.arquivado_em
  };
}

function fileType(bytes) {
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) return "image/png";
  if (bytes.length >= 5 && String.fromCharCode(...bytes.slice(0, 5)) === "%PDF-") return "application/pdf";
  return null;
}

function metadata(input, HttpError) {
  const titulo = typeof input.titulo === "string" ? input.titulo.trim() : "";
  if (!titulo || titulo.length > 120) throw new HttpError(400, "Informe o nome do documento, com até 120 caracteres.");
  if (!DOCUMENT_CATEGORIES.includes(input.categoria)) throw new HttpError(400, "Escolha o tipo do documento.");
  const validade = input.validade === null || input.validade === undefined || input.validade === "" ? null : input.validade;
  if (validade !== null && !isDay(validade)) throw new HttpError(400, "Data de validade inválida.");
  return { titulo, categoria: input.categoria, validade, restrito: input.restrito === true ? 1 : 0 };
}

async function readDoc(db, id, viewer, HttpError) {
  const row = await db.prepare(`SELECT ${FIELDS} FROM tarefas_documentos WHERE id = ? AND completo = 1`).bind(id).first();
  if (!row || !canSee(viewer, row)) throw new HttpError(404, "Documento não encontrado.");
  return row;
}

async function list(db, viewer, archived, json) {
  const own = !allUnits(viewer);
  const { results } = await db.prepare(
    `SELECT ${FIELDS} FROM tarefas_documentos WHERE completo = 1
       AND ${archived ? "arquivado_em IS NOT NULL" : "arquivado_em IS NULL"}
       ${own ? "AND unidade = ?" : ""} ${viewer.role === "employee" ? "AND restrito = 0" : ""}
     ORDER BY unidade, categoria, titulo, id DESC LIMIT 1000`
  ).bind(...(own ? [viewer.unitId] : [])).all();
  return json({ documentos: results.map(out) });
}

async function upload(request, db, viewer, deps) {
  const { load, body, json, HttpError } = deps;
  const input = await body(request, Math.ceil(DOCUMENT_LIMIT / 3) * 4 + 4096);
  const meta = metadata(input, HttpError);
  let unitId = input.unitId;
  let previous = null;
  if (input.substitui !== undefined && input.substitui !== null) {
    if (!Number.isSafeInteger(input.substitui)) throw new HttpError(400, "Documento a substituir inválido.");
    previous = await readDoc(db, input.substitui, viewer, HttpError);
    if (previous.arquivado_em) throw new HttpError(409, "Este documento já foi arquivado ou substituído. Atualize a lista.");
    unitId = previous.unidade;
  }
  const { data } = await load(db);
  if (!data.units.some(unit => unit.id === unitId)) throw new HttpError(400, "Selecione uma unidade cadastrada.");
  if (!canSend(viewer, unitId)) throw new HttpError(403, "Você só pode enviar documentos da sua unidade.");
  const name = typeof input.nomeArquivo === "string" ? input.nomeArquivo.trim() : "";
  if (!FILE_NAME.test(name)) throw new HttpError(400, "Envie um arquivo PDF, JPG ou PNG com nome de até 150 caracteres.");
  const encoded = input.arquivo;
  let bytes;
  try {
    if (typeof encoded !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error();
    bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  } catch {
    throw new HttpError(400, "Arquivo inválido.");
  }
  if (!bytes.length || bytes.length > DOCUMENT_LIMIT) throw new HttpError(413, "Envie um arquivo de até 4 MB.");
  const type = fileType(bytes);
  if (!type) throw new HttpError(415, "Envie um PDF ou uma imagem JPG ou PNG.");
  const parts = Math.ceil(encoded.length / PART_CHARS);
  const now = Date.now();
  const created = await db.prepare(
    `INSERT INTO tarefas_documentos (unidade, titulo, categoria, validade, restrito, nome_arquivo, tipo, tamanho, partes,
       substitui, enviado_por, enviado_em, atualizado_por, atualizado_em)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
  ).bind(unitId, meta.titulo, meta.categoria, meta.validade, meta.restrito, name, type, bytes.length, parts,
    previous?.id ?? null, viewer.email, now, viewer.email, now).first();
  // Uma instrução por parte. Se o envio falhar no meio, o documento fica incompleto e não aparece em lugar nenhum.
  for (let part = 0; part < parts; part++) {
    await db.prepare("INSERT INTO tarefas_documentos_partes (documento_id, parte, dados_base64) VALUES (?, ?, ?)")
      .bind(created.id, part, encoded.slice(part * PART_CHARS, (part + 1) * PART_CHARS)).run();
  }
  await db.prepare("UPDATE tarefas_documentos SET completo = 1 WHERE id = ?").bind(created.id).run();
  if (previous) {
    await db.prepare(
      "UPDATE tarefas_documentos SET arquivado_por = ?, arquivado_em = ? WHERE id = ? AND arquivado_em IS NULL"
    ).bind(viewer.email, now, previous.id).run();
  }
  return json(out(await readDoc(db, created.id, viewer, HttpError)), 201);
}

export async function documentsRoute(request, db, viewer, id, action, deps) {
  const { body, json, HttpError } = deps;
  if (id === null) {
    if (request.method === "GET") {
      const archived = new URL(request.url).searchParams.get("arquivados") === "1";
      if (archived && viewer.role !== "office") throw new HttpError(403, "Os documentos arquivados são reservados ao escritório.");
      return list(db, viewer, archived, json);
    }
    if (request.method === "POST") return upload(request, db, viewer, deps);
    throw new HttpError(404, "Rota não encontrada.");
  }
  const row = await readDoc(db, id, viewer, HttpError);

  if (action === "arquivo" && request.method === "GET") {
    const { results } = await db.prepare(
      "SELECT dados_base64 FROM tarefas_documentos_partes WHERE documento_id = ? ORDER BY parte"
    ).bind(id).all();
    const bytes = Uint8Array.from(atob(results.map(part => part.dados_base64).join("")), char => char.charCodeAt(0));
    const name = encodeURIComponent(row.nome_arquivo).replace(/['()*]/g, char => "%" + char.charCodeAt(0).toString(16));
    const download = new URL(request.url).searchParams.get("baixar") === "1";
    return new Response(bytes, {
      headers: {
        "Content-Type": row.tipo,
        "Content-Disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${name}`,
        // O leitor de PDF do navegador não abre com sandbox; imagens ficam isoladas.
        ...(row.tipo === "application/pdf" ? {} : { "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self'" }),
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff"
      }
    });
  }

  if (action === null && request.method === "PATCH") {
    if (!canSend(viewer, row.unidade)) throw new HttpError(403, "Você só pode editar documentos da sua unidade.");
    if (row.arquivado_em) throw new HttpError(409, "Documento arquivado não pode ser editado.");
    const meta = metadata(await body(request), HttpError);
    await db.prepare(
      `UPDATE tarefas_documentos SET titulo = ?, categoria = ?, validade = ?, restrito = ?, atualizado_por = ?, atualizado_em = ?
       WHERE id = ? AND arquivado_em IS NULL`
    ).bind(meta.titulo, meta.categoria, meta.validade, meta.restrito, viewer.email, Date.now(), id).run();
    return json(out(await readDoc(db, id, viewer, HttpError)));
  }

  if (action === "arquivar" && request.method === "POST") {
    if (viewer.role !== "office") throw new HttpError(403, "Só o escritório arquiva documentos.");
    await body(request);
    await db.prepare(
      "UPDATE tarefas_documentos SET arquivado_por = ?, arquivado_em = ? WHERE id = ? AND arquivado_em IS NULL"
    ).bind(viewer.email, Date.now(), id).run();
    return json(out(await readDoc(db, id, viewer, HttpError)));
  }
  throw new HttpError(404, "Rota não encontrada.");
}
