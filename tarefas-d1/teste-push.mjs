// Notificações push do Chat geral: assinaturas, chave VAPID, criptografia (RFC 8291) e envio. SQLite em memória.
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

import { createECDH, createDecipheriv, hkdfSync, randomBytes, createPublicKey, verify } from "node:crypto";

// Os serviços de push são simulados: cada envio é registrado e responde conforme o aparelho.
const pushed = [];
const jwks = globalThis.fetch;
const gone = new Set();
globalThis.fetch = async (url, init) => {
  if (!String(url).startsWith("https://fcm.googleapis.com/fcm/send/")) return jwks(url, init);
  pushed.push({ url: String(url), init });
  return new Response(null, { status: gone.has(String(url)) ? 410 : 201 });
};

// Um "aparelho": par ECDH P-256 e segredo de autenticação, como o navegador gera.
function device(name) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return { ecdh, authSecret: auth, subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/" + name,
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } } };
}
function decrypt(dev, body) {
  const buf = Buffer.from(body);
  const salt = buf.subarray(0, 16);
  assert.equal(buf.readUInt32BE(16), 4096);
  const idlen = buf[20];
  const asPublic = buf.subarray(21, 21 + idlen);
  const cipher = buf.subarray(21 + idlen);
  const shared = dev.ecdh.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), dev.ecdh.getPublicKey(), asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, dev.authSecret, info, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(cipher.subarray(-16));
  const plain = Buffer.concat([decipher.update(cipher.subarray(0, -16)), decipher.final()]);
  assert.equal(plain.at(-1), 2);
  return JSON.parse(plain.subarray(0, -1).toString());
}

// Chave pública: criada uma vez e sempre a mesma.
const key = await call("equipeA", "push/chave");
assert.equal(key.status, 200);
assert.equal(Buffer.from(key.body.publicKey, "base64url").length, 65);
assert.equal((await call("office", "push/chave")).body.publicKey, key.body.publicKey);
assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM tarefas_push_chave").get().n, 1);

// Assinaturas: validação, dono por e-mail, troca de dono no mesmo navegador.
assert.equal((await call("office", "push/assinar", "POST", { subscription: { endpoint: "http://x", keys: {} } })).status, 400);
const bad = device("ruim").subscription;
assert.equal((await call("office", "push/assinar", "POST", { subscription: { ...bad, keys: { ...bad.keys, auth: "abc" } } })).status, 400);
// Só endereços dos serviços de push dos navegadores: o servidor não envia para qualquer site.
for (const endpoint of ["https://exemplo.com/x", "https://fcm.googleapis.com.exemplo.com/x", "https://apple.com/x", "https://push.services.mozilla.com@exemplo.com/x"]) {
  assert.equal((await call("office", "push/assinar", "POST", { subscription: { ...bad, endpoint } })).status, 400, endpoint);
}
for (const endpoint of ["https://updates.push.services.mozilla.com/wpush/v2/x", "https://web.push.apple.com/Q/x", "https://wns2-bn3p.notify.windows.com/w/?token=x"]) {
  assert.equal((await call("office", "push/assinar", "POST", { subscription: { ...device("ok").subscription, endpoint } })).status, 200, endpoint);
  await call("office", "push/remover", "POST", { endpoint });
}
const pcOffice = device("pc-office"), celGestor = device("cel-gestor"), pcEquipe = device("pc-equipe"), celRede = device("cel-rede");
for (const [who, dev] of [["office", pcOffice], ["gestorA", celGestor], ["equipeA", pcEquipe], ["rede", celRede]]) {
  assert.equal((await call(who, "push/assinar", "POST", { subscription: dev.subscription })).status, 200);
}
assert.equal((await call("gestorB", "push/assinar", "POST", { subscription: celRede.subscription })).status, 200);
assert.equal(sql.prepare("SELECT email FROM tarefas_push WHERE endpoint = ?").get(celRede.subscription.endpoint).email, "gestor-b@example.com");
assert.equal((await call("rede", "push/assinar", "POST", { subscription: celRede.subscription })).status, 200);
// Só o dono remove a assinatura.
await call("gestorB", "push/remover", "POST", { endpoint: celRede.subscription.endpoint });
assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM tarefas_push").get().n, 4);

