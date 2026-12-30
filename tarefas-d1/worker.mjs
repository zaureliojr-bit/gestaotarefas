import { selectDatabase } from "./database.mjs";
import { handleAuth, sessionViewer } from "./auth.mjs";
import { peopleRoute, hrRoute, hrImport, recordPeopleChanges, assertRemovable } from "./rh.mjs";
import { paymentsRoute, signedFile } from "./pagamentos.mjs";
import { documentsRoute } from "./documentos.mjs";
import { pushRoute, notifyChat } from "./push.mjs";
import { normalize, generateCashTasks, localDay, STATUSES, CHECKLIST } from "./public/model.mjs";
import { validatePlan, analyzePlan, isPharmacist } from "./public/schedule.mjs";

const MAX_BYTES = 512 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let keysCache;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" }
  });
}

function decodePart(value) {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error("Base64url inválido");
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), c => c.charCodeAt(0));
}

async function publicKey(team, kid) {
  if (keysCache?.team !== team || keysCache.expires <= Date.now() ||
      (!keysCache.keys.some(key => key.kid === kid) && keysCache.loaded < Date.now() - 60000)) {
    const response = await fetchAccessKeys(team);
    const document = await response.json().catch(() => null);
    const keys = Array.isArray(document?.keys) ? document.keys.filter(key =>
      key?.kty === "RSA" && typeof key.kid === "string" &&
      typeof key.n === "string" && typeof key.e === "string"
    ) : [];
    if (!keys.length) {
      throw new HttpError(503, "O servidor de chaves do Access devolveu uma resposta inválida (ACCESS-CHAVE-RESPOSTA).");
    }
    const loaded = Date.now();
    keysCache = { team, keys, loaded, expires: loaded + 15 * 60000 };
  }
  const jwk = keysCache.keys.find(key => key.kid === kid);
  if (!jwk) throw new HttpError(401, "A chave da sessão não consta na lista do Access (ACCESS-CHAVE-ID).");
  try {
    return await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  } catch {
    throw new HttpError(503, "O Worker não conseguiu importar a chave do Access (ACCESS-CHAVE-IMPORTACAO).");
  }
}

async function fetchAccessKeys(team) {
  let response;
  for (let attempt = 0; attempt < 2; attempt++) {
    response = await fetch(team + "/cdn-cgi/access/certs", {
      redirect: "manual",
      cache: "no-store",
      headers: { Accept: "application/json", "User-Agent": "Drogalink-Tarefas/1.0" },
      signal: AbortSignal.timeout(3500)
    }).catch(() => null);
    if (response && response.status < 500) break;
    await response?.body?.cancel().catch(() => {});
  }
  if (!response?.ok) {
    const code = response ? `HTTP-${response.status}` : "REDE";
    throw new HttpError(503, `O Worker não conseguiu consultar as chaves do Access (ACCESS-CHAVE-${code}).`);
  }
  return response;
}

function accessToken(request) {
  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
  if (assertion) return assertion;
  const cookie = request.headers.get("Cookie") ?? "";
  return /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(cookie)?.[1] ?? "";
}

async function verifiedEmail(request, env) {
  const team = env.ACCESS_TEAM_URL;
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(team ?? "") || !env.ACCESS_AUD) {
    throw new HttpError(503, "Configure o login do painel.");
  }
  const token = accessToken(request);
  if (!token) {
    throw new HttpError(401, "O Cloudflare Access não enviou uma sessão ao painel. Clique em Sair e entre novamente.");
  }
  let stage = "FORMATO";
  try {
    if (token.length > 16384) throw new Error("Token inválido");
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("Token inválido");
    const [header, payload, signature] = parts;
    const { alg, kid } = JSON.parse(decoder.decode(decodePart(header)));
    const { aud, iss, exp, nbf, email } = JSON.parse(decoder.decode(decodePart(payload)));
    const now = Date.now() / 1000;
    if (alg !== "RS256" || typeof kid !== "string") throw new Error();
    stage = "EMISSOR";
    if (iss !== team) throw new Error();
    stage = "AUD";
    if (aud !== env.ACCESS_AUD && !(Array.isArray(aud) && aud.includes(env.ACCESS_AUD))) throw new Error();
    stage = "VALIDADE";
    if (!Number.isFinite(exp) || exp <= now ||
        (nbf != null && (!Number.isFinite(nbf) || nbf > now))) throw new Error();
    stage = "CHAVE";
    const key = await publicKey(team, kid);
    stage = "ASSINATURA";
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, decodePart(signature), encoder.encode(header + "." + payload));
    if (!valid) throw new Error();
    stage = "IDENTIDADE";
    if (typeof email !== "string" || !email.trim().includes("@")) throw new Error();
    return email.trim().toLowerCase();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(401, `O painel não conseguiu validar a sessão do Cloudflare Access (ACCESS-${stage}).`);
  }
}

