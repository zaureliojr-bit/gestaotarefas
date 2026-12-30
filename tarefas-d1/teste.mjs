import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "./worker.mjs";
import { analyzePlan, generatePlan, monthDays, defaultShift, dailyMinutes, shiftEnd, normalizeShiftTime, weekday, reconcileRoster, weekendRestForWeek } from "./public/schedule.mjs";

const sql = new DatabaseSync(":memory:");
const migration = readFileSync(new URL("./migrations/0001_tarefas.sql", import.meta.url), "utf8");
sql.exec(migration);
sql.exec(migration);
const users = [
  ["office@example.com", "office", null],
  ["gerente@example.com", "manager", "vila-sao-pedro"],
  ["equipe@example.com", "employee", "vila-sao-pedro"],
  ["desativado@example.com", "employee", "vila-sao-pedro"]
];
const insert = sql.prepare("INSERT INTO tarefas_acessos (email, perfil, unidade) VALUES (?, ?, ?)");
for (const user of users) insert.run(...user);
sql.exec("UPDATE tarefas_acessos SET ativo = 0 WHERE email = 'desativado@example.com'");
sql.exec(readFileSync(new URL("./migrations/0002_unidades_cadastraveis.sql", import.meta.url), "utf8"));
sql.exec(readFileSync(new URL("./migrations/0003_gestor_de_rede.sql", import.meta.url), "utf8"));
sql.exec(readFileSync(new URL("./migrations/0004_login_interno.sql", import.meta.url), "utf8"));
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
const env = { DB, AUTH_PASSWORD_PEPPER: "ab".repeat(32), ACCESS_TEAM_URL: "https://teste.cloudflareaccess.com", ACCESS_AUD: "tarefas" };
const keys = await crypto.subtle.generateKey({
  name: "RSASSA-PKCS1-v1_5", modulusLength: 2048,
  publicExponent: Uint8Array.of(1, 0, 1), hash: "SHA-256"
}, true, ["sign", "verify"]);
const key = await crypto.subtle.exportKey("jwk", keys.publicKey);
globalThis.fetch = async url => {
  assert.equal(url, env.ACCESS_TEAM_URL + "/cdn-cgi/access/certs");
  return Response.json({ keys: [{ ...key, kid: "teste" }] });
};

async function token(email, overrides = {}, kid = "teste") {
  const part = value => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwt = part({ alg: "RS256", kid }) + "." + part({
    iss: env.ACCESS_TEAM_URL, aud: [env.ACCESS_AUD],
    exp: Date.now() / 1000 + 300, email, ...overrides
  });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", keys.privateKey, Buffer.from(jwt));
  return jwt + "." + Buffer.from(sig).toString("base64url");
}

const [office, manager, employee, disabled] = await Promise.all(users.map(([email]) => token(email)));
const domain = "https://tarefas.example.com";
async function request(auth, path = "state", method = "GET", payload, origin = domain, extraHeaders = {}) {
  const headers = { Origin: origin, ...extraHeaders };
  if (auth) headers["Cf-Access-Jwt-Assertion"] = auth;
  if (payload) headers["Content-Type"] = "application/json";
  const response = await worker.fetch(new Request(domain + "/api/" + path, {
    method, headers, body: payload ? JSON.stringify(payload) : undefined
  }), env);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  return { status: response.status, body: await response.json(), cookie: response.headers.get("set-cookie") };
}