// Mensagem do escritório: avisa os outros três aparelhos, não o de quem enviou.
const send = (who, text, sendId = crypto.randomUUID()) => call(who, "chat", "POST", { text, sendId });
const id = crypto.randomUUID();
assert.equal((await send("office", "Bom dia, equipe! Conferir o estoque de vacinas hoje.", id)).status, 201);
assert.deepEqual(pushed.map(p => p.url).sort(), [celGestor, celRede, pcEquipe].map(d => d.subscription.endpoint).sort());
const first = pushed.find(p => p.url === pcEquipe.subscription.endpoint);
assert.deepEqual([first.init.headers["Content-Encoding"], first.init.headers.TTL, first.init.headers.Topic], ["aes128gcm", "86400", "chat-geral"]);
assert.deepEqual(decrypt(pcEquipe, first.init.body), { title: "Chat geral", author: "office@example.com",
  body: "Bom dia, equipe! Conferir o estoque de vacinas hoje.", url: "/?pagina=chat" });
// Cabeçalho VAPID: JWT ES256 assinado com a chave do servidor, para a origem do serviço de push.
const [, t, k] = /^vapid t=([^,]+), k=(.+)$/.exec(first.init.headers.Authorization);
assert.equal(k, key.body.publicKey);
const [h, c, s] = t.split(".");
const claims = JSON.parse(Buffer.from(c, "base64url"));
assert.deepEqual([claims.aud, claims.sub], ["https://fcm.googleapis.com", "https://tarefas.example.com"]);
const raw = Buffer.from(k, "base64url");
const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") }, format: "jwk" });
assert.ok(verify("sha256", Buffer.from(h + "." + c), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")));

// Reenvio da mesma mensagem não notifica de novo.
pushed.length = 0;
assert.equal((await send("office", "Bom dia, equipe! Conferir o estoque de vacinas hoje.", id)).status, 201);
assert.equal(pushed.length, 0);

// Aparelho desinstalado (410) é removido; acesso desativado deixa de receber; texto longo é cortado.
gone.add(celGestor.subscription.endpoint);
sql.prepare("UPDATE tarefas_acessos SET ativo = 0 WHERE email = 'rede@example.com'").run();
await send("equipeA", "x".repeat(300));
assert.deepEqual(pushed.map(p => p.url).sort(), [celGestor, pcOffice].map(d => d.subscription.endpoint).sort());
assert.equal(decrypt(pcOffice, pushed.find(p => p.url === pcOffice.subscription.endpoint).init.body).body, "x".repeat(117) + "...");
assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM tarefas_push WHERE endpoint = ?").get(celGestor.subscription.endpoint).n, 0);

// Anexo sem texto.
pushed.length = 0;
await call("gestorA", "chat", "POST", { text: "", sendId: crypto.randomUUID(), attachment: { name: "nota.pdf", data: Buffer.from("%PDF-1.4").toString("base64") } });
assert.equal(decrypt(pcOffice, pushed.find(p => p.url === pcOffice.subscription.endpoint).init.body).body, "📎 Enviou um arquivo");

// Serviço de push fora do ar não impede o envio da mensagem.
globalThis.fetch = async (url, init) => String(url).startsWith("https://fcm.googleapis.com/fcm/send/") ? Promise.reject(new TypeError("rede")) : jwks(url, init);
assert.equal((await send("gestorA", "Mesmo sem push")).status, 201);

// Remover pelo dono.
assert.equal((await call("office", "push/remover", "POST", { endpoint: pcOffice.subscription.endpoint })).status, 200);
assert.equal(sql.prepare("SELECT COUNT(*) AS n FROM tarefas_push WHERE endpoint = ?").get(pcOffice.subscription.endpoint).n, 0);

// Sem a migração 0011, o chat continua funcionando e as rotas de push avisam.
sql.exec("DROP TABLE tarefas_push; DROP TABLE tarefas_push_chave;");
assert.equal((await send("office", "Sem tabela de push")).status, 201);
const missing = await call("office", "push/chave");
assert.deepEqual([missing.status, /0011/.test(missing.body.error)], [503, true]);

console.log("teste-push: ok");
