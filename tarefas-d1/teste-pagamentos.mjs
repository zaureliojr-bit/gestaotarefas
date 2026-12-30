// Pagamentos com recibo: permissões, lotes, cópia dos dados e histórico do funcionário. SQLite em memória.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "./worker.mjs";
import { amountInWords } from "./public/model.mjs";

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


// Valor por extenso dos recibos.
assert.equal(amountInWords(125050), "mil duzentos e cinquenta reais e cinquenta centavos");
assert.equal(amountInWords(120000), "mil e duzentos reais");
assert.equal(amountInWords(10000), "cem reais");
assert.equal(amountInWords(10100), "cento e um reais");
assert.equal(amountInWords(100), "um real");
assert.equal(amountInWords(1), "um centavo");
assert.equal(amountInWords(2100000), "vinte e um mil reais");
assert.equal(amountInWords(100000000), "um milhão de reais");
assert.equal(amountInWords(123456789), "um milhão duzentos e trinta e quatro mil quinhentos e sessenta e sete reais e oitenta e nove centavos");
assert.equal(amountInWords(0), "");

// Cadastro com razão social e cidade da unidade.
const initial = await state("office");
const data = structuredClone(initial.data);
Object.assign(data.units[0], { cnpj: "11222333000181", address: "Rua Exemplo, 100", legalName: "Drogaria Exemplo Ltda", city: "Diadema-SP" });
data.departments = [{ id: 1, name: "Atendimento", description: "" }];
data.people = [
  { id: 1, name: "Ana", email: "", departmentId: 1, role: "Funcionário", unitId: "vila-sao-pedro", jobTitle: "Caixa", employmentStatus: "Ativo", preferredShiftId: null },
  { id: 2, name: "Bruno", email: "", departmentId: 1, role: "Funcionário", unitId: "parque-sao-bernardo", jobTitle: "Farmacêutico", employmentStatus: "Ativo", preferredShiftId: null },
  { id: 3, name: "Caio", email: "", departmentId: 1, role: "Funcionário", unitId: "vila-sao-pedro", jobTitle: "Caixa", employmentStatus: "Ativo", preferredShiftId: null }
];
assert.equal((await call("office", "state", "PUT", { revision: initial.revision, data: { ...data, units: [{ ...data.units[0], city: "x".repeat(81) }, ...data.units.slice(1)] } })).status, 400);
let saved = await call("office", "state", "PUT", { revision: initial.revision, data });
assert.equal(saved.status, 200);
assert.equal(saved.body.data.units[0].legalName, "Drogaria Exemplo Ltda");
assert.equal(saved.body.data.units[1].city, "");
assert.equal((await call("office", "rh/pessoas/1", "PUT", { cpf: "529.982.247-25", admissao: null })).status, 200);

// Somente o escritório vê e grava pagamentos.
const lote = { dataRecibo: "2026-12-30", referente: "Prêmio por Performance.", itens: [
  { pessoaId: 1, valor: 125050 }, { pessoaId: 2, valor: 30000, referente: "Prêmio de vendas." }
] };
for (const who of ["rede", "gestorA", "equipeA"]) {
  assert.equal((await call(who, "pagamentos")).status, 403);
  assert.equal((await call(who, "pagamentos", "POST", lote)).status, 403);
}
assert.equal((await call("gestorA", "rh/pessoas/1")).status, 403);

// Validação do lote.
const bad = async (change, status = 400) => assert.equal((await call("office", "pagamentos", "POST", { ...lote, ...change })).status, status);
await bad({ dataRecibo: "2026-13-01" });
await bad({ referente: "" });
await bad({ itens: [] });
await bad({ itens: [{ pessoaId: 1, valor: 0 }] });
await bad({ itens: [{ pessoaId: 1, valor: 12.5 }] });
await bad({ itens: [{ pessoaId: 99, valor: 100 }] });
await bad({ itens: [{ pessoaId: 1, valor: 100 }, { pessoaId: 1, valor: 200 }] });
assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM tarefas_pagamentos").get().n, 0);

