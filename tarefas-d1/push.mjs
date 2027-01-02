// Notificações push (Web Push com VAPID, RFC 8291/8292) para mensagens do Chat geral.
// As chaves VAPID são criadas no primeiro uso e guardadas no banco; nada a configurar no painel da Cloudflare.
const enc = new TextEncoder();
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = text => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=")), c => c.charCodeAt(0));
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
};
const MAX_DEVICES = 40; // Bem abaixo do limite de 50 chamadas externas por requisição do plano gratuito.

export async function vapidKeys(db) {
  let row = await db.prepare("SELECT publica, privada FROM tarefas_push_chave WHERE id = 1").first();
  if (!row) {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publica = b64url(await crypto.subtle.exportKey("raw", pair.publicKey));
    const privada = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
    await db.prepare("INSERT INTO tarefas_push_chave (id, publica, privada, criada_em) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO NOTHING")
      .bind(publica, privada, Date.now()).run();
    row = await db.prepare("SELECT publica, privada FROM tarefas_push_chave WHERE id = 1").first();
  }
  return row;
}

async function vapidHeader(keys, endpoint, subject) {
  const header = b64url(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64url(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject })));
  const key = await crypto.subtle.importKey("jwk", JSON.parse(keys.privada), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(header + "." + claims));
  return `vapid t=${header}.${claims}.${b64url(signature)}, k=${keys.publica}`;
}

const hkdf = async (salt, ikm, info, length) => new Uint8Array(await crypto.subtle.deriveBits(
  { name: "HKDF", hash: "SHA-256", salt, info }, await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), length * 8));

// Criptografa o conteúdo para um aparelho (aes128gcm, um único registro).
export async function encryptPayload(subscription, text) {
  const uaPublic = unb64url(subscription.p256dh);
  const authSecret = unb64url(subscription.auth);
  const local = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const peer = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, local.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(enc.encode(text), new Uint8Array([2]))));
  return concat(salt, new Uint8Array([0, 0, 16, 0, asPublic.length]), asPublic, cipher);
}

// Serviços de push dos navegadores: Chrome e Android (Google), Firefox (Mozilla), Safari e iPhone (Apple), Edge (Microsoft).
const PUSH_HOSTS = /^(?:fcm\.googleapis\.com|(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com|(?:[a-z0-9-]+\.)*push\.apple\.com|(?:[a-z0-9-]+\.)*notify\.windows\.com)$/;

function validSubscription(input) {
  const endpoint = input?.endpoint;
  const p256dh = input?.keys?.p256dh;
  const auth = input?.keys?.auth;
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port || endpoint.length > 1000 || !PUSH_HOSTS.test(url.hostname)) return null;
  if (typeof p256dh !== "string" || !/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || unb64url(p256dh).length !== 65) return null;
  if (typeof auth !== "string" || !/^[A-Za-z0-9_-]{16,32}$/.test(auth) || unb64url(auth).length !== 16) return null;
  return { endpoint, p256dh, auth };
}

export async function pushRoute(request, db, viewer, action, { body, json, HttpError }) {
  if (action === "chave" && request.method === "GET") return json({ publicKey: (await vapidKeys(db)).publica });
  if (action === "assinar" && request.method === "POST") {
    const subscription = validSubscription((await body(request, 8192)).subscription);
    if (!subscription) throw new HttpError(400, "Assinatura de notificação inválida.");
    // Um aparelho pertence a quem ativou por último: se outra pessoa entrar no mesmo navegador, ele passa para ela.
    await db.prepare(
      `INSERT INTO tarefas_push (endpoint, email, p256dh, auth, criado_em) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET email = excluded.email, p256dh = excluded.p256dh, auth = excluded.auth, criado_em = excluded.criado_em`
    ).bind(subscription.endpoint, viewer.email, subscription.p256dh, subscription.auth, Date.now()).run();
    return json({ ok: true });
  }
  if (action === "remover" && request.method === "POST") {
    const { endpoint } = await body(request, 8192);
    if (typeof endpoint !== "string") throw new HttpError(400, "Aparelho inválido.");
    await db.prepare("DELETE FROM tarefas_push WHERE endpoint = ? AND email = ?").bind(endpoint, viewer.email).run();
    return json({ ok: true });
  }
  throw new HttpError(404, "Rota não encontrada.");
}

// Avisa os aparelhos das outras pessoas com acesso ativo. Falhas não afetam o envio da mensagem.
export async function notifyChat(db, { author, authorName, text, hasFile, subject }, send = fetch) {
  let devices;
  try {
    ({ results: devices } = await db.prepare(
      `SELECT p.endpoint, p.p256dh, p.auth FROM tarefas_push p
       JOIN tarefas_acessos a ON a.email = p.email COLLATE NOCASE AND a.ativo = 1
       WHERE p.email <> ? COLLATE NOCASE ORDER BY p.criado_em DESC LIMIT ${MAX_DEVICES}`
    ).bind(author).all());
  } catch (error) {
    if (/no such table: tarefas_push/.test(String(error?.message))) return;
    throw error;
  }
  if (!devices.length) return;
  const keys = await vapidKeys(db);
  const preview = text ? (text.length > 120 ? text.slice(0, 117) + "..." : text) : "";
  const payload = JSON.stringify({ title: "Chat geral", author: authorName, body: preview || (hasFile ? "📎 Enviou um arquivo" : ""), url: "/?pagina=chat" });
  await Promise.all(devices.map(async device => {
    try {
      const response = await send(device.endpoint, {
        method: "POST",
        headers: {
          Authorization: await vapidHeader(keys, device.endpoint, subject),
          "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
          TTL: "86400", Urgency: "high", Topic: "chat-geral"
        },
        body: await encryptPayload(device, payload)
      });
      if (response.status === 404 || response.status === 410) {
        await db.prepare("DELETE FROM tarefas_push WHERE endpoint = ?").bind(device.endpoint).run();
      }
    } catch (error) {
      console.warn("Falha ao enviar notificação push.", error?.name);
    }
  }));
}
