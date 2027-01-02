// Permissões por loja e dados de RH. Usa SQLite em memória e contas fictícias.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "./worker.mjs";
import { localDay, cleanCpf, cleanCnpj, importEmployees } from "./public/model.mjs";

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
const today = localDay();

// Validadores compartilhados.
assert.equal(cleanCpf("529.982.247-25"), "52998224725");
assert.equal(cleanCpf("529.982.247-24"), null);
assert.equal(cleanCpf("111.111.111-11"), null);
assert.equal(cleanCnpj("11.222.333/0001-81"), "11222333000181");
assert.equal(cleanCnpj("11.222.333/0001-80"), null);

// Cargo com outra grafia não é tratado como mudança na importação.
{
  const sample = { people: [{ id: 1, name: "Ana", email: "", unitId: "u1", jobTitle: "Farmacêutico" }] };
  const result = importEmployees(sample, [{ name: "ANA", unit: "Loja", jobTitle: "FARMACEUTICO", email: "" }], new Map([["Loja", "u1"]]));
  assert.deepEqual([result.skipped, sample.people[0].jobTitle], [1, "Farmacêutico"]);
}

// Quem está em outra unidade e não tem e-mail é a mesma pessoa: a importação muda a unidade, sem duplicar.
{
  const units = new Map([["PRUDENTE", "prudente"], ["MENEZES", "menezes"]]);
  const sample = { people: [{ id: 7, name: "MARIA DO CARMO XAVIER", email: "", unitId: "escritorio", jobTitle: "ESCRITORIO" }] };
  const result = importEmployees(sample, [{ name: "Maria do Carmo Xavier", email: "", unit: "PRUDENTE", jobTitle: "ESCRITORIO" }], units);
  assert.deepEqual([result.imported, result.updated], [0, 1]);
  assert.deepEqual(sample.people.map(p => [p.id, p.unitId]), [[7, "prudente"]]);
  // Dois cadastros com o mesmo nome em outras unidades: não dá para saber qual é; vai para conflitos e nada é criado.
  const twins = { people: [{ id: 1, name: "JOSE SILVA", email: "", unitId: "a", jobTitle: "" }, { id: 2, name: "JOSE SILVA", email: "", unitId: "b", jobTitle: "" }] };
  const both = importEmployees(twins, [{ name: "JOSE SILVA", email: "", unit: "MENEZES", jobTitle: "" }], units);
  assert.deepEqual([both.imported, both.conflicts], [0, ["JOSE SILVA"]]);
  assert.equal(twins.people.length, 2);
  // Mesmo nome, mas e-mails diferentes: são pessoas diferentes, e a nova é criada.
  const other = { people: [{ id: 1, name: "ANA LIMA", email: "ana1@example.com", unitId: "a", jobTitle: "" }] };
  assert.equal(importEmployees(other, [{ name: "ANA LIMA", email: "ana2@example.com", unit: "MENEZES", jobTitle: "" }], units).imported, 1);
}

// Cadastro inicial pelo escritório, com CNPJ e endereço da loja.
const initial = await state("office");
const data = structuredClone(initial.data);
data.units[0].cnpj = "11222333000181";
data.units[0].address = "Rua Exemplo, 100";
data.departments = [{ id: 1, name: "Atendimento", description: "" }];
data.people = [
  { id: 1, name: "Ana", email: "ana@example.com", departmentId: 1, role: "Funcionário", unitId: "vila-sao-pedro", jobTitle: "Atendente", employmentStatus: "Ativo", preferredShiftId: null },
  { id: 2, name: "Bruno", email: "bruno@example.com", departmentId: 1, role: "Funcionário", unitId: "parque-sao-bernardo", jobTitle: "Farmacêutico", employmentStatus: "Ativo", preferredShiftId: null }
];
assert.equal((await call("office", "state", "PUT", { revision: initial.revision, data: { ...data, units: [{ ...data.units[0], cnpj: "11222333000180" }, ...data.units.slice(1)] } })).status, 400);
let saved = await call("office", "state", "PUT", { revision: initial.revision, data });
assert.equal(saved.status, 200);
assert.equal(saved.body.data.units[0].cnpj, "11222333000181");
assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM tarefas_rh_unidades WHERE origem = 'cadastro'").get().n, 2);
assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM tarefas_rh_cargos WHERE origem = 'cadastro'").get().n, 2);

