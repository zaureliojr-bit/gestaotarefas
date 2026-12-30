// Documentos das unidades: permissões por perfil, envio em partes, versões, arquivamento. SQLite em memória.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "./worker.mjs";


const sql = new DatabaseSync(":memory:");
for (const file of readdirSync(new URL("./migrations/", import.meta.url)).sort()) {
  sql.exec(readFileSync(new URL("./migrations/" + file, import.meta.url), "utf8"));
}
const accounts = {
  office: ["office@example.com", "office", null],
  rede: ["rede@example.com", "network_manager", null],
  gestorA: ["gestor-a@example.com", "manager", "vila-sao-pedro"],
  gestorB: ["gestor-b@example.com", "manager", "parque-sao-bernardo"],
  equipeA: ["equipe-a@example.com", "employee", "vila-sao-pedro"]
};
const insert = sql.prepare("INSERT INTO tarefas_acessos (email, perfil, unidade) VALUES (?, ?, ?)");
for (const row of Object.values(accounts)) insert.run(...row);

const DB = {
  prepare(query) {
    const stmt = sql.prepare(query);
    function bind(...args) {
      return {
        first: async () => stmt.get(...args) ?? null,
        all: async () => ({ results: stmt.all(...args) }),
        run: async () => ({ meta: { changes: Number(stmt.run(...args).changes) } })
      };
    }
    return { ...bind(), bind };
  }
};
const env = { DB, ACCESS_TEAM_URL: "https://teste.cloudflareaccess.com", ACCESS_AUD: "tarefas" };
const keys = await crypto.subtle.generateKey({
  name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256"
}, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
globalThis.fetch = async () => Response.json({ keys: [{ ...jwk, kid: "teste" }] });

async function token(email) {
  const part = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwt = part({ alg: "RS256", kid: "teste" }) + "." + part({
    iss: env.ACCESS_TEAM_URL, aud: [env.ACCESS_AUD], exp: Date.now() / 1000 + 300, email
  });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, Buffer.from(jwt));
  return jwt + "." + Buffer.from(sig).toString("base64url");
}
const auth = Object.fromEntries(await Promise.all(Object.entries(accounts).map(async ([name, [email]]) => [name, await token(email)])));
const domain = "https://tarefas.example.com";
async function call(who, path, method = "GET", payload) {
  const headers = { Origin: domain, "Cf-Access-Jwt-Assertion": auth[who] };
  if (payload) headers["Content-Type"] = "application/json";
  const response = await worker.fetch(new Request(domain + "/api/" + path, {
    method, headers, body: payload ? JSON.stringify(payload) : undefined
  }), env);
  return { status: response.status, body: await response.json() };
}
const state = async who => (await call(who, "state")).body;


const initial = await state("office");
const data = structuredClone(initial.data);
data.departments = [{ id: 1, name: "Atendimento", description: "" }];
assert.equal((await call("office", "state", "PUT", { revision: initial.revision, data })).status, 200);

const b64 = bytes => Buffer.from(bytes).toString("base64");
const pdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(1_500_000, 65)]);
const doc = (change = {}) => ({ unitId: "vila-sao-pedro", titulo: "Alvará 2026", categoria: "Alvará de funcionamento",
  validade: "2027-03-31", restrito: false, nomeArquivo: "alvara.pdf", arquivo: b64(pdf), ...change });
const raw = async (who, path) => worker.fetch(new Request(domain + "/api/" + path, { headers: { "Cf-Access-Jwt-Assertion": auth[who] } }), env);

// Quem envia: escritório em qualquer unidade; gestor só na própria; gestor de rede e colaborador, não.
assert.equal((await call("equipeA", "documentos", "POST", doc())).status, 403);
assert.equal((await call("rede", "documentos", "POST", doc())).status, 403);
assert.equal((await call("gestorB", "documentos", "POST", doc())).status, 403);
// Validação.
const bad = async (change, status = 400) => assert.equal((await call("office", "documentos", "POST", doc(change))).status, status);
await bad({ titulo: "" });
await bad({ categoria: "Qualquer" });
await bad({ validade: "2027-02-30" });
await bad({ unitId: "nao-existe" });
await bad({ nomeArquivo: "alvara.exe" });
await bad({ arquivo: "%%%" });
await bad({ arquivo: b64(Buffer.from("<html>")) }, 415);
await bad({ arquivo: b64(Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(4 * 1024 * 1024)])) }, 413);
assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM tarefas_documentos").get().n, 0);

// Envio em partes: 1,5 MB vira 3 partes e volta igual.
const sent = await call("office", "documentos", "POST", doc());
assert.equal(sent.status, 201);
assert.deepEqual([sent.body.unitId, sent.body.tipo, sent.body.tamanho, sent.body.restrito], ["vila-sao-pedro", "application/pdf", pdf.length, false]);
assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM tarefas_documentos_partes WHERE documento_id = ?").get(sent.body.id).n, 3);
let file = await raw("equipeA", `documentos/${sent.body.id}/arquivo`);
assert.deepEqual([file.status, file.headers.get("Content-Type"), file.headers.get("Content-Disposition")], [200, "application/pdf", "inline; filename*=UTF-8''alvara.pdf"]);
assert.ok(Buffer.from(await file.arrayBuffer()).equals(pdf));
assert.match((await raw("office", `documentos/${sent.body.id}/arquivo?baixar=1`)).headers.get("Content-Disposition"), /^attachment/);