sql.exec(readFileSync(new URL("./migrations/0005_notas_e_tema.sql", import.meta.url), "utf8"));
sql.exec(readFileSync(new URL("./migrations/0006_chat_geral.sql", import.meta.url), "utf8"));
sql.exec(readFileSync(new URL("./migrations/0007_rh_funcionarios.sql", import.meta.url), "utf8"));
assert.equal((await request(null, "chat")).status, 401);
assert.equal((await request(disabled, "chat")).status, 403);
const chatInput = { text: "Recado para a equipe", attachment: { name: "lista.csv", data: btoa("produto,preco") }, sendId: crypto.randomUUID() };
assert.equal((await request(employee, "chat", "POST", chatInput)).status, 201);
assert.equal((await request(employee, "chat", "POST", chatInput)).status, 201);
const chatRows = (await request(manager, "chat")).body.messages;
assert.equal(chatRows.length, 1);
assert.equal(chatRows[0].autor, users[2][0]);
assert.equal(chatRows[0].autor_nome, null);
assert.equal(chatRows[0].arquivo_nome, "lista.csv");
assert.equal(chatRows[0].arquivo_base64, undefined);
assert.deepEqual((await request(office, "chat?after=" + chatRows[0].id)).body.messages, []);
assert.equal((await request(office, "chat?summary=1")).body.latest, chatRows[0].id);
const filePath = "chat/" + chatRows[0].id + "/attachment";
assert.equal((await request(null, filePath)).status, 401);
const fileDownload = await worker.fetch(new Request(domain + "/api/" + filePath, {
  headers: { "Cf-Access-Jwt-Assertion": manager }
}), env);
assert.equal(fileDownload.headers.get("Content-Type"), "application/octet-stream");
assert.match(fileDownload.headers.get("Content-Disposition"), /^attachment/);
assert.equal(await fileDownload.text(), "produto,preco");
assert.equal((await request(employee, "chat", "POST", {
  ...chatInput, attachment: { ...chatInput.attachment, name: "pagina.html" }
})).status, 400);

assert.equal((await request(null, "notes")).status, 401);
assert.equal((await request(disabled, "notes")).status, 403);
assert.equal((await request(employee, "preferences")).body.theme, "light");
assert.equal((await request(employee, "preferences", "PUT", { theme: "dark", email: users[0][0] })).status, 200);
assert.equal((await request(employee, "preferences")).body.theme, "dark");
assert.equal((await request(office, "preferences")).body.theme, "light");
assert.equal((await request(employee, "preferences", "PUT", { theme: "invalid" })).status, 400);

assert.equal((await request(employee, "notes", "POST", { title: " ", content: "Uma ideia" })).status, 400);
assert.equal((await request(employee, "notes", "POST", { title: "Ideia", content: "Uma ideia", author: users[0][0] })).status, 201);
assert.equal((await request(manager, "notes")).body.notes[0].autor, users[2][0]);
assert.equal((await request(office, "notes")).body.notes[0].conteudo, "Uma ideia");
const insertNote = sql.prepare("INSERT INTO tarefas_notas (autor, titulo, conteudo, criada_em) VALUES (?, ?, ?, ?)");
for (let index = 0; index < 20; index++) insertNote.run(users[0][0], "Nota", "Conteúdo", index);
const firstPage = (await request(manager, "notes")).body;
assert.equal(firstPage.notes.length, 20);
const lastPage = (await request(manager, "notes?before=" + firstPage.next)).body;
assert.equal(lastPage.notes.length, 1);
assert.equal(lastPage.notes[0].titulo, "Ideia");
assert.equal(lastPage.next, null);

assert.equal((await request(null)).status, 401);
assert.equal((await request(await token(users[0][0], { aud: ["outro"] }))).status, 401);
assert.equal((await request(await token(users[0][0], { exp: 1 }))).status, 401);
assert.equal((await request(office.replace(/\.[^.]+$/, ".AAAA"))).status, 401);
assert.equal((await request(disabled)).status, 403);
assert.equal((await request(await token("fora@example.com"))).status, 403);
assert.equal((await request(office)).body.revision, 0);

const cookieRequest = (value, assertion = null) => request(assertion, "state", "GET", undefined, domain, {
  Cookie: `preferencia=1; CF_Authorization=${value}; outro=2`
});
assert.equal((await cookieRequest(office)).status, 200);
assert.equal((await cookieRequest(office.replace(/\.[^.]+$/, ".AAAA"))).status, 401);
assert.equal((await cookieRequest(await token(users[0][0], { aud: ["outro"] }))).status, 401);
assert.equal((await cookieRequest(await token(users[0][0], { exp: 1 }))).status, 401);
assert.equal((await cookieRequest(disabled)).status, 403);
assert.equal((await cookieRequest(office, disabled)).status, 403);
assert.equal((await request(await token(users[0][0], { aud: env.ACCESS_AUD }))).status, 200);
for (const [claims, stage] of [
  [{ iss: "https://outra-equipe.cloudflareaccess.com" }, "EMISSOR"],
  [{ aud: ["outra-aplicacao"] }, "AUD"],
  [{ exp: 1 }, "VALIDADE"],
  [{ email: undefined }, "IDENTIDADE"]
]) {
  const result = await request(await token(users[0][0], claims));
  assert.equal(result.status, 401);
  assert.match(result.body.error, new RegExp(`ACCESS-${stage}`));
}
assert.match((await cookieRequest(office.replace(/\.[^.]+$/, ".AAAA"))).body.error, /ACCESS-ASSINATURA/);