// Cada gestor recebe só a equipe da própria loja; o gestor de rede, todas; o colaborador, nenhuma.
let viewA = await state("gestorA");
assert.deepEqual(viewA.data.people.map(p => p.id), [1]);
assert.equal(viewA.data.people[0].email, "ana@example.com");
assert.deepEqual(viewA.data.units.map(u => u.id), ["vila-sao-pedro"]);
assert.deepEqual((await state("gestorB")).data.people.map(p => p.id), [2]);
assert.deepEqual((await state("rede")).data.people.map(p => p.id), [1, 2]);
assert.deepEqual((await state("equipeA")).data.people, []);

// O gestor edita dados básicos só na sua loja, sem mudar unidade nem cargo.
let revision = viewA.revision;
assert.equal((await call("gestorA", "people/2", "PATCH", { revision, person: { name: "Outro" } })).status, 404);
assert.equal((await call("gestorA", "people/1", "PATCH", { revision, person: { unitId: "parque-sao-bernardo" } })).status, 403);
assert.equal((await call("gestorA", "people/1", "PATCH", { revision, person: { jobTitle: "Gerente" } })).status, 403);
assert.equal((await call("gestorA", "people/1", "PATCH", { revision, person: { departmentId: 99 } })).status, 400);
assert.equal((await call("gestorA", "people/1", "PATCH", { revision, person: { salario: 1 } })).status, 400);
assert.equal((await call("rede", "people/1", "PATCH", { revision, person: { name: "Ana" } })).status, 403);
assert.equal((await call("equipeA", "people/1", "PATCH", { revision, person: { name: "Ana" } })).status, 403);
assert.equal((await call("gestorA", "people/1", "PATCH", { revision: revision - 1, person: { name: "Ana" } })).status, 409);
let edited = await call("gestorA", "people/1", "PATCH", {
  revision, person: { name: "Ana Souza", preferredShiftId: 2, unitId: "vila-sao-pedro", jobTitle: "Atendente" }
});
assert.equal(edited.status, 200);
assert.equal(edited.body.data.people[0].name, "Ana Souza");
assert.equal(edited.body.data.people[0].preferredShiftId, 2);
revision = edited.body.revision;
assert.equal((await call("gestorA", "people", "POST", { revision, person: { name: "Carla", unitId: "parque-sao-bernardo" } })).status, 403);
assert.equal((await call("gestorA", "people", "POST", { revision, person: { name: "Carla", email: "bruno@example.com" } })).status, 409);
const created = await call("gestorA", "people", "POST", { revision, person: { name: "Carla", jobTitle: "Caixa", email: "" } });
assert.equal(created.status, 201);
const carla = created.body.data.people.find(p => p.name === "Carla");
assert.equal(carla.unitId, "vila-sao-pedro");
assert.equal(sql.prepare("SELECT cargo FROM tarefas_rh_cargos WHERE pessoa_id = ?").get(carla.id).cargo, "Caixa");
assert.equal((await call("rede", "people", "POST", { revision: created.body.revision, person: { name: "X" } })).status, 403);

// Dados de RH: somente o escritório.
for (const who of ["rede", "gestorA", "equipeA"]) {
  assert.equal((await call(who, "rh/pessoas/1")).status, 403);
  assert.equal((await call(who, "rh/pessoas/1", "PUT", { cpf: "52998224725" })).status, 403);
  assert.equal((await call(who, "rh/pessoas/1/historico", "POST", { tipo: "salario", valor: 1, inicio: today, motivo: "x" })).status, 403);
}
assert.equal((await call("office", "rh/pessoas/99")).status, 404);
assert.equal((await call("office", "rh/pessoas/1", "PUT", { cpf: "529.982.247-24", admissao: "2025-03-10" })).status, 400);
assert.equal((await call("office", "rh/pessoas/1", "PUT", { cpf: "529.982.247-25", admissao: "2025-02-30" })).status, 400);
let profile = await call("office", "rh/pessoas/1", "PUT", { cpf: "529.982.247-25", admissao: "2025-03-10" });
assert.equal(profile.status, 200);
assert.equal(profile.body.cadastro.cpf, "52998224725");
assert.equal(profile.body.cadastro.admissao, "2025-03-10");
assert.equal((await call("office", "rh/pessoas/2", "PUT", { cpf: "52998224725", admissao: null })).status, 409);
// O CPF não aparece no estado geral da rede, nem para o escritório.
assert.ok(!JSON.stringify(await state("office")).includes("52998224725"));