// Criação: o recibo copia nome, CPF e dados da unidade pagadora.
const created = await call("office", "pagamentos", "POST", lote);
assert.equal(created.status, 201);
const batch = created.body;
assert.deepEqual([batch.situacao, batch.quantidade, batch.total, batch.versao], ["rascunho", 2, 155050, 1]);
assert.deepEqual(batch.itens[0], {
  seq: 1, pessoaId: 1, nome: "Ana", cpf: "52998224725", unitId: "vila-sao-pedro", unidade: "Vila São Pedro",
  razaoSocial: "Drogaria Exemplo Ltda", cnpj: "11222333000181", endereco: "Rua Exemplo, 100", cidade: "Diadema-SP",
  valor: 125050, referente: "Prêmio por Performance."
});
assert.deepEqual([batch.itens[1].cpf, batch.itens[1].razaoSocial, batch.itens[1].referente], [null, "Parque São Bernardo", "Prêmio de vendas."]);

// Edição do rascunho com controle de versão.
const edit = { ...lote, versao: 1, itens: [{ pessoaId: 1, valor: 100000 }, { pessoaId: 3, valor: 5000 }] };
let updated = await call("office", "pagamentos/" + batch.id, "PUT", edit);
assert.equal(updated.status, 200);
assert.deepEqual([updated.body.versao, updated.body.total, updated.body.itens.map(i => i.nome)], [2, 105000, ["Ana", "Caio"]]);
assert.equal((await call("office", "pagamentos/" + batch.id, "PUT", edit)).status, 409);

// Histórico do funcionário no RH.
let profile = (await call("office", "rh/pessoas/1")).body;
assert.deepEqual(profile.pagamentos.map(p => [p.lote, p.seq, p.valor, p.situacao, p.referente]), [[batch.id, 1, 100000, "rascunho", "Prêmio por Performance."]]);
assert.deepEqual((await call("office", "rh/pessoas/2")).body.pagamentos, []);

// Quem tem pagamento não pode ser excluído do cadastro.
const current = await state("office");
const without = { ...current.data, people: current.data.people.filter(p => p.id !== 3) };
const removal = await call("office", "state", "PUT", { revision: current.revision, data: without });
assert.equal(removal.status, 409);
assert.match(removal.body.error, /Caio tem histórico de RH ou pagamentos/);

// Marcado como pago, o lote fica fechado: não muda nem é excluído, nem pelo banco.
assert.equal((await call("office", "pagamentos/" + batch.id + "/pagar", "POST", { versao: 1 })).status, 409);
const paid = await call("office", "pagamentos/" + batch.id + "/pagar", "POST", { versao: 2 });
assert.equal(paid.status, 200);
assert.deepEqual([paid.body.situacao, paid.body.pagoPor], ["pago", "office@example.com"]);
const closed = await call("office", "pagamentos/" + batch.id, "PUT", { ...edit, versao: 3 });
assert.equal(closed.status, 409);
assert.match(closed.body.error, /já foi marcado como pago/);
assert.equal((await call("office", "pagamentos/" + batch.id, "DELETE", { versao: 3 })).status, 409);
assert.throws(() => sql.prepare("UPDATE tarefas_pagamentos SET total_centavos = 1 WHERE id = ?").run(batch.id), /Lote pago não pode ser alterado/);
assert.throws(() => sql.prepare("DELETE FROM tarefas_pagamentos WHERE id = ?").run(batch.id), /Lote pago não pode ser excluído/);

// Mudança no cadastro depois do pagamento não altera o recibo guardado.
const later = await state("office");
const renamed = structuredClone(later.data);
renamed.people[0].name = "Ana Souza";
renamed.units[0].legalName = "Outra Razão";
assert.equal((await call("office", "state", "PUT", { revision: later.revision, data: renamed })).status, 200);
const reread = (await call("office", "pagamentos/" + batch.id)).body;
assert.deepEqual([reread.itens[0].nome, reread.itens[0].razaoSocial], ["Ana", "Drogaria Exemplo Ltda"]);