const base = {
  departmentId: 1, title: "Caixa", description: "", status: "Pendente",
  priority: "Alta", due: "2026-11-06", createdAt: 1
};
const data = {
  departments: [{ id: 1, name: "Caixa", description: "" }],
  people: [{ id: 1, name: "Equipe", email: users[2][0], departmentId: 1, role: "Funcionário" }],
  tasks: [
    { ...base, id: 1, unitId: "vila-sao-pedro", personId: 1, checklist: [false, false, false, false] },
    { ...base, id: 2, unitId: "vila-sao-pedro", personId: null },
    { ...base, id: 3, unitId: "parque-sao-bernardo", personId: 1 },
    { ...base, id: 4, unitId: null, personId: 1 }
  ],
  cashRoutines: [], cashDepartmentId: null
};
assert.equal((await request(office, "state", "PUT", { data, revision: 0 }, "https://fora.example")).status, 403);
assert.equal((await request(employee, "state", "PUT", { data, revision: 0 })).status, 403);
assert.equal((await request(office, "state", "PUT", { data, revision: 0, importing: true })).status, 200);
const namedChatAuthor = (await request(manager, "chat")).body.messages[0];
assert.equal(namedChatAuthor.autor_nome, "Equipe");
assert.equal(namedChatAuthor.autor_departamento, data.departments[0].name);
assert.equal((await request(office, "state", "PUT", { data, revision: 1, importing: true })).status, 409);
const visibleManager = (await request(manager)).body.data;
assert.deepEqual(visibleManager.tasks.map(task => task.id), [1, 2]);
assert.equal(visibleManager.people[0].email, "");
assert.deepEqual((await request(employee)).body.data.tasks.map(task => task.id), [1]);

const completion = { revision: 1, status: "Concluída", checklist: [true, true, true, true] };
assert.equal((await request(employee, "tasks/2", "PATCH", completion)).status, 404);
assert.equal((await request(manager, "tasks/3", "PATCH", completion)).status, 404);
assert.equal((await request(employee, "tasks/1", "PATCH", { ...completion, checklist: [false, true, true, true] })).status, 400);

const parallel = await Promise.all([
  request(employee, "tasks/1", "PATCH", { ...completion, unitId: "escritorio" }),
  request(manager, "tasks/1", "PATCH", completion)
]);
assert.deepEqual(parallel.map(result => result.status).sort(), [200, 409]);
const synced = (await request(office)).body;
assert.equal(synced.data.tasks[0].status, "Concluída");
assert.equal(synced.data.tasks[0].unitId, "vila-sao-pedro");
assert.equal(synced.revision, 2);
assert.ok(synced.data.tasks[0].completedAt);

const newUnit = { id: "nova-loja", name: "Nova Loja", store: true };
const newManager = await token("nova-gerencia@example.com");
sql.prepare("INSERT INTO tarefas_acessos (email, perfil, unidade) VALUES (?, ?, ?)")
  .run("nova-gerencia@example.com", "manager", newUnit.id);