async function getViewer(request, env) {
  if (env.AUTH_MODE === "internal" || request.headers.get("Cookie")?.includes("__Host-drogalink-tarefas=")) {
    const viewer = await sessionViewer(request, env.DB);
    if (viewer) return viewer;
    if (env.AUTH_MODE === "internal") throw new HttpError(401, "Entre com seu e-mail e senha.");
  }
  const email = await verifiedEmail(request, env);
  const row = await env.DB.prepare(
    "SELECT perfil, unidade FROM tarefas_acessos WHERE email = ? AND ativo = 1"
  ).bind(email).first();
  if (!row) throw new HttpError(403, "Este e-mail ainda não tem acesso ao módulo de tarefas.");
  return { email, role: row.perfil, unitId: row.unidade };
}

const networkAccess = role => role === "office" || role === "network_manager";
const accessRoles = ["office", "network_manager", "manager", "employee"];

function canSee(task, data, viewer) {
  if (networkAccess(viewer.role)) return true;
  if (task.unitId !== viewer.unitId) return false;
  if (viewer.role === "manager") return true;
  return data.people.some(person => person.id === task.personId && person.email.trim().toLowerCase() === viewer.email);
}

function checkUnitAccess(data, viewer) {
  if (!networkAccess(viewer.role) && !data.units.some(unit => unit.id === viewer.unitId)) {
    throw new HttpError(403, "A unidade vinculada à sua conta não está cadastrada.");
  }
}

// Escopo de unidades de cada perfil: null = todas; caso contrário, só as unidades listadas.
function unitScope(viewer) {
  return networkAccess(viewer.role) ? null : [viewer.unitId];
}

const inScope = (scope, unitId) => scope === null || scope.includes(unitId);

function snapshot(data, revision, viewer) {
  if (viewer.role === "office") return { data, revision, viewer };
  const scope = unitScope(viewer);
  const units = data.units.filter(unit => inScope(scope, unit.id));
  const tasks = data.tasks.filter(task => canSee(task, data, viewer));
  const assignees = new Set(tasks.map(task => task.personId));
  // Gestores recebem o cadastro básico da equipe do seu escopo; colaboradores, só os nomes das tarefas visíveis.
  const roster = new Set(viewer.role === "employee" ? [] :
    data.people.filter(person => inScope(scope, person.unitId)).map(person => person.id));
  const people = data.people.filter(person => roster.has(person.id) || assignees.has(person.id)).map(person => roster.has(person.id) ? {
    id: person.id, name: person.name, email: person.email, departmentId: person.departmentId ?? null, role: person.role,
    unitId: person.unitId ?? null, jobTitle: person.jobTitle ?? "", preferredShiftId: person.preferredShiftId ?? null,
    employmentStatus: person.employmentStatus ?? "Ativo"
  } : {
    id: person.id, name: person.name, departmentId: person.departmentId, role: person.role, email: ""
  });
  const departmentIds = new Set([...tasks, ...people].map(record => record.departmentId));
  const departments = viewer.role === "employee" ? data.departments.filter(dept => departmentIds.has(dept.id)) : data.departments;
  return { data: { units, tasks, people, departments, cashRoutines: [], cashDepartmentId: null }, revision, viewer };
}