// Gestor envia na própria loja, com documento restrito à gestão.
const restricted = await call("gestorA", "documentos", "POST", doc({ titulo: "Contrato de locação", categoria: "Contrato de locação", validade: null, restrito: true, nomeArquivo: "contrato.png", arquivo: b64([137, 80, 78, 71, 13, 10, 26, 10, 0]) }));
assert.equal(restricted.status, 201);
const png = await raw("gestorA", `documentos/${restricted.body.id}/arquivo`);
assert.deepEqual([png.headers.get("Content-Type"), png.headers.get("Content-Security-Policy")?.startsWith("sandbox")], ["image/png", true]);
const other = await call("office", "documentos", "POST", doc({ unitId: "parque-sao-bernardo", titulo: "Cartão CNPJ", categoria: "Cartão CNPJ", validade: null }));

// Quem vê: rede e escritório, tudo; gestor, a própria loja; colaborador, a própria loja sem os restritos.
const ids = async who => (await call(who, "documentos")).body.documentos.map(d => d.id).sort((a, b) => a - b);
assert.deepEqual(await ids("office"), [sent.body.id, restricted.body.id, other.body.id]);
assert.deepEqual(await ids("rede"), [sent.body.id, restricted.body.id, other.body.id]);
assert.deepEqual(await ids("gestorA"), [sent.body.id, restricted.body.id]);
assert.deepEqual(await ids("gestorB"), [other.body.id]);
assert.deepEqual(await ids("equipeA"), [sent.body.id]);
assert.equal((await raw("equipeA", `documentos/${restricted.body.id}/arquivo`)).status, 404);
assert.equal((await raw("gestorA", `documentos/${other.body.id}/arquivo`)).status, 404);
assert.equal((await call("gestorA", "documentos?arquivados=1")).status, 403);

// Edição dos dados: escritório ou gestor da loja.
assert.equal((await call("gestorB", `documentos/${sent.body.id}`, "PATCH", { titulo: "x", categoria: "Outros" })).status, 404);
assert.equal((await call("rede", `documentos/${sent.body.id}`, "PATCH", { titulo: "x", categoria: "Outros" })).status, 403);
const edited = await call("gestorA", `documentos/${sent.body.id}`, "PATCH", { titulo: "Alvará de funcionamento 2026", categoria: "Alvará de funcionamento", validade: "2027-04-30" });
assert.deepEqual([edited.status, edited.body.titulo, edited.body.validade, edited.body.atualizadoPor], [200, "Alvará de funcionamento 2026", "2027-04-30", "gestor-a@example.com"]);

// Nova versão arquiva a anterior, que continua disponível para o escritório.
assert.equal((await call("gestorB", "documentos", "POST", doc({ substitui: sent.body.id }))).status, 404);
const renewed = await call("gestorA", "documentos", "POST", doc({ substitui: sent.body.id, unitId: "parque-sao-bernardo", titulo: "Alvará 2027", validade: "2028-03-31", arquivo: b64(Buffer.from("%PDF-1.7 nova")) }));
assert.deepEqual([renewed.status, renewed.body.unitId, renewed.body.substitui], [201, "vila-sao-pedro", sent.body.id]);
assert.equal((await call("gestorA", "documentos", "POST", doc({ substitui: sent.body.id }))).status, 409);
assert.deepEqual(await ids("equipeA"), [renewed.body.id]);
const archived = (await call("office", "documentos?arquivados=1")).body.documentos;
assert.deepEqual(archived.map(d => [d.id, d.arquivadoPor]), [[sent.body.id, "gestor-a@example.com"]]);
assert.equal((await raw("office", `documentos/${sent.body.id}/arquivo`)).status, 200);

// Arquivar: só o escritório. O banco não deixa excluir documento nem alterar o arquivo.
assert.equal((await call("gestorB", `documentos/${other.body.id}/arquivar`, "POST", {})).status, 403);
const out = await call("office", `documentos/${other.body.id}/arquivar`, "POST", {});
assert.deepEqual([out.status, Boolean(out.body.arquivadoEm)], [200, true]);
assert.deepEqual(await ids("gestorB"), []);
assert.equal((await call("office", `documentos/${other.body.id}`, "PATCH", { titulo: "x", categoria: "Outros" })).status, 409);
assert.throws(() => sql.prepare("DELETE FROM tarefas_documentos").run(), /não pode ser excluído/);
assert.throws(() => sql.prepare("DELETE FROM tarefas_documentos_partes").run(), /não pode ser excluído/);
assert.throws(() => sql.prepare("UPDATE tarefas_documentos_partes SET dados_base64 = ''").run(), /não pode ser alterado/);

// Documento incompleto (envio interrompido) não aparece nem pode ser baixado.
sql.prepare(`INSERT INTO tarefas_documentos (unidade, titulo, categoria, restrito, nome_arquivo, tipo, tamanho, partes, enviado_por, enviado_em, atualizado_por, atualizado_em)
  VALUES ('vila-sao-pedro', 'Pela metade', 'Outros', 0, 'x.pdf', 'application/pdf', 10, 2, 'office@example.com', 1, 'office@example.com', 1)`).run();
const half = sql.prepare("SELECT MAX(id) AS id FROM tarefas_documentos").get().id;
assert.ok(!(await ids("office")).includes(half));
assert.equal((await raw("office", `documentos/${half}/arquivo`)).status, 404);

console.log("teste-documentos: ok");