assert.equal((await request(newManager)).status, 403);
const newData = structuredClone(synced.data);
newData.units.push(newUnit);
newData.tasks.push({ ...base, id: 5, unitId: newUnit.id, personId: null });
newData.cashRoutines.push({ unitId: newUnit.id, active: true, nextDay: new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit"
}).format(new Date()) });
assert.equal((await request(manager, "state", "PUT", { revision: 2, data: newData })).status, 403);
assert.equal((await request(office, "state", "PUT", { revision: 2, data: newData })).status, 200);
const newView = (await request(newManager)).body;
assert.deepEqual(newView.data.units, [{ ...newUnit, cnpj: "", address: "", legalName: "", city: "" }]);
assert.equal(newView.data.tasks.length, 2);
assert.ok(newView.data.tasks.some(task => task.checklist));
assert.ok(!(await request(manager)).body.data.units.some(unit => unit.id === newUnit.id));
const fullView = (await request(office)).body;
const editData = structuredClone(fullView.data);
editData.units.find(unit => unit.id === newUnit.id).name = " vila são pedro ";
assert.equal((await request(office, "state", "PUT", { revision: fullView.revision, data: editData })).status, 400);
editData.units.find(unit => unit.id === newUnit.id).name = "Nova Loja Renomeada";
assert.equal((await request(office, "state", "PUT", { revision: fullView.revision, data: editData })).status, 200);
const afterRename = (await request(newManager)).body;
assert.equal(afterRename.data.units[0].name, "Nova Loja Renomeada");
assert.deepEqual(afterRename.data.tasks, newView.data.tasks);

assert.equal((await request(manager, "access-users")).status, 403);
assert.equal((await request(employee, "access-users")).status, 403);
const list = await request(office, "access-users");
assert.equal(list.status, 200);
assert.ok(list.body.users.some(user => user.email === users[0][0]));
const access = { email: "  Novo@Example.com ", perfil: "employee", unidade: "vila-sao-pedro", ativo: 1 };
assert.equal((await request(employee, "access-users", "POST", access)).status, 403);
assert.equal((await request(office, "access-users", "POST", access, "https://fora.example")).status, 403);
assert.equal((await request(office, "access-users", "POST", { ...access, unidade: "inexistente" })).status, 400);
const created = await request(office, "access-users", "POST", access);
assert.equal(created.status, 201);
assert.equal(created.body.user.email, "novo@example.com");
assert.equal((await request(office, "access-users", "POST", access)).status, 409);
const newEmployee = await token(created.body.user.email);
assert.equal((await request(newEmployee)).status, 200);
const previous = created.body.user;
assert.equal((await request(office, "access-users", "PATCH", {
  ...previous, email: users[0][0], ativo: 0, anterior: previous
})).status, 403);
const changed = await request(office, "access-users", "PATCH", {
  ...previous, perfil: "manager", unidade: newUnit.id, anterior: previous
});
assert.equal(changed.status, 200);
assert.deepEqual((await request(newEmployee)).body.data.units, afterRename.data.units);
assert.equal((await request(office, "access-users", "PATCH", {
  ...previous, ativo: 0, anterior: previous
})).status, 409);
const revoked = await request(office, "access-users", "PATCH", {
  ...changed.body.user, ativo: 0, anterior: changed.body.user
});
assert.equal(revoked.status, 200);
assert.equal((await request(newEmployee)).status, 403);
assert.equal((await request(office, "access-users", "PATCH", {
  ...revoked.body.user, ativo: 1, anterior: revoked.body.user
})).status, 200);
assert.equal((await request(newEmployee)).status, 200);

const networkAccount = { email: "rede@example.com", perfil: "network_manager", unidade: null, ativo: 1 };
assert.equal((await request(office, "access-users", "POST", { ...networkAccount, unidade: "vila-sao-pedro" })).status, 400);
assert.equal((await request(office, "access-users", "POST", networkAccount)).status, 201);
const networkManager = await token(networkAccount.email);
const networkView = (await request(networkManager)).body;
const officeView = (await request(office)).body;
assert.deepEqual(networkView.data.units, officeView.data.units);
assert.deepEqual(networkView.data.tasks, officeView.data.tasks);
// O gestor de rede vê o cadastro básico de todas as lojas, sem dados de RH.
assert.deepEqual(networkView.data.people.map(person => person.id), officeView.data.people.map(person => person.id));
assert.ok(networkView.data.people.every(person => !("cpf" in person) && !("salary" in person)));
assert.equal((await request(networkManager, "access-users")).status, 403);
assert.equal((await request(networkManager, "access-users", "POST", networkAccount)).status, 403);
assert.equal((await request(networkManager, "access-users", "PATCH", networkAccount)).status, 403);
assert.equal((await request(networkManager, "state", "PUT", { data, revision: 1 })).status, 403);
assert.equal((await request(networkManager, "tasks/5", "PATCH", {
  revision: networkView.revision, status: "Concluída", checklist: null
})).status, 200);