async function load(db) {
  const row = await db.prepare("SELECT revisao, dados FROM tarefas_rede WHERE id = 1").first();
  if (!row) throw new HttpError(503, "Aplique a migração do módulo de tarefas.");
  return { revision: row.revisao, data: normalize(JSON.parse(row.dados)) };
}

async function persist(db, revision, data) {
  const serialized = JSON.stringify(data);
  if (encoder.encode(serialized).length > MAX_BYTES) throw new HttpError(413, "Os dados excedem o limite do piloto.");
  const result = await db.prepare(
    "UPDATE tarefas_rede SET dados = ?, revisao = revisao + 1 WHERE id = 1 AND revisao = ?"
  ).bind(serialized, revision).run();
  return result.meta.changes === 1;
}

async function readState(db, viewer) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await load(db);
    checkUnitAccess(current.data, viewer);
    const day = localDay();
    if (!current.data.cashRoutines.some(r => r.active && r.nextDay <= day)) return current;
    generateCashTasks(current.data, day);
    if (await persist(db, current.revision, current.data)) return { ...current, revision: current.revision + 1 };
  }
  throw new HttpError(409, "Houve outra atualização. Sincronize e tente novamente.");
}

async function body(request, maxBytes = MAX_BYTES + 1024) {
  if (request.headers.get("Origin") !== new URL(request.url).origin) {
    throw new HttpError(403, "Origem da gravação inválida.");
  }
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json") {
    throw new HttpError(415, "Envie dados JSON.");
  }
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, "Corpo da requisição ausente.");
  let total = 0;
  let text = "";
  const parser = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new HttpError(413, "Arquivo muito grande para o piloto.");
    }
    text += parser.decode(value, { stream: true });
  }
  try {
    const result = JSON.parse(text + parser.decode());
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error();
    return result;
  } catch {
    throw new HttpError(400, "Dados inválidos.");
  }
}

async function manageAccess(request, db, viewer) {
  if (viewer.role !== "office") throw new HttpError(403, "A gestão de acessos é reservada ao escritório.");
  if (request.method === "GET") {
    const { results } = await db.prepare(
      "SELECT email, perfil, unidade, ativo FROM tarefas_acessos ORDER BY email"
    ).all();
    return json({ users: results });
  }

  const { email: input, perfil, unidade, ativo, anterior } = await body(request);
  const email = typeof input === "string" ? input.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, "Informe um e-mail válido.");
  }
  if (email === viewer.email) throw new HttpError(403, "Você não pode alterar seu próprio acesso.");
  if (!accessRoles.includes(perfil) || ![0, 1].includes(ativo)) {
    throw new HttpError(400, "Escolha um perfil e uma situação válidos.");
  }
  if (networkAccess(perfil) ? unidade !== null : typeof unidade !== "string" || !unidade) {
    throw new HttpError(400, "Escolha uma unidade para gestor ou colaborador.");
  }
  if (unidade !== null) {
    const { data } = await load(db);
    if (!data.units.some(unit => unit.id === unidade)) throw new HttpError(400, "Unidade não cadastrada.");
  }

  // Revalida o privilégio na própria gravação para evitar que dois administradores se desativem ao mesmo tempo.
  const authorized = "EXISTS (SELECT 1 FROM tarefas_acessos WHERE email = ? AND perfil = 'office' AND ativo = 1)";
  if (request.method === "POST") {
    const result = await db.prepare(
      `INSERT INTO tarefas_acessos (email, perfil, unidade, ativo)
       SELECT ?, ?, ?, ? WHERE ${authorized}
       ON CONFLICT(email) DO NOTHING`
    ).bind(email, perfil, unidade, ativo, viewer.email).run();
    if (!result.meta.changes) throw new HttpError(409, "Este e-mail já está cadastrado ou sua permissão mudou. Atualize a lista.");
    return json({ user: { email, perfil, unidade, ativo } }, 201);
  }

  if (!anterior || !accessRoles.includes(anterior.perfil) ||
      (anterior.unidade !== null && typeof anterior.unidade !== "string") ||
      ![0, 1].includes(anterior.ativo)) throw new HttpError(400, "Atualize a lista e reabra a edição.");
  const result = await db.prepare(
    `UPDATE tarefas_acessos SET perfil = ?, unidade = ?, ativo = ?,
         sessao_versao = sessao_versao + (ativo <> ?),
         senha_token = CASE WHEN ativo <> ? THEN NULL ELSE senha_token END,
         senha_token_expira = CASE WHEN ativo <> ? THEN NULL ELSE senha_token_expira END
     WHERE email = ? AND perfil = ? AND unidade IS ? AND ativo = ? AND ${authorized}`
  ).bind(perfil, unidade, ativo, ativo, ativo, ativo, email, anterior.perfil, anterior.unidade, anterior.ativo, viewer.email).run();
  if (!result.meta.changes) throw new HttpError(409, "O acesso foi alterado em outra sessão ou sua permissão mudou. Atualize a lista.");
  return json({ user: { email, perfil, unidade, ativo } });
}