// Recibos assinados: só em lote pago, só o escritório, foto ou PDF de até 1 MB; envio novo substitui o anterior.
const b64 = bytes => Buffer.from(bytes).toString("base64");
const jpeg = b64([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
const pdf = b64(Buffer.from("%PDF-1.4\n%teste"));
const signedPath = n => `pagamentos/${batch.id}/recibos/${n}/assinado`;
assert.equal((await call("gestorA", signedPath(1), "POST", { arquivo: jpeg })).status, 403);
assert.equal((await call("office", signedPath(3), "POST", { arquivo: jpeg })).status, 404);
assert.equal((await call("office", signedPath(1), "POST", { arquivo: b64(Buffer.from("<script>")) })).status, 415);
assert.equal((await call("office", signedPath(1), "POST", { arquivo: "não é base64" })).status, 400);
assert.equal((await call("office", signedPath(1), "POST", { arquivo: b64(Buffer.alloc(1024 * 1024 + 1, 255)) })).status, 413);
let signed = await call("office", signedPath(1), "POST", { arquivo: jpeg });
assert.equal(signed.status, 201);
assert.deepEqual(signed.body.assinados.map(a => [a.seq, a.tipo, a.substituido]), [[1, "image/jpeg", false]]);
signed = await call("office", signedPath(1), "POST", { arquivo: pdf });
assert.deepEqual(signed.body.assinados.map(a => [a.seq, a.tipo, a.substituido]), [[1, "image/jpeg", true], [1, "application/pdf", false]]);
const latest = signed.body.assinados.at(-1).id;
const file = await worker.fetch(new Request(domain + "/api/pagamentos/assinados/" + latest, { headers: { "Cf-Access-Jwt-Assertion": auth.office } }), env);
assert.deepEqual([file.status, file.headers.get("Content-Type"), Buffer.from(await file.arrayBuffer()).toString("base64")], [200, "application/pdf", pdf]);
assert.match(file.headers.get("Content-Disposition"), /^attachment; filename="recibo-\d+-1-assinado.pdf"$/);
const image = await worker.fetch(new Request(domain + "/api/pagamentos/assinados/" + signed.body.assinados[0].id, { headers: { "Cf-Access-Jwt-Assertion": auth.office } }), env);
assert.deepEqual([image.headers.get("Content-Type"), image.headers.get("Content-Disposition").split(";")[0]], ["image/jpeg", "inline"]);
const denied = await worker.fetch(new Request(domain + "/api/pagamentos/assinados/" + latest, { headers: { "Cf-Access-Jwt-Assertion": auth.rede } }), env);
assert.equal(denied.status, 403);
assert.throws(() => sql.prepare("DELETE FROM tarefas_pagamentos_assinados").run(), /não pode ser excluído/);
assert.throws(() => sql.prepare("UPDATE tarefas_pagamentos_assinados SET tipo = 'image/png'").run(), /não pode ser alterado/);
profile = (await call("office", "rh/pessoas/1")).body;
assert.equal(profile.pagamentos[0].assinado, latest);

// Rascunho pode ser excluído; a lista traz o total pago por mês e unidade.
const draft = (await call("office", "pagamentos", "POST", { ...lote, dataRecibo: "2026-11-30", itens: [{ pessoaId: 2, valor: 7000 }] })).body;
assert.equal((await call("office", "pagamentos/" + draft.id, "DELETE", { versao: 9 })).status, 409);
assert.equal((await call("office", `pagamentos/${draft.id}/recibos/1/assinado`, "POST", { arquivo: jpeg })).status, 409);
const list = (await call("office", "pagamentos")).body;
assert.deepEqual(list.lotes.map(l => [l.id, l.situacao, l.assinados]), [[batch.id, "pago", 1], [draft.id, "rascunho", 0]]);
assert.equal(list.lotes[0].itens, undefined);
assert.deepEqual(list.resumo, [
  { mes: "2026-12", unidade: "Vila São Pedro", quantidade: 2, total: 105000 }
]);
assert.equal((await call("office", "pagamentos/" + draft.id, "DELETE", { versao: 1 })).status, 200);
assert.equal((await call("office", "pagamentos/" + draft.id)).status, 404);

console.log("teste-pagamentos: ok");