assert.match((await request(await token(users[0][0], {}, "ausente"))).body.error, /ACCESS-CHAVE-ID/);
env.ACCESS_TEAM_URL = "https://outra-equipe.cloudflareaccess.com";
const renewed = await token(users[0][0]);
globalThis.fetch = async () => new Response(null, { status: 403 });
const refusedKeys = await request(renewed);
assert.equal(refusedKeys.status, 503);
assert.match(refusedKeys.body.error, /ACCESS-CHAVE-HTTP-403/);
let attempts = 0;
globalThis.fetch = async () => {
  if (++attempts === 1) throw new Error("Falha de rede");
  return Response.json({ keys: [{ ...key, kid: "teste" }] });
};
assert.equal((await request(renewed)).status, 200);
assert.equal(attempts, 2);
console.log("OK: autenticação, migração, unidades novas e renomeadas, isolamento, backup, checklist e conflitos de revisão.");

const officeBridge = await token(users[0][0]);
const makeLink = email => request(officeBridge, "auth/password-link", "POST", { email });
const setPassword = (token, password) => request(null, "auth/password", "POST", { token, password });
const password = "987654321";
const email = networkAccount.email;
const firstLink = await makeLink(email);
assert.equal(firstLink.status, 200);
assert.equal((await setPassword(firstLink.body.token, "87654321")).status, 400);
assert.equal((await setPassword(firstLink.body.token, password)).status, 200);
assert.equal((await setPassword(firstLink.body.token, password)).status, 400);
const account = sql.prepare("SELECT senha_hash, senha_token FROM tarefas_acessos WHERE email = ?").get(email);
assert.match(account.senha_hash, /^v2:[a-f0-9]{64}$/);
assert.equal(account.senha_token, null);

env.AUTH_MODE = "internal";
assert.equal((await request(office)).status, 401);
const login = (value = password) => request(null, "auth/login", "POST", { email, password: value });
assert.equal((await login("senha incorreta")).status, 401);
assert.equal((await request(null, "auth/login", "POST", { email, password }, "https://fora.example")).status, 403);
const signedIn = await login();
assert.equal(signedIn.status, 200);
assert.match(signedIn.cookie, /Path=\/; Secure; HttpOnly; SameSite=Strict/);
const cookie = { Cookie: signedIn.cookie.split(";")[0] };
assert.equal((await request(null, "state", "GET", null, domain, cookie)).body.viewer.role, "network_manager");
assert.equal((await request(null, "auth/password-link", "POST", { email }, domain, cookie)).status, 403);
assert.equal((await request(null, "auth/logout", "POST", {}, domain, cookie)).status, 200);
assert.equal((await request(null, "state", "GET", null, domain, cookie)).status, 401);
const second = await login();
const oldCookie = { Cookie: second.cookie.split(";")[0] };
delete env.AUTH_MODE;
const reset = await makeLink(email);
assert.equal(reset.status, 200);
env.AUTH_MODE = "internal";
const newPassword = "outra senha longa para validação";
assert.equal((await setPassword(reset.body.token, newPassword)).status, 200);
assert.equal((await request(null, "state", "GET", null, domain, oldCookie)).status, 401);
assert.equal((await login()).status, 401);
const latest = await login(newPassword);
assert.equal(latest.status, 200);
const latestCookie = { Cookie: latest.cookie.split(";")[0] };
delete env.AUTH_MODE;
const active = (await request(officeBridge, "access-users")).body.users.find(user => user.email === email);
const inactive = await request(officeBridge, "access-users", "PATCH", { ...active, ativo: 0, anterior: active });
assert.equal(inactive.status, 200);
assert.equal((await request(officeBridge, "access-users", "PATCH", { ...active, anterior: inactive.body.user })).status, 200);
env.AUTH_MODE = "internal";
assert.equal((await request(null, "state", "GET", null, domain, latestCookie)).status, 401);
for (let attempt = 0; attempt < 8; attempt++) assert.equal((await login()).status, 401);
assert.equal((await login(newPassword)).status, 429);
console.log("OK: login interno, ativação, recuperação, sessão, revogação e limite de tentativas.");