// A lista de excluídos é mantida pelo servidor: quem sai do cadastro entra nela, e só sai dela ao ser restaurado.
// Assim nenhum funcionário some de vez, mesmo que a tela envie outra lista.
function removedPeople(before, next, viewer) {
  const active = new Set(next.people.map(person => person.id));
  const now = Date.now();
  const kept = before.removedPeople.filter(person => !active.has(person.id));
  const known = new Set(kept.map(person => person.id));
  const fresh = before.people.filter(person => !active.has(person.id) && !known.has(person.id))
    .map(person => ({ ...person, removedAt: now, removedBy: viewer.email }));
  return [...kept, ...fresh];
}

async function writeState(request, db, viewer, taskId) {
  if (taskId === null && viewer.role !== "office") throw new HttpError(403, "Alteração reservada ao escritório.");
  const incoming = await body(request);
  if (!Number.isSafeInteger(incoming.revision)) throw new HttpError(400, "Dados ou revisão inválidos.");
  const current = await load(db);
  checkUnitAccess(current.data, viewer);
  if (incoming.revision !== current.revision) throw new HttpError(409, "Os dados mudaram. Feche a edição, sincronize e tente novamente.");
  let next = current.data;
  if (taskId === null) {
    if (incoming.importing && (next.tasks.length || next.people.length || next.departments.length)) {
      throw new HttpError(409, "O backup local só pode ser importado com o painel da rede vazio.");
    }
    try {
      next = normalize(incoming.data);
      if (incoming.importing) {
        const units = new Map(next.units.map(unit => [unit.id, unit]));
        for (const unit of current.data.units) units.set(unit.id, unit);
        next = normalize({ ...next, units: [...units.values()] });
      }
      const emails = next.people.map(person => person.email.trim().toLowerCase()).filter(Boolean);
      if (emails.some(email => !email.includes("@")) || new Set(emails).size !== emails.length) throw new Error();
    } catch {
      throw new HttpError(400, "Cadastros ou tarefas inválidos. Confira as unidades, os e-mails e os vínculos.");
    }
    if (current.data.units.some(unit => !next.units.some(row => row.id === unit.id && row.store === unit.store))) {
      throw new HttpError(400, "Os códigos e tipos das unidades cadastradas precisam ser preservados.");
    }
    await assertRemovable(db, current.data.people, next.people, HttpError);
    next.removedPeople = removedPeople(current.data, next, viewer);
    generateCashTasks(next, localDay());
  } else {
    const task = next.tasks.find(row => row.id === taskId);
    if (!task || !canSee(task, next, viewer)) throw new HttpError(404, "Tarefa não encontrada.");
    const { status, checklist } = incoming;
    if (!STATUSES.includes(status)) throw new HttpError(400, "Status inválido.");
    if (task.checklist) {
      if (!Array.isArray(checklist) || checklist.length !== CHECKLIST.length ||
          checklist.some(item => typeof item !== "boolean") ||
          (status === "Concluída" && !checklist.every(Boolean))) {
        throw new HttpError(400, "Confira todos os itens do checklist antes de concluir.");
      }
      task.checklist = checklist;
    } else if (checklist !== null) {
      throw new HttpError(400, "Esta tarefa não possui checklist.");
    }
    if (task.status !== status) task.completedAt = status === "Concluída" ? Date.now() : null;
    task.status = status;
  }
  if (!await persist(db, current.revision, next)) {
    throw new HttpError(409, "Os dados mudaram. Feche a edição, sincronize e tente novamente.");
  }
  if (taskId === null) await recordPeopleChanges(db, [...current.data.people, ...current.data.removedPeople], next.people, viewer.email);
  return json(snapshot(next, current.revision + 1, viewer));
}