// Histórico de salário: valores antigos e futuros ficam guardados; o vigente é o da data mais recente até hoje.
const history = (payload, who = "office") => call(who, "rh/pessoas/1/historico", "POST", payload);
assert.equal((await history({ tipo: "salario", valor: 0, inicio: "2025-03-10", motivo: "Admissão" })).status, 400);
assert.equal((await history({ tipo: "salario", valor: 180000, inicio: "2025-03-10", motivo: "" })).status, 400);
assert.equal((await history({ tipo: "salario", valor: 180000, inicio: "2025-03-10", motivo: "Admissão" })).status, 200);
assert.equal((await history({ tipo: "salario", valor: 195000, inicio: "2026-01-01", motivo: "Reajuste" })).status, 200);
profile = await history({ tipo: "salario", valor: 210000, inicio: "2099-01-01", motivo: "Reajuste programado" });
assert.equal(profile.body.historico.salario.length, 3);
assert.equal(profile.body.vigente.salario, 195000);

// Cargo e unidade: datas futuras ainda não são aceitas.
assert.equal((await history({ tipo: "cargo", valor: "Gerente", inicio: "2099-01-01", motivo: "Promoção" })).status, 400);
assert.equal((await history({ tipo: "unidade", valor: "inexistente", inicio: today, motivo: "Transferência" })).status, 400);

// Transferência: o histórico guarda a loja anterior e o cadastro passa para a nova loja.
profile = await history({ tipo: "unidade", valor: "parque-sao-bernardo", inicio: today, motivo: "Transferência" });
assert.equal(profile.status, 200);
assert.deepEqual(profile.body.historico.unidade.map(row => row.valor), ["vila-sao-pedro", "parque-sao-bernardo"]);
assert.equal(profile.body.vigente.unidade, "parque-sao-bernardo");
assert.ok(!(await state("gestorA")).data.people.some(p => p.id === 1));
assert.ok((await state("gestorB")).data.people.some(p => p.id === 1));
// Registro retroativo mais antigo não muda o valor vigente.
profile = await history({ tipo: "unidade", valor: "escritorio", inicio: "2024-01-01", motivo: "Lançamento antigo", correcao: true });
assert.equal(profile.body.vigente.unidade, "parque-sao-bernardo");
assert.equal(profile.body.historico.unidade[0].origem, "correcao");

// Alterar cargo pelo cadastro do escritório também gera histórico, sem apagar o anterior.
let office = await state("office");
const next = structuredClone(office.data);
next.people.find(p => p.id === 2).jobTitle = "Farmacêutico responsável";
assert.equal((await call("office", "state", "PUT", { revision: office.revision, data: next })).status, 200);
assert.deepEqual(sql.prepare("SELECT cargo, origem FROM tarefas_rh_cargos WHERE pessoa_id = 2 ORDER BY id").all().map(r => [r.cargo, r.origem]),
  [["Farmacêutico", "cadastro"], ["Farmacêutico responsável", "alteracao"]]);

// Funcionário antigo, sem histórico: o valor anterior vira o registro inicial.
office = await state("office");
const legacy = structuredClone(office.data);
legacy.people.push({ id: 50, name: "Diego", email: "", departmentId: 1, role: "Funcionário", unitId: "vila-sao-pedro", jobTitle: "Atendente", employmentStatus: "Ativo", preferredShiftId: null });
sql.prepare("UPDATE tarefas_rede SET dados = ?, revisao = revisao + 1 WHERE id = 1").run(JSON.stringify(legacy));
office = await state("office");
const moved = structuredClone(office.data);
moved.people.find(p => p.id === 50).unitId = "parque-sao-bernardo";
assert.equal((await call("office", "state", "PUT", { revision: office.revision, data: moved })).status, 200);
assert.deepEqual(sql.prepare("SELECT unidade, data_inicio, origem FROM tarefas_rh_unidades WHERE pessoa_id = 50 ORDER BY id").all().map(r => [r.unidade, r.data_inicio, r.origem]),
  [["vila-sao-pedro", null, "inicial"], ["parque-sao-bernardo", today, "alteracao"]]);