delete env.AUTH_MODE;
const scheduleUnit = "vila-sao-pedro";
const schedulePath = `schedules?unit=${scheduleUnit}`;
const scheduleEmployee = await token(users[2][0]);
const scheduleManager = await token(users[1][0]);
const beforeSchedule = (await request(officeBridge)).body;
const roster = beforeSchedule.data;
roster.people[0].unitId = scheduleUnit;
roster.people[0].jobTitle = "Atendente";
assert.equal((await request(officeBridge, "state", "PUT", { revision: beforeSchedule.revision, data: roster })).status, 200);
assert.equal((await request(scheduleEmployee, schedulePath)).status, 403);
assert.equal((await request(scheduleManager, "schedules?unit=parque-sao-bernardo")).status, 403);
const scheduleContext = (await request(scheduleManager, schedulePath)).body;
assert.ok(scheduleContext.people.some(p => p.id === roster.people[0].id));
assert.ok(scheduleContext.people.every(p => p.email === undefined));
const plan = generatePlan({ unitId: scheduleUnit, month: "2026-12", status: "draft", shifts: [{ ...defaultShift(), minimum: 0 }], coverage: [], holidays: ["2026-12-25"], rows: [{ personId: roster.people[0].id, name: roster.people[0].name, jobTitle: "Atendente", shiftId: 1, days: monthDays("2026-12").map(() => "T") }] });
assert.equal(analyzePlan(plan).issues.length, 0);
assert.equal(dailyMinutes(), 444);
assert.equal(normalizeShiftTime("700"), "07:00");
assert.equal(normalizeShiftTime("1340"), "13:40");
assert.equal(normalizeShiftTime("07:00"), "07:00");
assert.equal(normalizeShiftTime("24:00"), null);
assert.equal(normalizeShiftTime("12:60"), null);
assert.equal(dailyMinutes() * 5, 2220);
assert.equal(shiftEnd({ ...defaultShift(), start: "07:00" }), "15:24");
assert.equal(shiftEnd({ ...defaultShift(), start: "13:40" }), "22:04");
assert.equal(shiftEnd({ ...defaultShift(), start: "16:00" }), "00:24");
const invalid = structuredClone(plan);
invalid.rows[0].days.fill("T");
invalid.status = "published";
assert.equal((await request(scheduleManager, schedulePath, "PUT", { revision: scheduleContext.revision, plan: invalid })).status, 400);
const saved = await request(scheduleManager, schedulePath, "PUT", { revision: scheduleContext.revision, plan: { ...plan, status: "published" } });
assert.equal(saved.status, 200);
assert.equal(saved.body.plans[0].status, "published");
assert.equal((await request(scheduleManager, schedulePath, "PUT", { revision: scheduleContext.revision, plan })).status, 409);
assert.equal((await request(officeBridge)).body.data.schedules.length, 1);
assert.equal((await request(scheduleEmployee)).body.data.schedules, undefined);
const nextMonth = generatePlan({ ...plan, month: "2027-01", rows: plan.rows.map(row => ({ ...row, days: monthDays("2027-01").map(() => "T") })), holidays: [] }, [plan]);
assert.equal(analyzePlan(nextMonth, [plan]).issues.length, 0);
const separated = generatePlan({ ...plan, restPattern: "separate" });
const separatedNext = generatePlan({ ...nextMonth, restPattern: "separate" }, [separated]);
assert.equal(analyzePlan(separated, [separatedNext]).issues.length, 0);
assert.equal(analyzePlan(separatedNext, [separated]).issues.length, 0);
const threeDaysOff = structuredClone(plan);
threeDaysOff.rows[0].days.splice(5, 3, "F", "F", "F");
assert.ok(analyzePlan(threeDaysOff).issues.some(issue => issue.includes("3 folgas seguidas")));
const consecutiveDaysOff = structuredClone(separated);
consecutiveDaysOff.rows[0].days.splice(5, 2, "F", "F");
assert.ok(analyzePlan(consecutiveDaysOff).issues.some(issue => issue.includes("2 folgas seguidas")));
const monthly = generatePlan({ ...plan, restPattern: "separate", shifts: [{ ...defaultShift(), minimum: 2 }], rows: Array.from({ length: 8 }, (_, i) => ({ personId: i + 1, name: `Pessoa ${i + 1}`, jobTitle: "Atendente", shiftId: 1, days: monthDays("2026-12").map(() => "T") })) });
assert.ok(monthly.rows.every(row => row.days.filter(state => state === "F").length === 8));
const followingMonth = generatePlan({ ...monthly, month: "2027-01", holidays: [], rows: monthly.rows.map(row => ({ ...row, days: monthDays("2027-01").map(() => "T") })) }, [monthly]);
assert.equal(analyzePlan(monthly, [followingMonth]).issues.length, 0);
assert.equal(analyzePlan(followingMonth, [monthly]).issues.length, 0);
const pharmacyPlan = generatePlan({ ...plan, restPattern: "separate", rows: [{ ...plan.rows[0], jobTitle: "FARMACEUTICO", fixedRestDay: 2 }], coverage: [{ shiftId: 1, jobTitle: "FARMACEUTICO", minimum: 1, flexibleDays: [2, 6] }] });
assert.ok(pharmacyPlan.rows[0].days.every((state, i) => state === ([2, 6].includes(weekday(monthDays(pharmacyPlan.month)[i])) ? "F" : "T")));
const flexibleReport = analyzePlan(pharmacyPlan);
assert.equal(flexibleReport.issues.length, 0);
assert.equal(flexibleReport.warnings.filter(w => w.includes("cobertura flexível")).length, 1);
assert.equal(flexibleReport.diagnosis[0].missing, 0);
const requiredReport = analyzePlan({ ...pharmacyPlan, coverage: [{ ...pharmacyPlan.coverage[0], flexibleDays: [] }] });
assert.equal(requiredReport.issues.length, 1);
assert.equal(requiredReport.diagnosis[0].missing, 2);
const activeRoster = [{ id: plan.rows[0].personId, name: "Nome atualizado", jobTitle: "Caixa", employmentStatus: "Ativo", preferredShiftId: 2 }];
const reconciled = reconcileRoster(plan, activeRoster);
assert.equal(reconciled.rows[0].shiftId, 2);
assert.equal(reconciled.rows[0].name, "Nome atualizado");
assert.deepEqual(reconciled.rows[0].days, plan.rows[0].days);
assert.equal(reconciled.shifts.length, 2);
reconciled.rows[0].shiftId = 1;
assert.equal(reconcileRoster(reconciled, activeRoster).rows[0].shiftId, 1);
assert.equal(reconcileRoster(reconciled, [{ ...activeRoster[0], preferredShiftId: 3 }]).rows[0].shiftId, 3);
assert.equal(reconcileRoster(reconciled, activeRoster, true).rows[0].shiftId, 2);
assert.equal(reconcileRoster(reconciled, []).rows.length, 0);
console.log("OK: geração 5×2, continuidade entre meses, cobertura, publicação, controle de revisão e permissões de escala.");

 // Revezamento fixo da rede, incluindo a virada do mês.
{
  const row = { ...plan.rows[0], fixedRestDay: 1, weekendRestDay: 5 };
  const dec = generatePlan({ ...plan, rows: [row], restPattern: "separate" });
  const jan = generatePlan({ ...dec, month: "2027-01", holidays: [], rows: [{ ...row, days: monthDays("2027-01").map(() => "T") }] }, [dec]);
  assert.equal(weekendRestForWeek(row, "2026-11-30"), 5);
  assert.equal(weekendRestForWeek(row, "2026-12-07"), 6);
  assert.equal(weekendRestForWeek(row, "2027-01-04"), 6);
  for (const p of [dec, jan]) {
    monthDays(p.month).forEach((day, i) => {
      const d = weekday(day);
      const monday = new Date(day + "T12:00:00Z");
      monday.setUTCDate(monday.getUTCDate() - d);
      const rest = d === 1 || d === weekendRestForWeek(row, monday.toISOString().slice(0,10));
      assert.equal(p.rows[0].days[i], rest ? "F" : "T");
    });
  }
  assert.equal(analyzePlan(dec, [jan]).issues.length, 0);
  assert.equal(analyzePlan(jan, [dec]).issues.length, 0);
}