async function schedules(request, db, viewer) {
  if (!["office", "network_manager", "manager"].includes(viewer.role)) throw new HttpError(403, "Acesso reservado à gestão.");
  const current = await load(db);
  checkUnitAccess(current.data, viewer);
  const unitId = new URL(request.url).searchParams.get("unit");
  if (!current.data.units.some(unit => unit.id === unitId && unit.store) ||
      (!networkAccess(viewer.role) && viewer.unitId !== unitId)) throw new HttpError(403, "Unidade indisponível.");
  const people = current.data.people.filter(p => p.unitId === unitId).map(p => ({
    id: p.id, name: p.name, jobTitle: p.jobTitle ?? "", employmentStatus: p.employmentStatus ?? "Ativo", preferredShiftId: p.preferredShiftId ?? null
  }));
  const unitPlans = current.data.schedules.filter(p => p.unitId === unitId);
  if (request.method === "GET") return json({ revision: current.revision, people, plans: unitPlans });
  const incoming = await body(request);
  if (incoming.revision !== current.revision) throw new HttpError(409, "Os dados mudaram. Recarregue a escala antes de salvar.");
  const plan = incoming.plan;
  try { validatePlan(plan); } catch (error) { throw new HttpError(400, error.message); }
  if (plan.unitId !== unitId) throw new HttpError(400, "Unidade incompatível.");
  const existing = unitPlans.find(p => p.month === plan.month);
  const roster = new Map(people.map(p => [p.id, p]));
  for (const row of plan.rows) {
    const person = roster.get(row.personId) ?? existing?.rows.find(r => r.personId === row.personId);
    if (!person) throw new HttpError(400, "Funcionário fora da unidade.");
    row.name = person.name;
    row.jobTitle = person.jobTitle;
    // Folgas fixas e alternadas são permitidas para todos os cargos.
  }
  try { validatePlan(plan); } catch (error) { throw new HttpError(400, error.message); }
  if (plan.status === "published" && (!plan.rows.length || analyzePlan(plan, unitPlans).issues.length)) throw new HttpError(400, "Resolva os conflitos antes de publicar.");
  current.data.schedules = current.data.schedules.filter(p => p.unitId !== unitId || p.month !== plan.month);
  current.data.schedules.push(plan);
  if (!await persist(db, current.revision, current.data)) throw new HttpError(409, "Os dados mudaram. Recarregue antes de salvar.");
  return json({ revision: current.revision + 1, people, plans: current.data.schedules.filter(p => p.unitId === unitId) });
}

async function preferences(request, db, viewer) {
  if (request.method === "GET") {
    const row = await db.prepare("SELECT tema FROM tarefas_preferencias WHERE email = ?").bind(viewer.email).first();
    return json({ theme: row?.tema ?? "light" });
  }

  const { theme } = await body(request);
  if (!["light", "dark"].includes(theme)) throw new HttpError(400, "Escolha um tema válido.");
  await db.prepare(
    "INSERT INTO tarefas_preferencias (email, tema) VALUES (?, ?) ON CONFLICT(email) DO UPDATE SET tema = excluded.tema"
  ).bind(viewer.email, theme).run();
  return json({ theme });
}

