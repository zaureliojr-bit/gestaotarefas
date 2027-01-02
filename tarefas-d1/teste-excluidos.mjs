// Funcionários excluídos: ficam guardados, não somem, podem ser restaurados e os códigos não se repetem. SQLite em memória.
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


// Cadastro anterior ao histórico de RH (sem linhas de histórico), como o funcionário excluído por engano.
const base = (await state("office")).data;
const person = (id, name, email, unitId = "vila-sao-pedro") => ({ id, name, email, departmentId: 1, role: "Funcionário", unitId, jobTitle: "Atendente", employmentStatus: "Ativo", preferredShiftId: 2 });
const seed = { ...base, departments: [{ id: 1, name: "Atendimento", description: "" }],
  people: [person(1, "Ana", "ana@example.com"), person(2, "Bruno", "bruno@example.com"), person(3, "Carla", "", "parque-sao-bernardo")] };
sql.prepare("UPDATE tarefas_rede SET dados = ?, revisao = revisao + 1 WHERE id = 1").run(JSON.stringify(seed));
const history = () => ["tarefas_rh_unidades", "tarefas_rh_cargos", "tarefas_rh_salarios"].map(t => sql.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n);
const before = history();

// Excluir: sai de people e vai para removedPeople com data e autor.
let current = await state("office");
let saved = await call("office", "state", "PUT", { revision: current.revision, data: { ...current.data, people: current.data.people.filter(p => p.id !== 3) } });
assert.equal(saved.status, 200);
assert.deepEqual(saved.body.data.people.map(p => p.id), [1, 2]);
assert.deepEqual(saved.body.data.removedPeople.map(p => [p.id, p.name, p.removedBy]), [[3, "Carla", "office@example.com"]]);
assert.ok(saved.body.data.removedPeople[0].removedAt > 0);

// A tela não consegue apagar de vez: o servidor mantém a lista de excluídos.
saved = await call("office", "state", "PUT", { revision: saved.body.revision, data: { ...saved.body.data, people: saved.body.data.people.filter(p => p.id !== 2), removedPeople: [] } });
assert.equal(saved.status, 200);
assert.deepEqual(saved.body.data.removedPeople.map(p => p.id), [3, 2]);

// Só o escritório recebe os excluídos.
for (const who of ["rede", "gestorA", "gestorB", "equipeA"]) assert.equal((await state(who)).data.removedPeople, undefined);

// Código novo não reaproveita o de um excluído (3 é o maior).
const created = await call("gestorB", "people", "POST", { revision: saved.body.revision, person: { name: "Daniel", email: "" } });
assert.equal(created.status, 201);
assert.equal(created.body.data.people.find(p => p.name === "Daniel").id, 4);
const afterCreate = history();

// Restaurar: volta com o mesmo código e os mesmos dados, sem criar histórico de RH de "cadastro novo".
current = await state("office");
const { removedAt, removedBy, ...carla } = current.data.removedPeople.find(p => p.id === 3);
saved = await call("office", "state", "PUT", { revision: current.revision, data: { ...current.data, people: [...current.data.people, carla], removedPeople: current.data.removedPeople.filter(p => p.id !== 3) } });
assert.equal(saved.status, 200);
assert.deepEqual(saved.body.data.people.find(p => p.id === 3), person(3, "Carla", "", "parque-sao-bernardo"));
assert.deepEqual(saved.body.data.removedPeople.map(p => p.id), [2]);
assert.deepEqual(history(), afterCreate);
assert.notDeepEqual(before, afterCreate); // Daniel teve histórico de cadastro; Carla restaurada não.
assert.deepEqual((await state("gestorB")).data.people.map(p => p.id).sort(), [3, 4]);

// Os excluídos sobrevivem a outras gravações (gestor editando a equipe).
const edit = await call("gestorA", "people/1", "PATCH", { revision: saved.body.revision, person: { name: "Ana Paula" } });
assert.equal(edit.status, 200);
assert.deepEqual((await state("office")).data.removedPeople.map(p => p.id), [2]);

// Lista de excluídos inválida é recusada (código repetido com um ativo).
current = await state("office");
assert.equal((await call("office", "state", "PUT", { revision: current.revision, data: { ...current.data, removedPeople: [{ ...current.data.people[0], removedAt: 1 }] } })).status, 400);

// Cadastro novo (que ganha histórico de unidade e cargo sozinho) também pode ser excluído, como um duplicado por engano.
current = await state("office");
const dup = { ...person(9, "Ana", "", "parque-sao-bernardo") };
saved = await call("office", "state", "PUT", { revision: current.revision, data: { ...current.data, people: [...current.data.people, dup] } });
assert.equal(saved.status, 200);
assert.ok(sql.prepare("SELECT COUNT(*) AS n FROM tarefas_rh_unidades WHERE pessoa_id = 9").get().n > 0);
saved = await call("office", "state", "PUT", { revision: saved.body.revision, data: { ...saved.body.data, people: saved.body.data.people.filter(p => p.id !== 9) } });
assert.equal(saved.status, 200);
assert.ok(saved.body.data.removedPeople.some(p => p.id === 9));

console.log("teste-excluidos: ok");