// O histórico não pode ser alterado nem excluído, nem diretamente no banco.
assert.throws(() => sql.prepare("UPDATE tarefas_rh_salarios SET valor_centavos = 1").run(), /não pode ser alterado|nao pode ser alterado/);
assert.throws(() => sql.prepare("DELETE FROM tarefas_rh_unidades").run(), /nao pode ser excluido/);
assert.throws(() => sql.prepare("DELETE FROM tarefas_rh_cargos WHERE pessoa_id = 2").run(), /nao pode ser excluido/);

// Funcionário com histórico de RH pode ser excluído: vai para os excluídos, e o histórico fica guardado e volta com ele.
office = await state("office");
const kept = ["tarefas_rh_funcionarios", "tarefas_rh_unidades", "tarefas_rh_cargos", "tarefas_rh_salarios"].map(t => sql.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE pessoa_id = 1`).get().n);
assert.ok(kept.some(Boolean));
const removal = await call("office", "state", "PUT", { revision: office.revision, data: { ...office.data, people: office.data.people.filter(p => p.id !== 1) } });
assert.equal(removal.status, 200);
assert.deepEqual(removal.body.data.removedPeople.map(p => p.id), [1]);
const { removedAt, removedBy, ...back } = removal.body.data.removedPeople[0];
const restored = await call("office", "state", "PUT", { revision: removal.body.revision, data: { ...removal.body.data, people: [...removal.body.data.people, back], removedPeople: [] } });
assert.equal(restored.status, 200);
assert.deepEqual(["tarefas_rh_funcionarios", "tarefas_rh_unidades", "tarefas_rh_cargos", "tarefas_rh_salarios"].map(t => sql.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE pessoa_id = 1`).get().n), kept);

// Importação em lote da planilha de controle.
const bulk = registros => call("office", "rh/importar", "POST", { referencia: "2026-12-16", registros });
assert.equal((await call("gestorA", "rh/importar", "POST", { referencia: "2026-12-16", registros: [{ pessoaId: 2 }] })).status, 403);
assert.equal((await call("office", "rh/importar", "POST", { referencia: "2099-01-01", registros: [{ pessoaId: 2 }] })).status, 400);
let imported = await bulk([
  { pessoaId: 2, cpf: "111.444.777-35", admissao: "2024-05-02", salario: 551700 },
  { pessoaId: 50, cpf: "529.982.247-25", admissao: null, salario: 271500 },
  { pessoaId: carla.id, cpf: "123.456.789-00", admissao: "2026-13-01", salario: null },
  { pessoaId: 999, cpf: null }
]);
assert.equal(imported.status, 200);
assert.equal(imported.body.cadastros, 1);
assert.equal(imported.body.salarios, 2);
assert.equal(imported.body.avisos.length, 4);
assert.ok(imported.body.avisos.some(a => /já cadastrado para Ana/.test(a.motivo)));
let bruno = (await call("office", "rh/pessoas/2")).body;
assert.equal(bruno.cadastro.cpf, "11144477735");
assert.equal(bruno.vigente.salario, 551700);
// Reimportar o mesmo arquivo não duplica o salário; campo vazio não apaga o que já existe.
imported = await bulk([{ pessoaId: 2, cpf: null, admissao: null, salario: 551700 }]);
assert.equal(imported.body.salarios, 0);
bruno = (await call("office", "rh/pessoas/2")).body;
assert.equal(bruno.historico.salario.length, 1);
assert.equal(bruno.cadastro.cpf, "11144477735");
assert.equal(bruno.cadastro.admissao, "2024-05-02");

console.log("OK: permissões por loja, cadastro pelo gestor, CPF, admissão, históricos de salário, cargo e unidade, CNPJ e endereço.");