async function notes(request, db, viewer) {
  if (request.method === "GET") {
    const before = new URL(request.url).searchParams.get("before");
    if (before !== null && (!/^\d+$/.test(before) || !Number.isSafeInteger(Number(before)))) {
      throw new HttpError(400, "Página de notas inválida.");
    }
    const { results } = await db.prepare(
      `SELECT id, autor, titulo, conteudo, criada_em FROM tarefas_notas
       WHERE id < ? ORDER BY id DESC LIMIT 21`
    ).bind(before === null ? Number.MAX_SAFE_INTEGER : Number(before)).all();
    const entries = results.slice(0, 20);
    return json({ notes: entries, next: results.length > 20 ? entries.at(-1).id : null });
  }

  const input = await body(request);
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const content = typeof input.content === "string" ? input.content.trim() : "";
  if (!title || title.length > 120 || !content || content.length > 4000) {
    throw new HttpError(400, "Informe um título de até 120 caracteres e uma nota de até 4.000 caracteres.");
  }
  await db.prepare(
    "INSERT INTO tarefas_notas (autor, titulo, conteudo, criada_em) VALUES (?, ?, ?, ?)"
  ).bind(viewer.email, title, content, Date.now()).run();
  return json({ ok: true }, 201);
}

const CHAT_FILE_LIMIT = 1024 * 1024;
const CHAT_ENCODED_LIMIT = Math.ceil(CHAT_FILE_LIMIT / 3) * 4;
const CHAT_FILE_NAME = /^[^/\\\p{C}]{1,180}\.(?:pdf|xlsx?|csv|png|jpe?g|webp)$/iu;

async function chat(request, db, viewer, ctx) {
  if (request.method === "GET") {
    const params = new URL(request.url).searchParams;
    if (params.has("summary")) {
      const row = await db.prepare("SELECT MAX(id) AS latest FROM tarefas_chat").first();
      const incoming = await db.prepare(
        "SELECT MAX(id) AS latest FROM tarefas_chat WHERE autor <> ? COLLATE NOCASE"
      ).bind(viewer.email).first();
      return json({ latest: row.latest ?? 0, latestIncoming: incoming.latest ?? 0 });
    }

    const after = params.get("after");
    const cursor = after ?? params.get("before");
    if (cursor !== null && (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
      throw new HttpError(400, "Página do chat inválida.");
    }
    const page = after === null ? "id < ? ORDER BY id DESC" : "id > ? ORDER BY id ASC";
    const { results } = await db.prepare(
      `SELECT id, autor, mensagem, arquivo_nome, criada_em FROM tarefas_chat
       WHERE ${page} LIMIT 51`
    ).bind(cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor)).all();
    const messages = results.slice(0, 50);
    if (after === null) messages.reverse();
    if (!messages.length) return json({ messages, more: false });
    const { data } = await load(db);
    const people = new Map(data.people.map(person => [person.email?.trim().toLowerCase(), person]));
    const departments = new Map(data.departments.map(department => [department.id, department.name]));
    const enriched = messages.map(message => {
      const person = people.get(message.autor.trim().toLowerCase());
      return {
        ...message,
        autor_nome: person?.name ?? null,
        autor_departamento: departments.get(person?.departmentId) ?? null
      };
    });
    return json({ messages: enriched, more: results.length > 50 });
  }

  const { text, attachment, sendId } = await body(request, CHAT_ENCODED_LIMIT + 16 * 1024);
  const message = typeof text === "string" ? text.trim() : "";
  if (typeof text !== "string" || message.length > 2000 || (!message && !attachment)) {
    throw new HttpError(400, "Escreva uma mensagem de até 2.000 caracteres ou selecione um anexo.");
  }
  if (typeof sendId !== "string" || !/^[a-f0-9-]{36}$/.test(sendId)) {
    throw new HttpError(400, "Identificador de envio inválido.");
  }

  let filename = null;
  let base64 = null;
  if (attachment) {
    const { name, data } = attachment;
    if (typeof name !== "string" || !CHAT_FILE_NAME.test(name)) {
      throw new HttpError(400, "Anexe uma foto, PDF ou planilha em um formato aceito.");
    }
    if (typeof data !== "string" || !data.length || data.length > CHAT_ENCODED_LIMIT || data.length % 4 ||
        /[^A-Za-z0-9+/=]/.test(data) || data.slice(0, -2).includes("=")) {
      throw new HttpError(400, "Anexo inválido ou maior que 1 MB.");
    }
    let bytes;
    try {
      bytes = atob(data);
    } catch {
      throw new HttpError(400, "Anexo inválido.");
    }
    if (bytes.length > CHAT_FILE_LIMIT) throw new HttpError(413, "Anexe um arquivo de até 1 MB.");
    filename = name;
    base64 = data;
  }

  const inserted = await db.prepare(
    `INSERT INTO tarefas_chat (autor, envio, mensagem, arquivo_nome, arquivo_base64, criada_em)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(autor, envio) DO NOTHING`
  ).bind(viewer.email, sendId, message, filename, base64, Date.now()).run();
  // Reenvio da mesma mensagem (mesmo sendId) não notifica de novo.
  if (inserted.meta?.changes === 1) {
    const pending = (async () => {
      const { data } = await load(db);
      const person = data.people.find(row => row.email?.trim().toLowerCase() === viewer.email.toLowerCase());
      await notifyChat(db, { author: viewer.email, authorName: person?.name || viewer.email, text: message,
        hasFile: Boolean(filename), subject: new URL(request.url).origin });
    })().catch(error => console.warn("Notificações do chat não enviadas.", error?.message));
    if (ctx?.waitUntil) ctx.waitUntil(pending); else await pending;
  }
  return json({ ok: true }, 201);
}

async function chatAttachment(db, id, preview = false) {
  const row = await db.prepare(
    "SELECT arquivo_nome, arquivo_base64 FROM tarefas_chat WHERE id = ?"
  ).bind(id).first();
  if (!row?.arquivo_base64) throw new HttpError(404, "Anexo não encontrado.");
  const name = encodeURIComponent(row.arquivo_nome).replace(/['()*]/g, char => "%" + char.charCodeAt(0).toString(16));
  const bytes = Uint8Array.from(atob(row.arquivo_base64), char => char.charCodeAt(0));
  let imageType = null;
  if (bytes.length >= 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)) imageType = "image/png";
  else if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) imageType = "image/jpeg";
  else if (bytes.length >= 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
           String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") imageType = "image/webp";
  if (preview && !imageType) throw new HttpError(415, "Este anexo não tem uma prévia de imagem válida.");
  return new Response(bytes, {
    headers: {
      "Content-Type": preview ? imageType : "application/octet-stream",
      "Content-Disposition": `${preview ? "inline" : "attachment"}; filename*=UTF-8''${name}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      if (path === "/api/auth/mode" && request.method === "GET") {
        return json({ internal: env.AUTH_MODE === "internal" });
      }
      env = { ...env, DB: selectDatabase(env) };
      if (request.method === "POST" && ["/api/auth/login", "/api/auth/logout", "/api/auth/password", "/api/auth/password-link"].includes(path)) {
        return await handleAuth(request, env.DB, path, {
          body, json, HttpError, getViewer: () => getViewer(request, env), pepper: env.AUTH_PASSWORD_PEPPER
        });
      }
      const viewer = await getViewer(request, env);
      if (path === "/api/schedules" && ["GET", "PUT"].includes(request.method)) return await schedules(request, env.DB, viewer);
      if (path === "/api/chat" && ["GET", "POST"].includes(request.method)) {
        return await chat(request, env.DB, viewer, ctx);
      }
      const pushPath = /^\/api\/push\/(chave|assinar|remover)$/.exec(path);
      if (pushPath) return await pushRoute(request, env.DB, viewer, pushPath[1], { body, json, HttpError });
      const attachment = /^\/api\/chat\/(\d+)\/attachment$/.exec(path);
      if (attachment && request.method === "GET") return await chatAttachment(env.DB, Number(attachment[1]), new URL(request.url).searchParams.get("preview") === "1");
      if (path === "/api/preferences" && ["GET", "PUT"].includes(request.method)) {
        return await preferences(request, env.DB, viewer);
      }
      if (path === "/api/notes" && ["GET", "POST"].includes(request.method)) {
        return await notes(request, env.DB, viewer);
      }
      if (path === "/api/access-users" && ["GET", "POST", "PATCH"].includes(request.method)) {
        return await manageAccess(request, env.DB, viewer);
      }
      const deps = { load, persist, body, json, HttpError, snapshot, checkUnitAccess };
      if (path === "/api/people" && request.method === "POST") return await peopleRoute(request, env.DB, viewer, null, deps);
      const personPath = /^\/api\/people\/(\d+)$/.exec(path);
      if (personPath && request.method === "PATCH") return await peopleRoute(request, env.DB, viewer, Number(personPath[1]), deps);
      if (path === "/api/rh/importar" && request.method === "POST") return await hrImport(request, env.DB, viewer, deps);
      const hrPath = /^\/api\/rh\/pessoas\/(\d+)(?:\/(historico))?$/.exec(path);
      if (hrPath && ["GET", "PUT", "POST"].includes(request.method)) {
        return await hrRoute(request, env.DB, viewer, Number(hrPath[1]), hrPath[2] ?? null, deps);
      }
      const documentPath = /^\/api\/documentos(?:\/(\d+)(?:\/(arquivo|arquivar))?)?$/.exec(path);
      if (documentPath && ["GET", "POST", "PATCH"].includes(request.method)) {
        return await documentsRoute(request, env.DB, viewer, documentPath[1] ? Number(documentPath[1]) : null, documentPath[2] ?? null, deps);
      }
      const signedPath = /^\/api\/pagamentos\/assinados\/(\d+)$/.exec(path);
      if (signedPath && request.method === "GET") return await signedFile(env.DB, viewer, Number(signedPath[1]), HttpError);
      const paymentPath = /^\/api\/pagamentos(?:\/(\d+)(?:\/(pagar)|\/recibos\/(\d+)\/assinado)?)?$/.exec(path);
      if (paymentPath && ["GET", "POST", "PUT", "DELETE"].includes(request.method)) {
        const action = paymentPath[3] ? { assinado: Number(paymentPath[3]) } : paymentPath[2] ?? null;
        return await paymentsRoute(request, env.DB, viewer, paymentPath[1] ? Number(paymentPath[1]) : null, action, deps);
      }
      if (path === "/api/state" && request.method === "GET") {
        const current = await readState(env.DB, viewer);
        return json(snapshot(current.data, current.revision, viewer));
      }
      if (path === "/api/state" && request.method === "PUT") return await writeState(request, env.DB, viewer, null);
      const task = /^\/api\/tasks\/(\d+)$/.exec(path);
      if (task && request.method === "PATCH") return await writeState(request, env.DB, viewer, Number(task[1]));
      return json({ error: "Rota não encontrada." }, 404);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      if (/no such table: tarefas_rh_/.test(String(error?.message))) {
        return json({ error: "As tabelas de RH ainda não existem no banco. Aplique a migração 0007_rh_funcionarios.sql (veja o README)." }, 503);
      }
      if (/no such table: tarefas_push/.test(String(error?.message))) {
        return json({ error: "As notificações ainda não foram instaladas no banco. Aplique a migração 0011_notificacoes_push.sql (veja o README)." }, 503);
      }
      if (/no such table: tarefas_documentos/.test(String(error?.message))) {
        return json({ error: "A tabela de documentos ainda não existe no banco. Aplique a migração 0010_documentos_unidades.sql (veja o README)." }, 503);
      }
      if (/no such table: tarefas_pagamentos_assinados/.test(String(error?.message))) {
        return json({ error: "A tabela de recibos assinados ainda não existe no banco. Aplique a migração 0009_pagamentos_assinados.sql (veja o README)." }, 503);
      }
      if (/no such table: tarefas_pagamentos/.test(String(error?.message))) {
        return json({ error: "A tabela de pagamentos ainda não existe no banco. Aplique a migração 0008_pagamentos.sql (veja o README)." }, 503);
      }
      // Só a mensagem do erro, sem dados da requisição. Mensagens de SQL não incluem os valores gravados.
      console.error("Falha no módulo de tarefas:", request.method, path, error?.name, String(error?.message ?? "").slice(0, 300));
      return json({ error: "O painel não conseguiu acessar os dados da rede." }, 500);
    }
  }
};
