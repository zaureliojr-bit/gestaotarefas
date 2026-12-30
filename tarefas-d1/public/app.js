import { STATUSES, CHECKLIST, localDay, normalize, nextId, personId, unitNameKey, importEmployees, looseKey, cleanCpf, cleanCnpj, formatCpf, formatCnpj, amountInWords, DOCUMENT_CATEGORIES } from "./model.mjs";
import { setupSchedules } from "./schedule-ui.mjs";

const $ = id => document.getElementById(id);
const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[c]));

const passwordFragment = /^#senha=([a-f0-9]{64})$/.exec(location.hash);
let passwordToken = passwordFragment?.[1];
if (passwordToken) history.replaceState(null, "", location.pathname + location.search);
let internalLogin = false;
let awaitingLogin = Boolean(passwordToken);

let data;
let viewer;
let revision;
let saving = false;
let loading = false;
const isAdmin = () => viewer?.role === "office";
// Escritório cadastra em qualquer unidade; gestor de unidade, só na própria. Gestor de rede apenas consulta.
const canEditPeople = () => viewer?.role === "office" || viewer?.role === "manager";
const accessRoles = { office: "Escritório", network_manager: "Gestor de rede", manager: "Gestor de unidade", employee: "Colaborador" };
const scheduleUI = setupSchedules({ api, notify, getData: () => data, getViewer: () => viewer, getRevision: () => revision, sync });

function showMessage(id, message) {
  const el = $(id);
  el.textContent = message;
  el.hidden = !message;
}

async function api(path, options) {
  const response = await fetch("./api/" + path, {
    cache: "no-store", redirect: "error", ...options
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || "Falha ao sincronizar.");
    error.status = response.status;
    throw error;
  }
  return result;
}

function applySnapshot(snapshot) {
  data = snapshot.data;
  revision = snapshot.revision;
  const accountChanged = viewer?.email !== snapshot.viewer.email;
  viewer = snapshot.viewer;
  scheduleUI.accountChanged();
  const canSchedule = ["office", "network_manager", "manager"].includes(viewer.role);
  document.querySelectorAll("[data-schedule]").forEach(el => { el.hidden = !canSchedule; });
  if (!canSchedule && $("page-schedules").classList.contains("active")) showPage("overview");
  if (accountChanged) {
    delete $("filterTaskPerson").dataset.ready;
    $("filterTaskPerson").value = "";
    applyTheme("light");
    loadTheme();
    resetChat();
    pushStatus(true);
  }
  $("accountName").textContent = viewer.email;
  $("accountRole").textContent = accessRoles[viewer.role];
  $("greeting").textContent = "Visão geral das tarefas";
  $("accountAvatar").textContent = viewer.email.slice(0, 2).toUpperCase();
  document.querySelectorAll("[data-admin]").forEach(el => { el.hidden = !isAdmin(); });
  const canPeople = ["office", "network_manager", "manager"].includes(viewer.role);
  document.querySelectorAll("[data-people]").forEach(el => { el.hidden = !canPeople; });
  document.querySelectorAll("[data-people-edit]").forEach(el => { el.hidden = !canEditPeople(); });
  if (!canPeople && $("page-people").classList.contains("active")) showPage("overview");
  $("panel").hidden = false;
  $("syncGate").hidden = true;
  if (!isAdmin()) {
    accessUsers = [];
    accessLoaded = false;
    $("accessTable").replaceChildren();
    if (document.querySelector(".page.active[data-admin]")) showPage("overview");
  }
  render();
  if (canSchedule && $("page-schedules").classList.contains("active")) scheduleUI.open();
}

function postAuth(route, data) {
  return api("auth/" + route, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data)
  });
}

async function sync() {
  if (awaitingLogin || saving || loading || document.querySelector("dialog[open]")) return;
  loading = true;
  try {
    applySnapshot(await api("state"));
    showMessage("storageWarning", "");
    openRequestedPage();
    if (!chatOlder.disabled) refreshChat();
  } catch (error) {
    // Oculta os dados em tela caso a sessão ou a concessão tenha expirado.
    $("panel").hidden = true;
    $("syncGate").hidden = false;
    if (internalLogin && error.status === 401) {
      $("loginForm").hidden = false;
      data = viewer = revision = undefined;
      resetChat();
      document.documentElement.removeAttribute("data-theme");
      $("accountTheme").disabled = true;
      $("notesList").replaceChildren();
      $("noteForm").reset();
      $("moreNotes").hidden = true;
      showPage("overview");
      $("accessTable").replaceChildren();
      accessUsers = [];
      accessLoaded = false;
    }
    showMessage("initialError", error.message || "Acesse novamente com seu login.");
  } finally {
    loading = false;
  }
}

async function saveData(next, errorId = "storageWarning", taskId = null, importing = false) {
  if (saving || loading) {
    showMessage(errorId, "A sincronização está em andamento. Tente novamente.");
    return false;
  }
  saving = true;
  try {
    const task = taskId === null ? null : next.tasks.find(t => t.id === taskId);
    const payload = task ? { revision, status: task.status, checklist: task.checklist ?? null }
      : { revision, data: next, importing };
    applySnapshot(await api(task ? "tasks/" + taskId : "state", {
      method: task ? "PATCH" : "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }));
    showMessage("storageWarning", "");
    showMessage(errorId, "");
    return true;
  } catch (error) {
    showMessage(errorId, error.message);
    return false;
  } finally {
    saving = false;
  }
}

function notify(message) {
  const el = $("toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => el.classList.remove("show"), 2500);
}

async function commit(change, message, errorId, taskId) {
  const next = structuredClone(data);
  change(next);
  if (!await saveData(next, errorId, taskId)) return false;
  notify(message);
  return true;
}

const deptName = id => data.departments.find(d => d.id === id)?.name || "Sem departamento";
const personName = id => data.people.find(p => p.id === id)?.name || "Não atribuído";
const unitName = id => data.units.find(unit => unit.id === id)?.name || "Sem unidade";
const statusClass = status => ({
  "Concluída": "tag-concluida", "Em andamento": "tag-andamento", "Pendente": "tag-pendente"
})[status];
const nextAction = {
  "Pendente": { label: "Iniciar", status: "Em andamento" },
  "Em andamento": { label: "Concluir", status: "Concluída" },
  "Concluída": { label: "Reabrir", status: "Pendente" }
};

function showPage(name) {
  document.querySelectorAll(".page").forEach(page => page.classList.toggle("active", page.id === "page-" + name));
  document.querySelectorAll(".nav-btn").forEach(button => button.classList.toggle("active", button.dataset.page === name));
  const titles = { overview: "Visão geral", tasks: "Tarefas", units: "Unidades", departments: "Departamentos", people: "Funcionários", schedules: "Escalas e folgas", access: "Usuários e acessos", payments: "Pagamentos", documents: "Documentos das lojas", reports: "Relatórios", notes: "Bloco de notas", chat: "Chat geral" };
  $("pageTitle").textContent = titles[name];
  $("breadcrumb").textContent = titles[name];
  $("sidebar").classList.remove("open");
  $("unitToolbar").hidden = name === "notes" || name === "chat" || name === "schedules" || name === "payments" || name === "documents";
  if (name === "access") loadAccessUsers();
  if (name === "payments") loadPayments();
  if (name === "documents") loadDocuments();
  if (name === "notes") loadNotes();
  if (name === "chat") {
    refreshChat();
    closeChatNotifications();
  }
  if (name === "schedules") scheduleUI.open();
}

document.querySelectorAll("[data-page]").forEach(b => b.onclick = () => showPage(b.dataset.page));
document.querySelectorAll("[data-go]").forEach(b => b.onclick = () => showPage(b.dataset.go));
$("mobileMenu").onclick = () => $("sidebar").classList.toggle("open");

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $("accountTheme").value = theme;
}

async function loadTheme() {
  const email = viewer.email;
  $("accountTheme").disabled = true;
  try {
    const { theme } = await api("preferences");
    if (viewer?.email !== email) return;
    applyTheme(theme);
    $("accountTheme").disabled = false;
  } catch {
    if (viewer?.email === email) applyTheme("light");
  }
}

$("accountTheme").onchange = async event => {
  const select = event.currentTarget;
  const email = viewer.email;
  const previous = document.documentElement.dataset.theme;
  select.disabled = true;
  applyTheme(select.value);
  try {
    await api("preferences", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ theme: select.value })
    });
  } catch (error) {
    if (viewer?.email !== email) return;
    applyTheme(previous);
    notify(error.message);
  } finally {
    if (viewer?.email === email) select.disabled = false;
  }
};

let notesRequest = 0;
let nextNotePage = null;
const noteDate = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo"
});

async function loadNotes(before = null) {
  if (!viewer) return;
  const requestId = ++notesRequest;
  const email = viewer.email;
  const current = () => requestId === notesRequest && viewer?.email === email;
  $("moreNotes").disabled = true;
  showMessage("notesError", "");
  try {
    const { notes, next } = await api(before === null ? "notes" : "notes?before=" + before);
    if (!current()) return;
    const markup = notes.map(note => `<article class="card team-note">
      <h2>${esc(note.titulo)}</h2>
      <div class="task-meta">${esc(note.autor)} · ${noteDate.format(note.criada_em)}</div>
      <p>${esc(note.conteudo)}</p>
    </article>`).join("");
    if (before === null) $("notesList").innerHTML = markup || '<p class="empty">Nenhuma nota publicada.</p>';
    else $("notesList").insertAdjacentHTML("beforeend", markup);
    nextNotePage = next;
    $("moreNotes").hidden = next === null;
  } catch (error) {
    if (current()) showMessage("notesError", error.message);
  } finally {
    if (current()) $("moreNotes").disabled = false;
  }
}

$("refreshNotes").onclick = () => loadNotes();
$("moreNotes").onclick = () => loadNotes(nextNotePage);
$("noteForm").onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector("button");
  if (submit.disabled) return;
  const values = Object.fromEntries(new FormData(form));
  submit.disabled = true;
  showMessage("noteFormError", "");
  try {
    await api("notes", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(values)
    });
    form.reset();
    notify("Nota publicada.");
    await loadNotes();
  } catch (error) {
    showMessage("noteFormError", error.message);
  } finally {
    submit.disabled = false;
  }
};

let chatVersion = 0;
let chatRequest = 0;
let chatSeen = 0;
let chatNotified = null;
let chatSendId;
let chatMessages = [];
const chatPanel = $("chatMessages");
const chatOlder = $("chatOlder");
const chatForm = $("chatForm");
const chatSeenKey = email => "drogalink-chat-seen:" + email;

function resetChat() {
  chatVersion++;
  chatRequest++;
  chatMessages = [];
  chatSendId = undefined;
  chatSeen = 0;
  chatNotified = null;
  if (viewer) {
    try { chatSeen = Number(localStorage.getItem(chatSeenKey(viewer.email))) || 0; } catch {}
  }
  chatPanel.replaceChildren();
  chatForm.reset();
  chatOlder.hidden = true;
  $("chatUnread").hidden = true;
  showMessage("chatReadError", "");
  showMessage("chatSendError", "");
}

function chatTextMarkup(text) {
  const pattern = /(?:https?:\/\/|www\.)[^\s<>"\']+/gi;
  let result = "";
  let position = 0;
  for (const match of text.matchAll(pattern)) {
    let link = match[0].replace(/[.,!?;:]+$/, "");
    while (link.endsWith(")") && (link.match(/\)/g) || []).length > (link.match(/\(/g) || []).length) link = link.slice(0, -1);
    result += esc(text.slice(position, match.index));
    try {
      const url = new URL(/^www\./i.test(link) ? "https://" + link : link);
      if (!["http:", "https:"].includes(url.protocol)) throw new Error();
      result += `<a href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${esc(link)}</a>`;
    } catch {
      result += esc(link);
    }
    position = match.index + link.length;
  }
  return result + esc(text.slice(position));
}

function messageMarkup(message) {
  const file = message.arquivo_nome
    ? `<a href="./api/chat/${message.id}/attachment" download>${esc(message.arquivo_nome)}</a>` : "";
  const preview = /\.(?:png|jpe?g|webp)$/i.test(message.arquivo_nome || "")
    ? `<a class="chat-image-link" href="./api/chat/${message.id}/attachment?preview=1" target="_blank" rel="noopener noreferrer">
        <img class="chat-image" src="./api/chat/${message.id}/attachment?preview=1" alt="${esc(message.arquivo_nome)}" loading="lazy">
      </a>` : "";
  const ownMessage = message.autor.toLowerCase() === viewer.email.toLowerCase();
  const author = [message.autor_nome || message.autor, message.autor_departamento].filter(Boolean).join(" · ");
  return `<article class="chat-message${ownMessage ? " chat-message-own" : ""}">
    <div class="task-meta">${esc(author)} · ${noteDate.format(message.criada_em)}</div>
    <p${message.mensagem ? "" : " hidden"}>${chatTextMarkup(message.mensagem)}</p>
    ${preview}
    ${file}
  </article>`;
}

async function refreshChat(before = null) {
  if (!viewer) return;
  const requestId = ++chatRequest;
  const current = () => requestId === chatRequest;
  const open = $("page-chat").classList.contains("active");
  chatOlder.disabled = true;
  try {
    if (!open) {
      const { latest, latestIncoming } = await api("chat?summary=1");
      if (!current() || $("page-chat").classList.contains("active")) return;
      $("chatUnread").hidden = latest <= chatSeen;
      if (chatNotified !== null && latestIncoming > Math.max(chatNotified, chatSeen)) {
        notify("Nova mensagem no Chat geral");
      }
      chatNotified = Math.max(chatNotified ?? 0, latestIncoming ?? 0);
      return;
    }

    const last = chatMessages.at(-1)?.id;
    const endpoint = before !== null ? "chat?before=" + before : last ? "chat?after=" + last : "chat";
    const { messages, more } = await api(endpoint);
    if (!current()) return;
    const known = new Set(chatMessages.map(message => message.id));
    const fresh = messages.filter(message => !known.has(message.id));
    const atBottom = chatPanel.scrollHeight - chatPanel.clientHeight - chatPanel.scrollTop < 32;
    const oldHeight = chatPanel.scrollHeight;
    if (!chatMessages.length) {
      chatPanel.innerHTML = fresh.map(messageMarkup).join("") || '<p class="empty">Nenhuma mensagem ainda.</p>';
      chatPanel.scrollTop = chatPanel.scrollHeight;
    } else if (before !== null) {
      chatPanel.insertAdjacentHTML("afterbegin", fresh.map(messageMarkup).join(""));
      chatPanel.scrollTop += chatPanel.scrollHeight - oldHeight;
    } else {
      chatPanel.insertAdjacentHTML("beforeend", fresh.map(messageMarkup).join(""));
      if (atBottom) chatPanel.scrollTop = chatPanel.scrollHeight;
    }
    if (!chatMessages.length || before !== null) chatOlder.hidden = !more;
    chatMessages = before === null ? [...chatMessages, ...fresh] : [...fresh, ...chatMessages];
    chatSeen = Math.max(chatSeen, chatMessages.at(-1)?.id ?? 0);
    chatNotified = Math.max(chatNotified ?? 0, chatSeen);
    try { localStorage.setItem(chatSeenKey(viewer.email), String(chatSeen)); } catch {}
    $("chatUnread").hidden = true;
    showMessage("chatReadError", "");
  } catch (error) {
    if (current() && open) showMessage("chatReadError", error.message);
  } finally {
    if (current()) chatOlder.disabled = false;
  }
}

chatOlder.onclick = () => refreshChat(chatMessages[0].id);
chatForm.elements.message.addEventListener("keydown", event => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat) chatForm.requestSubmit();
});

chatForm.oninput = () => { chatSendId = undefined; };
chatForm.onsubmit = async event => {
  event.preventDefault();
  const submit = chatForm.querySelector("button");
  if (submit.disabled) return;
  const text = chatForm.elements.message.value.trim();
  const file = chatForm.elements.attachment.files[0];
  showMessage("chatSendError", "");
  if (!text && !file) return showMessage("chatSendError", "Escreva uma mensagem ou selecione um anexo.");
  if (file && (file.size === 0 || file.size > 1024 * 1024)) {
    return showMessage("chatSendError", "Selecione um arquivo de até 1 MB que não esteja vazio.");
  }
  const version = chatVersion;
  const sendId = chatSendId ??= crypto.randomUUID();
  submit.disabled = true;
  chatForm.elements.message.readOnly = true;
  chatForm.elements.attachment.disabled = true;
  try {
    const attachment = file ? await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ name: file.name, data: reader.result.split(",")[1] });
      reader.onerror = () => reject(new Error("Não foi possível ler o anexo."));
      reader.readAsDataURL(file);
    }) : null;
    if (version !== chatVersion) return;
    await api("chat", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, attachment, sendId })
    });
    if (version !== chatVersion) return;
    chatForm.reset();
    chatSendId = undefined;
    await refreshChat();
    chatPanel.scrollTop = chatPanel.scrollHeight;
  } catch (error) {
    if (version === chatVersion) showMessage("chatSendError", error.message);
  } finally {
    submit.disabled = false;
    chatForm.elements.message.readOnly = false;
    chatForm.elements.attachment.disabled = false;
  }
};

function tasksByUnit() {
  const unit = $("filterUnit").value;
  return data.tasks.filter(task => !unit || (task.unitId ?? "none") === unit);
}

function matchesDue(task, filter, day) {
  if (!filter) return true;
  if (!task.due || task.status === "Concluída") return false;
  return filter === "today" ? task.due === day : task.due < day;
}

function formatDay(day) {
  return day ? day.split("-").reverse().join("/") : "Não definido";
}

function taskMarkup(task) {
  const checklist = task.checklist ? ` · Checklist: ${task.checklist.filter(Boolean).length}/${CHECKLIST.length}` : "";
  return `<div class="task-item"><div><div class="task-title">${esc(task.title)}</div>
    <div class="task-meta">${esc(unitName(task.unitId))} · ${esc(deptName(task.departmentId))} · ${esc(personName(task.personId))}
    · Prazo: ${formatDay(task.due)}${checklist}</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px">
      <span class="tag ${statusClass(task.status)}">${esc(task.status)}</span><span class="tag tag-priority">${esc(task.priority)}</span>
    </div></div>
    <div class="task-actions">
      <button class="small-btn" data-edit-task="${task.id}">${task.checklist ? "Abrir checklist" : isAdmin() ? "Editar" : "Ver tarefa"}</button>
      <button class="small-btn" data-next-task="${task.id}">${nextAction[task.status].label}</button>
      ${isAdmin() ? `<button class="small-btn" data-delete-task="${task.id}">Excluir</button>` : ""}
    </div></div>`;
}

// Tarefas: por padrão, só as da própria pessoa; o filtro mostra a equipe toda, as não atribuídas ou um funcionário.
const myPerson = () => data.people.find(person => person.email?.trim().toLowerCase() === viewer.email.trim().toLowerCase());
const teamFilter = () => viewer.role !== "employee";

function fillTaskPersonFilter() {
  const select = $("filterTaskPerson");
  select.hidden = !teamFilter();
  if (!teamFilter()) return void (select.value = "");
  const open = new Map();
  for (const task of tasksByUnit()) if (task.status !== "Concluída") open.set(task.personId ?? null, (open.get(task.personId ?? null) ?? 0) + 1);
  const count = key => open.get(key) ? ` (${open.get(key)})` : "";
  const me = myPerson();
  // No filtro entram só as pessoas com acesso ativo ao portal (e quem ainda tem tarefas abertas).
  if (isAdmin() && !accessLoaded) loadAccessUsers();
  const portal = new Set(accessUsers.filter(user => user.ativo).map(user => user.email.trim().toLowerCase()));
  const hasPortal = person => !isAdmin() || !portal.size || portal.has(person.email?.trim().toLowerCase());
  const people = data.people.filter(person => person.id !== me?.id &&
      (open.has(person.id) || (hasPortal(person) && (person.employmentStatus ?? "Ativo") === "Ativo")))
    .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
  const total = [...open.values()].reduce((sum, value) => sum + value, 0);
  const markup = `<option value="me">Minhas tarefas${me ? count(me.id) : ""}</option>
    <option value="">Toda a equipe${total ? ` (${total})` : ""}</option>
    <option value="none">Não atribuídas${count(null)}</option>
    <optgroup label="Funcionário">${people.map(person =>
      `<option value="${person.id}">${esc(person.name)}${person.unitId ? " · " + esc(unitName(person.unitId)) : ""}${count(person.id)}</option>`).join("")}</optgroup>`;
  const selected = select.value || (select.dataset.ready ? "" : "me");
  if (select.dataset.options !== markup) {
    select.innerHTML = markup;
    select.dataset.options = markup;
  }
  select.dataset.ready = "1";
  select.value = Array.from(select.options).some(option => option.value === selected) ? selected : "me";
}

function matchesPerson(task, filter) {
  if (filter === "") return true;
  if (filter === "me") return task.personId != null && task.personId === myPerson()?.id;
  if (filter === "none") return task.personId == null;
  return task.personId === Number(filter);
}

function renderTasks() {
  fillTaskPersonFilter();
  const person = $("filterTaskPerson").value;
  const query = $("searchTasks").value.trim().toLowerCase();
  const status = $("filterStatus").value;
  const dept = $("filterDepartment").value;
  const due = $("filterDue").value;
  const day = localDay();
  const filtered = tasksByUnit().filter(t =>
    matchesPerson(t, person) && (t.title + " " + personName(t.personId)).toLowerCase().includes(query) &&
    (status ? t.status === status : t.status !== "Concluída") && (!dept || String(t.departmentId) === dept) &&
    matchesDue(t, due, day)
  ).sort((a, b) =>
    Number(a.status === "Concluída") - Number(b.status === "Concluída") ||
    (a.due || "9999").localeCompare(b.due || "9999")
  );
  $("taskList").innerHTML = filtered.length ? filtered.map(taskMarkup).join("") : person === "me" && !myPerson()
    ? '<div class="empty">Sua conta ainda não está ligada a um funcionário. No cadastro do funcionário, use o mesmo e-mail do seu login. Enquanto isso, escolha "Toda a equipe" no filtro.</div>'
    : `<div class="empty">${person === "me" ? "Você não tem tarefas com estes filtros." : "Nenhuma tarefa encontrada."}</div>`;
}

function changeStatus(task, status) {
  if (task.status === status) return;
  task.status = status;
  task.completedAt = status === "Concluída" ? Date.now() : null;
}

$("taskList").onclick = event => {
  const button = event.target.closest("button");
  if (!button) return;
  const { editTask, nextTask, deleteTask } = button.dataset;
  const id = Number(editTask ?? nextTask ?? deleteTask);
  const task = data.tasks.find(t => t.id === id);
  if (!task) return;

  if (editTask) openTask(id);
  if (nextTask) {
    const status = nextAction[task.status].status;
    if (status === "Concluída" && task.checklist?.some(checked => !checked)) {
      openTask(id);
      $("taskStatus").value = "Concluída";
      showMessage("taskError", "Marque todos os itens antes de concluir o fechamento.");
      return;
    }
    commit(next => changeStatus(next.tasks.find(t => t.id === id), status), "Status atualizado.", undefined, isAdmin() ? null : id);
  }
  if (deleteTask && confirm("Deseja excluir esta tarefa?")) {
    commit(next => { next.tasks = next.tasks.filter(t => t.id !== id); }, "Tarefa excluída.");
  }
};

function renderOverview() {
  const tasks = tasksByUnit();
  const day = localDay();
  $("metricTotal").textContent = tasks.length;
  $("metricProgress").textContent = tasks.filter(t => t.status === "Em andamento").length;
  $("metricDone").textContent = tasks.filter(t => t.status === "Concluída").length;
  $("metricToday").textContent = tasks.filter(t => matchesDue(t, "today", day)).length;
  $("metricLate").textContent = tasks.filter(t => matchesDue(t, "late", day)).length;
  $("recentTasks").innerHTML = tasks.slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 5).map(t =>
    `<div class="task-item"><div><div class="task-title">${esc(t.title)}</div>
    <div class="task-meta">${esc(unitName(t.unitId))} · ${esc(deptName(t.departmentId))} · ${esc(personName(t.personId))}</div>
    </div><span class="tag ${statusClass(t.status)}">${esc(t.status)}</span></div>`
  ).join("") || '<div class="empty">Nenhuma tarefa cadastrada.</div>';
  $("departmentProgress").innerHTML = data.departments.map(d => {
    const all = tasks.filter(t => t.departmentId === d.id);
    const done = all.filter(t => t.status === "Concluída").length;
    const pct = all.length ? Math.round(done / all.length * 100) : 0;
    return `<div class="progress-row"><div class="progress-label"><b>${esc(d.name)}</b>
      <span>${done}/${all.length} concluídas · ${pct}%</span></div>
      <div class="progress"><span style="width:${pct}%"></span></div></div>`;
  }).join("");
}

function showDue(filter) {
  $("filterTaskPerson").value = "";
  $("searchTasks").value = "";
  $("filterStatus").value = "";
  $("filterDepartment").value = "";
  $("filterDue").value = filter;
  showPage("tasks");
  renderTasks();
}

$("dueToday").onclick = () => showDue("today");
$("dueLate").onclick = () => showDue("late");

function renderUnits() {
  $("unitCards").innerHTML = data.units.map(unit =>
    `<article class="department-card"><h3>${esc(unit.name)}</h3>
      <div class="dept-stats">${unit.store ? "Loja" : "Administrativa"}</div>
      ${unit.cnpj ? `<div class="dept-stats">CNPJ: ${esc(formatCnpj(unit.cnpj))}</div>` : ""}
      ${unit.address ? `<div class="dept-stats">${esc(unit.address)}</div>` : ""}
      ${unit.legalName ? `<div class="dept-stats">Razão social: ${esc(unit.legalName)}</div>` : ""}
      ${unit.city ? `<div class="dept-stats">Cidade do recibo: ${esc(unit.city)}</div>` : ""}
      <div class="dept-stats">Código de acesso da unidade: <code>${esc(unit.id)}</code></div>
      <div class="department-actions"><button class="small-btn" data-edit-unit="${esc(unit.id)}">Editar</button><button class="small-btn" data-unit-documents="${esc(unit.id)}">Documentos</button></div>
    </article>`
  ).join("") || '<div class="empty">Nenhuma unidade cadastrada.</div>';
}

function openUnit(unit) {
  if (!isAdmin()) return;
  $("unitDialogTitle").textContent = unit ? "Editar unidade" : "Nova unidade";
  $("unitId").value = unit?.id ?? "";
  $("unitName").value = unit?.name ?? "";
  $("unitType").value = unit?.store === false ? "office" : "store";
  $("unitType").disabled = Boolean(unit);
  $("unitCnpj").value = formatCnpj(unit?.cnpj ?? "");
  $("unitAddress").value = unit?.address ?? "";
  $("unitLegalName").value = unit?.legalName ?? "";
  $("unitCity").value = unit?.city ?? "";
  showMessage("unitError", "");
  $("unitDialog").showModal();
}

$("addUnit").onclick = () => openUnit();
$("unitCards").onclick = event => {
  const documentsUnit = event.target.closest("[data-unit-documents]")?.dataset.unitDocuments;
  if (documentsUnit) return openUnitDocuments(documentsUnit);
  const id = event.target.closest("[data-edit-unit]")?.dataset.editUnit;
  const unit = data.units.find(row => row.id === id);
  if (unit) openUnit(unit);
};

$("unitForm").addEventListener("submit", async event => {
  event.preventDefault();
  const id = $("unitId").value;
  const name = $("unitName").value.trim();
  if (!name || data.units.some(unit => unit.id !== id && unitNameKey(unit.name) === unitNameKey(name))) {
    showMessage("unitError", name ? "Já existe uma unidade com esse nome." : "Informe o nome da unidade.");
    return;
  }
  const store = $("unitType").value === "store";
  const cnpjInput = $("unitCnpj").value.trim();
  const cnpj = cnpjInput ? cleanCnpj(cnpjInput) : "";
  if (cnpj === null) {
    showMessage("unitError", "CNPJ inválido. Confira os dígitos.");
    return;
  }
  const address = $("unitAddress").value.trim();
  const legalName = $("unitLegalName").value.trim();
  const city = $("unitCity").value.trim();
  if (await commit(next => {
    const unit = next.units.find(row => row.id === id);
    if (unit) Object.assign(unit, { name, cnpj, address, legalName, city });
    else next.units.push({ id: crypto.randomUUID(), name, store, cnpj, address, legalName, city });
  }, id ? "Unidade atualizada." : "Unidade cadastrada.", "unitError")) {
    $("unitDialog").close();
  }
});

function renderDepartments() {
  const tasks = tasksByUnit();
  $("departmentCards").innerHTML = data.departments.map(d => {
    const taskCount = tasks.filter(t => t.departmentId === d.id).length;
    const people = data.people.filter(p => p.departmentId === d.id).length;
    return `<article class="department-card"><h3>${esc(d.name)}</h3><p>${esc(d.description || "Sem descrição")}</p>
      <div class="dept-stats">${people} funcionário(s) · ${taskCount} tarefa(s) na seleção</div>
      <div class="department-actions">
        <button class="small-btn" data-edit-department="${d.id}" aria-label="Editar departamento ${esc(d.name)}">Editar</button>
        <button class="small-btn" data-delete-department="${d.id}" aria-label="Excluir departamento ${esc(d.name)}">Excluir</button>
      </div></article>`;
  }).join("") || '<div class="empty">Nenhum departamento cadastrado.</div>';
}

$("departmentCards").onclick = event => {
  const button = event.target.closest("button");
  if (!button) return;
  const { editDepartment, deleteDepartment } = button.dataset;
  const department = data.departments.find(d => d.id === Number(editDepartment ?? deleteDepartment));
  if (!department) return;
  if (editDepartment) openDepartment(department);
  else openDeleteDepartment(department);
};

// Excluídos: só o escritório vê e restaura. O servidor guarda todo funcionário que sai do cadastro.
function removedOption() {
  const select = $("filterPeopleStatus");
  let option = select.querySelector('option[value="excluidos"]');
  const removed = data.removedPeople ?? [];
  if (!isAdmin()) {
    if (option?.selected) select.value = "";
    option?.remove();
    return;
  }
  if (!option) {
    option = document.createElement("option");
    option.value = "excluidos";
    select.append(option);
  }
  option.textContent = `Excluídos (${removed.length})`;
}

function renderRemovedPeople(unit, job, query) {
  const rows = (data.removedPeople ?? []).filter(p => (!unit || (unit === "none" ? !p.unitId : p.unitId === unit)) &&
    (!job || unitNameKey(p.jobTitle ?? "") === job) && `${p.name} ${p.jobTitle ?? ""}`.toLocaleLowerCase("pt-BR").includes(query))
    .sort((a, b) => b.removedAt - a.removedAt);
  $("peopleTable").innerHTML = rows.map(p =>
    `<tr><td><b>${esc(p.name)}</b></td><td>${esc(unitName(p.unitId))}</td><td>${esc(p.jobTitle || "–")}</td><td>${p.preferredShiftId ? `Turno ${p.preferredShiftId}` : "A definir"}</td>
      <td><span class="tag doc-expired">Excluído</span><small class="signed-meta">${esc(new Date(p.removedAt).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" }))}${p.removedBy ? " por " + esc(p.removedBy) : ""}</small></td>
      <td>${esc(p.email || "–")}</td><td>${esc(deptName(p.departmentId))}</td><td>${esc(p.role)}</td>
      <td><div class="person-actions"><button class="small-btn" data-restore-person="${p.id}">Restaurar</button></div></td></tr>`
  ).join("") || '<tr><td colspan="9" class="empty">Nenhum funcionário excluído.</td></tr>';
}

function renderPeople() {
  removedOption();
  const unit = $("filterUnit").value;
  const status = $("filterPeopleStatus").value;
  const job = $("filterPeopleJob").value;
  const query = $("searchPeople").value.trim().toLocaleLowerCase("pt-BR");
  if (status === "excluidos") return renderRemovedPeople(unit, job, query);
  const people = data.people.filter(p => (!unit || (unit === "none" ? !p.unitId : p.unitId === unit)) &&
    (!status || (status === "incompleto" ? !p.preferredShiftId || !p.departmentId : (p.employmentStatus ?? "Ativo") === status)) &&
    (!job || unitNameKey(p.jobTitle ?? "") === job) && `${p.name} ${p.jobTitle ?? ""}`.toLocaleLowerCase("pt-BR").includes(query));
  $("peopleTable").innerHTML = people.map(p =>
    `<tr><td><b>${esc(p.name)}</b></td><td>${esc(unitName(p.unitId))}</td><td>${esc(p.jobTitle || "–")}</td><td>${p.preferredShiftId ? `Turno ${p.preferredShiftId}` : "A definir"}</td><td>${esc(p.employmentStatus ?? "Ativo")}</td><td>${esc(p.email || "–")}</td><td>${esc(deptName(p.departmentId))}</td>
      <td>${esc(p.role)}</td><td><div class="person-actions">${[
        isAdmin() || (viewer.role === "manager" && p.unitId === viewer.unitId)
          ? `<button class="small-btn" data-edit-person="${p.id}" aria-label="Editar funcionário ${esc(p.name)}">Editar</button>` : "",
        isAdmin() ? `<button class="small-btn" data-hr-person="${p.id}" aria-label="Dados de RH de ${esc(p.name)}">RH</button>` : "",
        isAdmin() ? `<button class="small-btn" data-delete-person="${p.id}">Excluir</button>` : ""
      ].join("") || "–"}</div></td></tr>`
  ).join("") || '<tr><td colspan="9" class="empty">Nenhum funcionário encontrado.</td></tr>';
}
$("searchPeople").oninput = renderPeople;
$("filterPeopleStatus").onchange = renderPeople;
$("filterPeopleJob").onchange = renderPeople;

let accessUsers = [];
let accessLoaded = false;
let editingAccess;
let loadingAccess = false;

function renderAccessUsers() {
  $("accessTable").innerHTML = accessUsers.map(user => `<tr>
    <td><b>${esc(user.email)}</b></td><td>${esc(accessRoles[user.perfil])}</td>
    <td>${esc(user.unidade === null ? "Todas" : unitName(user.unidade))}</td>
    <td>${user.ativo ? "Ativo" : "Desativado"}</td>
    <td>${user.email.toLowerCase() === viewer.email ? "Sua conta" :
      `<button class="small-btn" type="button" data-access-email="${esc(user.email)}">Editar</button>`}
      ${user.ativo ? `<button class="small-btn" type="button" data-password-email="${esc(user.email)}">Gerar link de senha</button>` : ""}</td>
  </tr>`).join("") || '<tr><td colspan="5" class="empty">Nenhum acesso cadastrado.</td></tr>';
}

async function loadAccessUsers() {
  if (!isAdmin() || loadingAccess) return;
  loadingAccess = true;
  showMessage("accessListError", "");
  try {
    const { users } = await api("access-users");
    if (!isAdmin()) return;
    accessUsers = users;
    accessLoaded = true;
    renderAccessUsers();
    renderTasks();
  } catch (error) {
    accessUsers = [];
    accessLoaded = true; // Sem a lista, o filtro de tarefas mostra todos, em vez de tentar de novo a cada tela.
    renderAccessUsers();
    showMessage("accessListError", error.message);
  } finally {
    loadingAccess = false;
  }
}

function accessNeedsUnit(role) {
  return role === "manager" || role === "employee";
}

function updateAccessUnitField() {
  const needsUnit = accessNeedsUnit($("accessRole").value);
  $("accessUnitLabel").hidden = !needsUnit;
  $("accessUnit").disabled = !needsUnit;
  $("accessUnit").required = needsUnit;
}

function openAccess(user) {
  if (!isAdmin() || loadingAccess) return;
  editingAccess = user;
  $("accessDialogTitle").textContent = user ? "Editar acesso" : "Novo acesso";
  $("accessEmail").value = user?.email ?? "";
  $("accessEmail").readOnly = Boolean(user);
  $("accessRole").value = user?.perfil ?? "employee";
  $("accessUnit").value = user?.unidade ?? "";
  $("accessActive").value = String(user?.ativo ?? 1);
  updateAccessUnitField();
  showMessage("accessError", "");
  $("accessDialog").showModal();
}

$("addAccess").onclick = () => openAccess();
$("refreshAccess").onclick = loadAccessUsers;
$("accessRole").onchange = updateAccessUnitField;
$("accessTable").onclick = async event => {
  const linkButton = event.target.closest("[data-password-email]");
  if (linkButton && isAdmin()) {
    linkButton.disabled = true;
    const email = linkButton.dataset.passwordEmail;
    try {
      const { token } = await postAuth("password-link", { email });
      const link = new URL("/", location.origin);
      link.hash = "senha=" + token;
      $("passwordLink").value = link.href;
      $("passwordLinkHelp").textContent = `Compartilhe este link individualmente com ${email}. Ele vale por 1 hora e funciona uma vez.`;
      $("passwordLinkDialog").showModal();
    } catch (error) {
      showMessage("accessListError", error.message);
    } finally {
      linkButton.disabled = false;
    }
    return;
  }
  const email = event.target.closest("[data-access-email]")?.dataset.accessEmail;
  const user = accessUsers.find(row => row.email === email);
  if (user) openAccess(user);
};

$("accessForm").addEventListener("submit", async event => {
  event.preventDefault();
  const submit = $("saveAccess");
  if (!isAdmin() || submit.disabled) return;
  const perfil = $("accessRole").value;
  const payload = {
    email: $("accessEmail").value.trim(), perfil,
    unidade: accessNeedsUnit(perfil) ? $("accessUnit").value : null,
    ativo: Number($("accessActive").value), anterior: editingAccess
  };
  submit.disabled = true;
  showMessage("accessError", "");
  try {
    await api("access-users", {
      method: editingAccess ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    $("accessDialog").close();
    notify("Acesso salvo.");
    await loadAccessUsers();
  } catch (error) {
    showMessage("accessError", error.message);
  } finally {
    submit.disabled = false;
  }
});

$("peopleTable").onclick = event => {
  const button = event.target.closest("button");
  if (!button) return;
  const { editPerson, deletePerson, hrPerson, restorePerson } = button.dataset;
  if (restorePerson) return restoreRemovedPerson(Number(restorePerson));
  const id = Number(editPerson ?? deletePerson ?? hrPerson);
  const person = data.people.find(p => p.id === id);
  if (!person) return;
  if (hrPerson) {
    openHr(id);
    return;
  }
  if (editPerson) {
    openPerson(person);
    return;
  }
  if (data.tasks.some(t => t.personId === id)) {
    notify("Reatribua as tarefas antes de excluir este funcionário.");
    return;
  }
  if (confirm(`Excluir ${person.name}? O cadastro vai para Situação → Excluídos e pode ser restaurado.`)) {
    commit(next => { next.people = next.people.filter(p => p.id !== id); }, "Funcionário excluído.");
  }
};

function restoreRemovedPerson(id) {
  const person = (data.removedPeople ?? []).find(row => row.id === id);
  if (!person) return;
  const email = person.email?.trim().toLowerCase();
  const taken = email && data.people.find(row => row.email?.trim().toLowerCase() === email);
  if (taken) return notify(`O e-mail ${person.email} já está no cadastro de ${taken.name}. Altere um dos dois antes de restaurar.`);
  if (!confirm(`Restaurar ${person.name} no cadastro de funcionários?`)) return;
  commit(next => {
    const { removedAt, removedBy, ...restored } = next.removedPeople.find(row => row.id === id);
    if (restored.departmentId != null && !next.departments.some(department => department.id === restored.departmentId)) restored.departmentId = null;
    if (restored.unitId != null && !next.units.some(unit => unit.id === restored.unitId)) restored.unitId = null;
    next.people.push(restored);
    next.removedPeople = next.removedPeople.filter(row => row.id !== id);
  }, `${person.name} foi restaurado.`);
}

function renderReports() {
  const tasks = tasksByUnit();
  const total = tasks.length;
  const done = tasks.filter(t => t.status === "Concluída").length;
  const percent = total ? Math.round(done / total * 100) : 0;
  $("reportSummary").innerHTML = `<article class="report-box"><h3>Conclusão de tarefas</h3>
    <div class="report-number">${percent}%</div><div class="progress"><span style="width:${percent}%"></span></div>
    <p class="task-meta">${done} de ${total} tarefa(s) concluída(s)</p></article>
    <article class="report-box"><h3>Distribuição por status</h3>${STATUSES.map(status =>
      `<div class="progress-label" style="margin-top:18px"><span>${status}</span><b>${tasks.filter(t => t.status === status).length}</b></div>`
    ).join("")}</article>`;
}

function populateSelects() {
  function options(id, markup) {
    const select = $(id);
    if (select.dataset.options === markup) return;
    const selected = select.value;
    select.innerHTML = markup;
    select.dataset.options = markup;
    if (Array.from(select.options).some(option => option.value === selected)) select.value = selected;
  }

  const departments = data.departments.map(d => `<option value="${d.id}">${esc(d.name)}</option>`).join("");
  options("taskDepartment", departments);
  options("personDepartment", '<option value="">Sem departamento</option>' + departments);
  const jobs = new Map(data.people.filter(p => p.jobTitle?.trim()).map(p => [unitNameKey(p.jobTitle), p.jobTitle.trim()]));
  options("filterPeopleJob", '<option value="">Todos os cargos</option>' + [...jobs].sort((a, b) => a[1].localeCompare(b[1], "pt-BR")).map(([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`).join(""));
  options("filterDepartment", '<option value="">Todos os departamentos</option>' + departments);
  options("taskPerson", '<option value="">Não atribuído</option>' + data.people.filter(p => p.unitId
    ? data.units.some(unit => unit.id === p.unitId && !unit.store)
    : data.departments.some(department => department.id === p.departmentId)
  ).map(p =>
    `<option value="${p.id}">${esc(p.name)} · ${esc(deptName(p.departmentId))}</option>`
  ).join(""));
  const units = data.units.map(unit => `<option value="${esc(unit.id)}">${esc(unit.name)}</option>`).join("");
  options("filterUnit", '<option value="">Todas as unidades</option>' + units +
    (isAdmin() ? '<option value="none">Sem unidade</option>' : ""));
  options("taskUnit", '<option value="">Sem unidade</option>' + units);
  options("personUnit", '<option value="">Selecione uma unidade</option>' + units);
  options("accessUnit", '<option value="">Selecione uma unidade</option>' + units);
}

function render() {
  populateSelects();
  renderOverview();
  renderTasks();
  if (isAdmin()) renderUnits();
  renderDepartments();
  renderPeople();
  renderReports();
  renderCashRoutine();
}

function openTask(id) {
  const task = data.tasks.find(t => t.id === id);
  const checklist = task?.checklist;
  const selectedUnit = $("filterUnit").value;
  $("taskDialogTitle").textContent = task ? "Editar tarefa" : "Nova tarefa";
  $("taskId").value = task?.id ?? "";
  $("taskTitle").value = task?.title ?? "";
  $("taskDescription").value = task?.description ?? "";
  $("taskUnit").value = task ? task.unitId ?? "" : selectedUnit === "none" ? "" : selectedUnit;
  $("taskDepartment").value = task?.departmentId ?? ($("filterDepartment").value || data.departments[0]?.id || "");
  const previousAssignee = $("taskPerson").querySelector("[data-previous-assignee]");
  previousAssignee?.remove();
  if (task?.personId && !Array.from($("taskPerson").options).some(option => Number(option.value) === task.personId)) {
    const assigned = data.people.find(person => person.id === task.personId);
    if (assigned) {
      const option = new Option(assigned.name, String(assigned.id));
      option.hidden = true;
      option.dataset.previousAssignee = "true";
      $("taskPerson").add(option);
    }
  }
  $("taskPerson").value = task?.personId ?? "";
  $("taskDue").value = task?.due ?? "";
  $("taskPriority").value = task?.priority ?? "Média";
  $("taskStatus").value = task?.status ?? "Pendente";
  for (const field of ["taskTitle", "taskDescription", "taskDepartment", "taskPerson", "taskPriority"]) {
    $(field).disabled = !isAdmin();
  }
  $("taskUnit").disabled = !isAdmin() || Boolean(checklist);
  $("taskDue").disabled = !isAdmin() || Boolean(checklist);
  $("cashChecklist").hidden = !checklist;
  $("cashChecklistItems").innerHTML = checklist ? CHECKLIST.map((label, i) =>
    `<label><input type="checkbox"${checklist[i] ? " checked" : ""}> ${esc(label)}</label>`
  ).join("") : "";
  showMessage("taskError", "");
  $("taskDialog").showModal();
}

$("taskForm").addEventListener("submit", async event => {
  event.preventDefault();
  const id = Number($("taskId").value);
  const task = data.tasks.find(t => t.id === id);
  const item = {
    title: $("taskTitle").value.trim(),
    description: $("taskDescription").value.trim(),
    unitId: $("taskUnit").value || null,
    departmentId: Number($("taskDepartment").value),
    personId: Number($("taskPerson").value) || null,
    due: $("taskDue").value,
    priority: $("taskPriority").value
  };
  const status = $("taskStatus").value;
  if (!item.title || !item.departmentId) {
    showMessage("taskError", "Preencha o título e o departamento.");
    return;
  }
  if (task?.checklist) {
    item.checklist = Array.from($("cashChecklistItems").querySelectorAll("input"), input => input.checked);
    if (status === "Concluída" && item.checklist.some(checked => !checked)) {
      showMessage("taskError", "Marque todos os itens antes de concluir o fechamento.");
      return;
    }
  }
  if (await commit(next => {
    const existing = next.tasks.find(t => t.id === id);
    if (existing) {
      Object.assign(existing, item);
      changeStatus(existing, status);
    } else {
      const added = { id: nextId(next.tasks), ...item, createdAt: Date.now() };
      changeStatus(added, status);
      next.tasks.unshift(added);
    }
  }, "Tarefa sincronizada.", "taskError", isAdmin() ? null : id)) $("taskDialog").close();
});

$("newTask").onclick = $("newTaskTop").onclick = () => openTask();

function openDepartment(department) {
  $("departmentDialogTitle").textContent = department ? "Editar departamento" : "Novo departamento";
  $("departmentId").value = department?.id ?? "";
  $("departmentName").value = department?.name ?? "";
  $("departmentDescription").value = department?.description ?? "";
  showMessage("departmentError", "");
  $("departmentDialog").showModal();
}

$("addDepartment").onclick = () => openDepartment();
$("departmentForm").addEventListener("submit", async event => {
  event.preventDefault();
  const id = Number($("departmentId").value);
  const name = $("departmentName").value.trim();
  const description = $("departmentDescription").value.trim();
  if (!name || data.departments.some(d => d.id !== id && d.name.trim().toLowerCase() === name.toLowerCase())) {
    showMessage("departmentError", name ? "Este departamento já existe." : "Informe o nome do departamento.");
    return;
  }
  if (await commit(next => {
    const department = next.departments.find(d => d.id === id);
    if (department) Object.assign(department, { name, description });
    else next.departments.push({ id: nextId(next.departments), name, description });
  }, id ? "Departamento atualizado." : "Departamento cadastrado.", "departmentError")) {
    $("departmentDialog").close();
  }
});

function departmentLinks(id) {
  const tasks = data.tasks.filter(t => t.departmentId === id).length;
  const people = data.people.filter(p => p.departmentId === id).length;
  const cashRoutine = data.cashDepartmentId === id && data.cashRoutines.some(r => r.active);
  return { tasks, people, cashRoutine, needsTransfer: Boolean(tasks || people || cashRoutine) };
}

function openDeleteDepartment(department) {
  const { tasks, people, cashRoutine, needsTransfer } = departmentLinks(department.id);
  const destinations = data.departments.filter(d => d.id !== department.id);
  const blocked = needsTransfer && !destinations.length;
  const summary = [`Excluir “${department.name}”?`];
  if (needsTransfer) {
    summary.push(`Vínculos em todas as unidades: ${tasks} tarefa(s) e ${people} funcionário(s).`);
    if (cashRoutine) summary.push("O fechamento diário ativo também será transferido.");
    if (blocked) summary.push("Cadastre outro departamento para receber os vínculos antes de excluir este.");
  }
  $("deleteDepartmentId").value = department.id;
  $("deleteDepartmentSummary").textContent = summary.join(" ");
  $("transferDepartmentLabel").hidden = !needsTransfer || blocked;
  $("transferDepartment").required = needsTransfer && !blocked;
  $("transferDepartment").innerHTML = '<option value="">Selecione o departamento</option>' +
    destinations.map(d => `<option value="${d.id}">${esc(d.name)}</option>`).join("");
  $("confirmDeleteDepartment").disabled = blocked;
  showMessage("deleteDepartmentError", "");
  $("deleteDepartmentDialog").showModal();
}

$("deleteDepartmentForm").addEventListener("submit", async event => {
  event.preventDefault();
  const id = Number($("deleteDepartmentId").value);
  const { needsTransfer } = departmentLinks(id);
  const destination = needsTransfer ? Number($("transferDepartment").value) : null;
  if (needsTransfer && !data.departments.some(d => d.id === destination && d.id !== id)) {
    showMessage("deleteDepartmentError", "Selecione outro departamento para receber os vínculos. Se as opções mudaram, reabra esta janela.");
    return;
  }
  if (await commit(next => {
    for (const record of [...next.tasks, ...next.people]) {
      if (record.departmentId === id) record.departmentId = destination;
    }
    if (next.cashDepartmentId === id) next.cashDepartmentId = destination;
    next.departments = next.departments.filter(d => d.id !== id);
  }, "Departamento excluído.", "deleteDepartmentError")) $("deleteDepartmentDialog").close();
});

function openPerson(person) {
  $("personDialogTitle").textContent = person ? "Editar funcionário" : "Novo funcionário";
  $("personId").value = person?.id ?? "";
  $("personName").value = person?.name ?? "";
  $("personEmail").value = person?.email ?? "";
  $("personDepartment").value = person?.departmentId ?? "";
  const unitManager = viewer.role === "manager";
  $("personUnit").value = unitManager ? viewer.unitId : person ? person.unitId ?? "" : $("filterUnit").value === "none" ? "" : $("filterUnit").value;
  $("personUnit").disabled = unitManager;
  $("personJob").value = person?.jobTitle ?? "";
  // Mudança de cargo e transferência ficam com o escritório, que registra o histórico.
  $("personJob").disabled = unitManager && Boolean(person);
  $("personShift").innerHTML = '<option value="">A definir</option>' + Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}">Turno ${i + 1}</option>`).join("");
  $("personShift").value = person?.preferredShiftId ?? "";
  $("personEmploymentStatus").value = person?.employmentStatus ?? "Ativo";
  $("personRole").value = person?.role ?? "Funcionário";
  showMessage("personError", "");
  $("personDialog").showModal();
}

$("addPerson").onclick = () => openPerson();
let importPeopleRows = [];
let importUnits = [];
let importReference = null;
$("importPeople").onclick = () => {
  $("importPeopleForm").reset();
  importPeopleRows = [];
  importUnits = [];
  importReference = null;
  $("importPeopleMapping").replaceChildren();
  $("importPeopleSummary").textContent = "";
  $("confirmPeopleImport").disabled = true;
  showMessage("importPeopleError", "");
  $("importPeopleDialog").showModal();
};
$("importPeopleFile").onchange = async () => {
  importPeopleRows = [];
  importUnits = [];
  importReference = null;
  const mapping = $("importPeopleMapping");
  mapping.replaceChildren();
  $("confirmPeopleImport").disabled = true;
  $("importPeopleSummary").textContent = "";
  showMessage("importPeopleError", "");
  try {
    const file = $("importPeopleFile").files[0];
    if (!file || file.size > 500000) throw new Error("Selecione um arquivo de até 500 KB.");
    const parsed = JSON.parse(await file.text());
    // Aceita a lista simples de funcionários ou o arquivo completo com lojas e dados de RH.
    const rows = Array.isArray(parsed) ? parsed : parsed?.funcionarios;
    const units = Array.isArray(parsed) ? [] : parsed?.unidades ?? [];
    if (!Array.isArray(rows) || !rows.length || rows.length > 1000 || rows.some(p =>
      !p || typeof p.name !== "string" || !p.name.trim() || p.name.length > 100 ||
      typeof p.unit !== "string" || !p.unit.trim() || p.unit.length > 100 ||
      typeof p.jobTitle !== "string" || p.jobTitle.length > 100 ||
      typeof p.email !== "string" || p.email.length > 150 || (p.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.email)) ||
      (p.cpf != null && typeof p.cpf !== "string") || (p.admissao != null && typeof p.admissao !== "string") ||
      (p.salarioCentavos != null && !Number.isSafeInteger(p.salarioCentavos)))) {
      throw new Error("Arquivo inválido. Confira os campos nome, unidade, cargo e e-mail.");
    }
    if (!Array.isArray(units) || units.some(u => !u || typeof u.nome !== "string" ||
        (u.cnpj != null && typeof u.cnpj !== "string") || (u.endereco != null && typeof u.endereco !== "string"))) {
      throw new Error("Arquivo inválido. Confira os dados das unidades.");
    }
    const hasHr = rows.some(p => p.cpf || p.admissao || p.salarioCentavos);
    if (hasHr && !isAdmin()) throw new Error("Somente o escritório importa dados de RH.");
    if (hasHr && !/^\d{4}-\d{2}-\d{2}$/.test(parsed.dataReferencia ?? "")) throw new Error("Informe a data de referência da planilha no arquivo.");
    importPeopleRows = rows;
    importUnits = units;
    importReference = hasHr ? parsed.dataReferencia : null;
    for (const unit of new Set(rows.map(p => p.unit))) {
      const count = rows.filter(p => p.unit === unit).length;
      const label = document.createElement("label");
      label.textContent = `${unit} (${count} funcionários)`;
      const select = document.createElement("select");
      select.required = true;
      select.dataset.sourceUnit = unit;
      select.add(new Option("Selecione a unidade de destino", ""));
      for (const target of data.units) select.add(new Option(target.name, target.id));
      const target = data.units.find(target => unitNameKey(target.name) === unitNameKey(unit));
      if (target) select.value = target.id;
      label.append(select);
      mapping.append(label);
    }
    mapping.onchange = previewImport;
    previewImport();
    $("confirmPeopleImport").disabled = false;
  } catch (error) {
    showMessage("importPeopleError", error.message);
  }
};
function importMapping() {
  return new Map([...$("importPeopleMapping").querySelectorAll("select")].map(s => [s.dataset.sourceUnit, s.value]));
}

// Prévia: mostra quem seria criado como novo, para evitar duplicar alguém cadastrado com outro nome.
function previewImport() {
  const mapping = importMapping();
  if ([...mapping.values()].some(id => !data.units.some(unit => unit.id === id))) {
    $("importPeopleSummary").textContent = `${importPeopleRows.length} registros. Selecione a unidade de destino de cada loja para ver a prévia.`;
    return;
  }
  const trial = structuredClone(data);
  const known = new Set(trial.people.map(p => p.id));
  const result = importEmployees(trial, importPeopleRows, mapping);
  const created = trial.people.filter(p => !known.has(p.id)).map(p => p.name);
  const hr = importReference ? ` Dados de RH: ${importPeopleRows.filter(p => p.cpf).length} CPFs, ${importPeopleRows.filter(p => p.admissao).length} admissões e ${importPeopleRows.filter(p => p.salarioCentavos).length} salários (referência ${importReference.split("-").reverse().join("/")}).` : "";
  $("importPeopleSummary").textContent = `Prévia: ${result.imported} novos, ${result.updated} atualizados e ${result.skipped} sem alteração.` +
    (created.length ? ` Novos: ${created.join(", ")}. Se alguém já existe com outro nome, corrija o nome antes de importar.` : "") +
    (result.conflicts.length ? ` Com conflito de unidade: ${result.conflicts.join(", ")}.` : "") + hr +
    " A importação não cria acessos ao painel.";
}

function findImported(row, mapping) {
  const unitId = mapping.get(row.unit);
  const email = row.email.trim().toLowerCase();
  return (email && data.people.find(p => p.email.trim().toLowerCase() === email)) ||
    data.people.find(p => p.unitId === unitId && looseKey(p.name) === looseKey(row.name));
}

$("importPeopleForm").onsubmit = async event => {
  event.preventDefault();
  if (!importPeopleRows.length) return;
  const mapping = importMapping();
  if ([...mapping.values()].some(id => !data.units.some(unit => unit.id === id))) return showMessage("importPeopleError", "Selecione todas as unidades de destino.");
  if (new Set(mapping.values()).size !== mapping.size) return showMessage("importPeopleError", "Vincule cada loja de origem a uma unidade diferente.");
  const next = structuredClone(data);
  for (const source of importUnits) {
    const unit = next.units.find(u => u.id === mapping.get(source.nome));
    if (!unit) continue;
    const cnpj = source.cnpj ? cleanCnpj(source.cnpj) : null;
    if (cnpj) unit.cnpj = cnpj;
    if (source.endereco?.trim()) unit.address = source.endereco.trim().slice(0, 200);
  }
  const { imported, updated, skipped, conflicts: names } = importEmployees(next, importPeopleRows, mapping);
  const conflicts = names.map(name => `${name} (unidade ou e-mail diferente do cadastro)`);
  if (await saveData(next, "importPeopleError")) {
    let summary = `${imported} novos, ${updated} atualizados e ${skipped} já cadastrados.`;
    if (importReference) {
      const registros = importPeopleRows.map(row => ({ row, person: findImported(row, mapping) }))
        .filter(({ row, person }) => person && (row.cpf || row.admissao || row.salarioCentavos))
        .map(({ row, person }) => ({ pessoaId: person.id, cpf: row.cpf || null, admissao: row.admissao || null, salario: row.salarioCentavos ?? null }));
      try {
        const hr = await api("rh/importar", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ referencia: importReference, registros })
        });
        summary += ` RH: ${hr.cadastros} cadastros e ${hr.salarios} salários registrados.`;
        if (hr.avisos.length) conflicts.push(...hr.avisos.map(a => `${a.nome} (${a.motivo})`));
      } catch (error) {
        conflicts.push("dados de RH não importados: " + error.message);
      }
    }
    if (conflicts.length) {
      $("importPeopleSummary").textContent = summary;
      showMessage("importPeopleError", `Revise: ${conflicts.join("; ")}. Os demais registros foram salvos.`);
    } else {
      $("importPeopleDialog").close();
      notify(summary);
    }
  }
};
$("personForm").addEventListener("submit", async event => {
  event.preventDefault();
  const id = Number($("personId").value);
  const email = $("personEmail").value.trim().toLowerCase();
  const name = $("personName").value.trim();
  const departmentId = Number($("personDepartment").value) || null;
  const role = $("personRole").value;
  const unitId = $("personUnit").value;
  const jobTitle = $("personJob").value.trim();
  const preferredShiftId = Number($("personShift").value) || null;
  const employmentStatus = $("personEmploymentStatus").value;
  if (!name || !unitId) {
    showMessage("personError", "Preencha o nome e selecione a unidade.");
    return;
  }
  if (email && data.people.some(p => p.id !== id && p.email.trim().toLowerCase() === email)) {
    showMessage("personError", "Este e-mail já está cadastrado.");
    return;
  }
  if (!isAdmin()) {
    const fields = { name, email, departmentId, role, employmentStatus, preferredShiftId };
    if (!id) fields.jobTitle = jobTitle;
    if (await savePerson(id, fields)) {
      $("personDialog").close();
      notify(id ? "Funcionário atualizado." : "Funcionário cadastrado.");
    }
    return;
  }
  if (await commit(next => {
    const person = next.people.find(p => p.id === id);
    const fields = { name, email, departmentId, role, unitId, jobTitle, employmentStatus, preferredShiftId };
    if (person) Object.assign(person, fields);
    else next.people.push({ id: personId(next), ...fields });
  }, id ? "Funcionário atualizado." : "Funcionário cadastrado.", "personError")) {
    $("personDialog").close();
  }
});

// Gestor de unidade grava um funcionário por vez; o servidor confere a unidade.
async function savePerson(id, person) {
  if (saving || loading) {
    showMessage("personError", "A sincronização está em andamento. Tente novamente.");
    return false;
  }
  saving = true;
  try {
    applySnapshot(await api(id ? "people/" + id : "people", {
      method: id ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision, person })
    }));
    return true;
  } catch (error) {
    showMessage("personError", error.message);
    return false;
  } finally {
    saving = false;
  }
}

const hrKinds = { salario: "Salário", cargo: "Cargo", unidade: "Unidade" };
const hrOrigins = { inicial: "Valor anterior ao histórico", cadastro: "Cadastro", alteracao: "Alteração", correcao: "Correção" };
const money = cents => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const dayLabel = day => day ? day.split("-").reverse().join("/") : "Não informada";
let hrPersonId = null;

function hrValue(kind, value) {
  if (value === null || value === undefined || value === "") return "–";
  if (kind === "salario") return money(value);
  return kind === "unidade" ? unitName(value) : value;
}

function parseMoney(text) {
  let value = text.replace(/R\$|\s/g, "");
  if (value.includes(",")) value = value.replace(/\./g, "").replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return null;
  const cents = Math.round(Number(value) * 100);
  return cents > 0 ? cents : null;
}

function renderHr(profile) {
  hrPersonId = profile.pessoa.id;
  $("hrDialogTitle").textContent = "Dados de RH · " + profile.pessoa.name;
  $("hrCpf").value = formatCpf(profile.cadastro.cpf);
  $("hrAdmission").value = profile.cadastro.admissao ?? "";
  $("hrCurrent").innerHTML = Object.entries(hrKinds).map(([kind, label]) =>
    `<div><span>${label} vigente</span><b>${esc(hrValue(kind, profile.vigente[kind]))}</b></div>`).join("");
  $("hrHistory").innerHTML = Object.entries(hrKinds).map(([kind, label]) => {
    const rows = [...profile.historico[kind]].reverse();
    return `<h3>Histórico de ${label.toLowerCase()}</h3><div class="table-wrap"><table><thead><tr><th>Início</th><th>${label}</th><th>Origem</th><th>Motivo</th><th>Registrado por</th><th>Em</th></tr></thead><tbody>${
      rows.map(row => `<tr><td>${esc(dayLabel(row.data_inicio))}</td><td><b>${esc(hrValue(kind, row.valor))}</b></td><td>${esc(hrOrigins[row.origem])}</td><td>${esc(row.motivo)}</td><td>${esc(row.registrado_por)}</td><td>${esc(new Date(row.registrado_em).toLocaleString("pt-BR"))}</td></tr>`).join("") ||
      '<tr><td colspan="6" class="empty">Nenhum lançamento.</td></tr>'}</tbody></table></div>`;
  }).join("") + `<h3>Histórico de pagamentos</h3><div class="table-wrap"><table><thead><tr><th>Data</th><th>Valor</th><th>Referente a</th><th>Unidade</th><th>Recibo</th><th>Situação</th><th>Recibo assinado</th></tr></thead><tbody>${
    (profile.pagamentos ?? []).map(row => `<tr><td>${esc(dayLabel(row.data_recibo))}</td><td><b>${esc(money(row.valor))}</b></td><td>${esc(row.referente)}</td><td>${esc(row.unidade)}</td><td>Nº ${esc(row.lote)}/${esc(row.seq)}</td><td>${row.situacao === "pago" ? '<span class="tag tag-concluida">Pago</span>' : '<span class="tag tag-pendente">Rascunho</span>'}</td>
      <td>${row.assinado ? `<a class="small-btn" href="./api/pagamentos/assinados/${Number(row.assinado)}" target="_blank" rel="noopener">Ver</a>` : row.situacao === "pago" ? '<span class="payment-warn">Pendente</span>' : "–"}</td></tr>`).join("") ||
    '<tr><td colspan="7" class="empty">Nenhum pagamento.</td></tr>'}</tbody></table></div>`;
}

function updateHrKind() {
  const kind = $("hrKind").value;
  $("hrUnitLabel").hidden = kind !== "unidade";
  $("hrValueLabel").hidden = kind === "unidade";
  $("hrValueCaption").textContent = kind === "salario" ? "Salário (R$)" : "Cargo";
  $("hrValue").placeholder = kind === "salario" ? "Ex.: 1.950,00" : "Ex.: Farmacêutico";
  $("hrValue").inputMode = kind === "salario" ? "decimal" : "text";
}

async function openHr(id) {
  if (!isAdmin()) return;
  try {
    const profile = await api("rh/pessoas/" + id);
    $("hrForm").reset();
    $("hrHistoryForm").reset();
    $("hrUnit").innerHTML = data.units.map(unit => `<option value="${esc(unit.id)}">${esc(unit.name)}</option>`).join("");
    $("hrStart").value = localDay();
    updateHrKind();
    showMessage("hrError", "");
    showMessage("hrHistoryError", "");
    renderHr(profile);
    $("hrDialog").showModal();
  } catch (error) {
    notify(error.message);
  }
}

$("hrKind").onchange = updateHrKind;
// Unidade e cargo podem ter mudado: atualiza o painel ao fechar.
$("hrDialog").addEventListener("close", () => { hrPersonId = null; sync(); });

$("hrForm").addEventListener("submit", async event => {
  event.preventDefault();
  const cpfInput = $("hrCpf").value.trim();
  const cpf = cpfInput ? cleanCpf(cpfInput) : null;
  if (cpfInput && !cpf) return showMessage("hrError", "CPF inválido. Confira os dígitos.");
  const submit = event.submitter;
  submit.disabled = true;
  try {
    renderHr(await api("rh/pessoas/" + hrPersonId, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cpf, admissao: $("hrAdmission").value || null })
    }));
    showMessage("hrError", "");
    notify("Dados de RH salvos.");
  } catch (error) {
    showMessage("hrError", error.message);
  } finally {
    submit.disabled = false;
  }
});

$("hrHistoryForm").addEventListener("submit", async event => {
  event.preventDefault();
  const kind = $("hrKind").value;
  let valor = kind === "unidade" ? $("hrUnit").value : $("hrValue").value.trim();
  if (kind === "salario") {
    valor = parseMoney(valor);
    if (valor === null) return showMessage("hrHistoryError", "Informe o salário, por exemplo 1.950,00.");
  }
  const submit = event.submitter;
  submit.disabled = true;
  try {
    renderHr(await api("rh/pessoas/" + hrPersonId + "/historico", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tipo: kind, valor, inicio: $("hrStart").value, motivo: $("hrReason").value, correcao: $("hrCorrection").checked })
    }));
    $("hrValue").value = "";
    $("hrReason").value = "";
    $("hrCorrection").checked = false;
    showMessage("hrHistoryError", "");
    notify("Lançamento registrado no histórico.");
  } catch (error) {
    showMessage("hrHistoryError", error.message);
  } finally {
    submit.disabled = false;
  }
});

function renderCashRoutine() {
  const unitId = $("filterUnit").value;
  const visible = data.units.some(unit => unit.id === unitId && unit.store);
  const active = data.cashRoutines.some(r => r.unitId === unitId && r.active);
  $("cashRoutine").hidden = !isAdmin() || !visible;
  $("cashRoutine").textContent = active ? "Pausar fechamento diário" : "Ativar fechamento diário";
  $("cashRoutineHint").hidden = !isAdmin() || !visible || !active;
}

$("cashRoutine").onclick = () => {
  const unitId = $("filterUnit").value;
  if (!isAdmin() || !data.units.some(unit => unit.id === unitId && unit.store)) return;
  const active = data.cashRoutines.some(r => r.unitId === unitId && r.active);
  const day = localDay();
  commit(next => {
    let routine = next.cashRoutines.find(r => r.unitId === unitId);
    if (!routine) {
      routine = { unitId, active: false, nextDay: day };
      next.cashRoutines.push(routine);
    }
    routine.active = !active;
    if (routine.active) routine.nextDay = day;
  }, active ? "Fechamento diário pausado." : "Fechamento diário ativado.");
};

$("exportBackup").onclick = () => {
  const blob = new Blob([JSON.stringify({ app: "drogalink-painel", version: 2, data }, null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `drogalink-backup-${localDay()}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};

$("importBackup").onclick = () => $("backupFile").click();
$("backupFile").addEventListener("change", async () => {
  const file = $("backupFile").files[0];
  $("backupFile").value = "";
  if (!file) return;
  let next;
  try {
    const raw = JSON.parse(await file.text());
    if (raw?.app !== "drogalink-painel" || raw.version !== 2) throw new Error("Versão incompatível");
    next = normalize(raw.data);
  } catch {
    notify("Arquivo inválido. Escolha um backup JSON exportado pelo Drogalink.");
    return;
  }
  if (!confirm("Importar este backup para o painel da rede? A importação exige que o painel esteja vazio.")) return;
  if (await saveData(next, "storageWarning", null, true)) {
    notify("Backup restaurado.");
  }
});

document.querySelectorAll("[data-close]").forEach(b => b.onclick = () => $(b.dataset.close).close());
$("searchTasks").addEventListener("input", renderTasks);
["filterTaskPerson", "filterStatus", "filterDepartment", "filterDue"].forEach(id => $(id).addEventListener("change", renderTasks));
$("filterUnit").addEventListener("change", render);
$("syncNow").onclick = sync;
document.addEventListener("visibilitychange", () => { if (!document.hidden) sync(); });
setInterval(() => { if (!document.hidden) sync(); }, 15000);
$("passwordLinkDialog").addEventListener("close", () => { $("passwordLink").value = ""; });
$("copyPasswordLink").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("passwordLink").value);
    notify("Link copiado.");
  } catch {
    $("passwordLink").select();
  }
};

for (const form of [$("loginForm"), $("passwordForm")]) {
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector("button[type=submit]");
    if (button.disabled) return;
    const fields = new FormData(form);
    const password = fields.get("password");
    const setting = form.id === "passwordForm";
    if (setting && password !== fields.get("confirmation")) {
      showMessage("initialError", "As senhas precisam ser iguais.");
      return;
    }
    button.disabled = true;
    try {
      if (setting) {
        await postAuth("password", { password, token: passwordToken });
        passwordToken = null;
        form.hidden = true;
        $("loginForm").hidden = false;
        showMessage("initialError", "Senha definida. Entre com seu e-mail e senha.");
      } else {
        await postAuth("login", { email: fields.get("email"), password });
        awaitingLogin = false;
        await sync();
      }
      form.reset();
    } catch (error) {
      showMessage("initialError", error.message);
    } finally {
      button.disabled = false;
    }
  });
}

document.querySelectorAll("[data-logout]").forEach(button => {
  button.onclick = async () => {
    button.disabled = true;
    try {
      if (internalLogin || viewer?.auth === "internal") await postAuth("logout", {});
      location.assign(internalLogin ? "/" : "/cdn-cgi/access/logout");
    } catch (error) {
      showMessage(viewer ? "storageWarning" : "initialError", error.message);
      button.disabled = false;
    }
  };
});

async function start() {
  try {
    internalLogin = (await api("auth/mode")).internal;
    if (passwordToken) {
      $("passwordForm").hidden = false;
      $("retrySync").hidden = true;
      showMessage("initialError", "Defina sua senha para o Drogalink Tarefas.");
    } else if (!awaitingLogin) {
      await sync();
    }
  } catch (error) {
    showMessage("initialError", error.message);
  }
}
$("retrySync").onclick = start;
start();

// Pagamentos com recibo: somente o escritório. Os recibos guardam uma cópia dos dados do cadastro.
const MONTHS = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
const centsText = cents => (cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const monthLabel = month => { const [year, number] = month.split("-").map(Number); return `${MONTHS[number - 1]} de ${year}`; };
const paymentTag = status => status === "pago" ? '<span class="tag tag-concluida">Pago</span>' : '<span class="tag tag-pendente">Rascunho</span>';
let paymentBatch = null;
let lastReference = "";
const paymentValues = new Map();
const paymentLocked = () => paymentBatch?.situacao === "pago";
const jsonRequest = (method, payload) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });

async function loadPayments() {
  if (!isAdmin()) return;
  try {
    const { lotes, resumo } = await api("pagamentos");
    lastReference = lotes[0]?.referente ?? "";
    $("paymentList").innerHTML = lotes.map(batch => `<tr><td>${esc(dayLabel(batch.dataRecibo))}</td><td>${esc(batch.referente)}</td>
      <td>${batch.quantidade}${batch.situacao === "pago" ? ` <small class="${batch.assinados === batch.quantidade ? "payment-ok" : "payment-warn"}">(${batch.assinados} assinado${batch.assinados === 1 ? "" : "s"})</small>` : ""}</td>
      <td><b>${esc(money(batch.total))}</b></td><td>${paymentTag(batch.situacao)}</td>
      <td><button class="small-btn" data-open-payment="${batch.id}">${batch.situacao === "pago" ? "Ver e reimprimir" : "Abrir"}</button></td></tr>`).join("") ||
      '<tr><td colspan="6" class="empty">Nenhum lote de recibos.</td></tr>';
    $("paymentSummary").innerHTML = resumo.map(row => `<tr><td>${esc(monthLabel(row.mes))}</td><td>${esc(row.unidade)}</td>
      <td>${row.quantidade}</td><td><b>${esc(money(row.total))}</b></td></tr>`).join("") ||
      '<tr><td colspan="4" class="empty">Nenhum pagamento marcado como pago.</td></tr>';
  } catch (error) {
    $("paymentList").innerHTML = `<tr><td colspan="6" class="empty">${esc(error.message)}</td></tr>`;
    $("paymentSummary").replaceChildren();
  }
}

$("newPayment").onclick = () => openPayment(null);
$("paymentList").onclick = event => {
  const id = event.target.closest("[data-open-payment]")?.dataset.openPayment;
  if (id) openPayment(Number(id));
};

async function openPayment(id) {
  try {
    paymentBatch = id === null ? null : await api("pagamentos/" + id);
  } catch (error) {
    return notify(error.message);
  }
  paymentValues.clear();
  for (const item of paymentBatch?.itens ?? []) {
    paymentValues.set(item.pessoaId, { valor: centsText(item.valor), referente: item.referente === paymentBatch.referente ? "" : item.referente });
  }
  $("paymentDate").value = paymentBatch?.dataRecibo ?? localDay();
  $("paymentReference").value = paymentBatch?.referente ?? lastReference;
  $("paymentUnit").innerHTML = '<option value="">Todas as unidades</option>' +
    data.units.map(unit => `<option value="${esc(unit.id)}">${esc(unit.name)}</option>`).join("");
  $("paymentInactive").checked = false;
  showMessage("paymentError", "");
  renderPaymentDialog();
  $("paymentDialog").showModal();
}

function paymentState(personId) {
  const person = data.people.find(row => row.id === personId);
  if (!data.units.some(unit => unit.id === person?.unitId)) return ["Sem unidade", "bad"];
  const value = paymentValues.get(personId)?.valor.trim() ?? "";
  if (!value) return ["–", ""];
  if (parseMoney(value) === null) return ["Valor inválido", "bad"];
  const saved = paymentBatch?.itens.find(item => item.pessoaId === personId);
  if (saved && !saved.cpf) return ["Sem CPF no RH", "warn"];
  return ["Pronto", "ok"];
}

function renderPaymentDialog() {
  const locked = paymentLocked();
  const batch = paymentBatch;
  $("paymentDialogTitle").textContent = batch ? `Lote de recibos nº ${batch.id}` : "Novo lote de recibos";
  $("paymentStatus").textContent = !batch ? "Digite o valor de cada funcionário que vai receber. Quem ficar sem valor não gera recibo." :
    locked ? `Pago em ${new Date(batch.pagoEm).toLocaleString("pt-BR")} por ${batch.pagoPor}. ${signedCount(batch)} de ${batch.itens.length} recibos assinados anexados. O lote não pode mais ser alterado, só reimpresso.` :
    `Rascunho salvo por ${batch.atualizadoPor} em ${new Date(batch.atualizadoEm).toLocaleString("pt-BR")}. Depois de marcar como pago, o lote fica fechado.`;
  for (const id of ["paymentDate", "paymentReference", "paymentInactive"]) $(id).disabled = locked;
  $("savePayment").hidden = locked;
  $("markPaymentPaid").hidden = locked || !batch;
  $("deletePayment").hidden = locked || !batch;
  const unitFilter = $("paymentUnit").value;
  let rows;
  if (locked) {
    rows = batch.itens.filter(item => !unitFilter || item.unitId === unitFilter).map(item => `<tr><td>${esc(item.nome)}</td><td>${esc(item.unidade)}</td>
      <td><b>${esc(centsText(item.valor))}</b></td><td>${item.referente === batch.referente ? "" : esc(item.referente)}</td>
      <td>${signedCell(batch, item)}</td></tr>`);
  } else {
    const showAll = $("paymentInactive").checked;
    rows = data.people.filter(person => (!unitFilter || person.unitId === unitFilter) &&
        (showAll || person.employmentStatus === "Ativo" || paymentValues.get(person.id)?.valor.trim()))
      .sort((a, b) => unitName(a.unitId).localeCompare(unitName(b.unitId), "pt-BR") || a.name.localeCompare(b.name, "pt-BR"))
      .map(person => {
        const value = paymentValues.get(person.id) ?? { valor: "", referente: "" };
        const [label, kind] = paymentState(person.id);
        return `<tr data-payment-person="${person.id}"><td>${esc(person.name)}${person.employmentStatus === "Ativo" ? "" : ` <small>(${esc(person.employmentStatus)})</small>`}</td>
          <td>${esc(unitName(person.unitId))}</td>
          <td><input data-payment-value inputmode="decimal" maxlength="15" placeholder="0,00" value="${esc(value.valor)}" aria-label="Valor de ${esc(person.name)}"></td>
          <td><input data-payment-reference maxlength="200" value="${esc(value.referente)}" aria-label="Referente a, para ${esc(person.name)}"></td>
          <td data-payment-state class="payment-${kind}">${esc(label)}</td></tr>`;
      });
  }
  $("paymentRows").innerHTML = rows.join("") || '<tr><td colspan="5" class="empty">Nenhum funcionário nesta unidade.</td></tr>';
  updatePaymentTotals();
}

function updatePaymentTotals() {
  let count = 0;
  let total = 0;
  const units = new Set();
  if (paymentLocked()) {
    for (const item of paymentBatch.itens) { count++; total += item.valor; }
  } else {
    for (const [personId, value] of paymentValues) {
      const cents = parseMoney(value.valor.trim());
      if (cents === null) continue;
      count++;
      total += cents;
      units.add(data.people.find(person => person.id === personId)?.unitId);
    }
  }
  $("paymentTotal").textContent = `${count} ${count === 1 ? "recibo" : "recibos"} · Total ${money(total)}` +
    ($("paymentUnit").value ? " (todas as unidades do lote)" : "");
  const missing = data.units.filter(unit => units.has(unit.id)).map(unit => {
    const fields = [!unit.legalName && "razão social", !unit.cnpj && "CNPJ", !unit.city && "cidade do recibo"].filter(Boolean);
    return fields.length ? `${unit.name} (${fields.join(", ")})` : "";
  }).filter(Boolean);
  $("paymentWarnings").textContent = missing.length ? "Complete em Unidades antes de imprimir: " + missing.join("; ") + "." : "";
  $("paymentWarnings").hidden = !missing.length;
}

$("paymentUnit").onchange = renderPaymentDialog;
$("paymentInactive").onchange = renderPaymentDialog;
$("paymentRows").addEventListener("input", event => {
  const row = event.target.closest("[data-payment-person]");
  if (!row) return;
  const personId = Number(row.dataset.paymentPerson);
  paymentValues.set(personId, {
    valor: row.querySelector("[data-payment-value]").value,
    referente: row.querySelector("[data-payment-reference]").value
  });
  const [label, kind] = paymentState(personId);
  const cell = row.querySelector("[data-payment-state]");
  cell.textContent = label;
  cell.className = "payment-" + kind;
  updatePaymentTotals();
});
$("paymentDialog").addEventListener("close", () => { paymentBatch = null; loadPayments(); });

function paymentPayload() {
  const itens = [];
  for (const [pessoaId, value] of paymentValues) {
    if (!value.valor.trim()) continue;
    const valor = parseMoney(value.valor.trim());
    if (valor === null) throw new Error(`Confira o valor de ${personName(pessoaId)}. Exemplo: 1.250,50.`);
    itens.push({ pessoaId, valor, ...(value.referente.trim() ? { referente: value.referente.trim() } : {}) });
  }
  if (!itens.length) throw new Error("Digite o valor de pelo menos um funcionário.");
  return { dataRecibo: $("paymentDate").value, referente: $("paymentReference").value.trim(), itens };
}

async function savePaymentBatch() {
  const payload = paymentPayload();
  paymentBatch = paymentBatch
    ? await api("pagamentos/" + paymentBatch.id, jsonRequest("PUT", { ...payload, versao: paymentBatch.versao }))
    : await api("pagamentos", jsonRequest("POST", payload));
  return paymentBatch;
}

async function paymentAction(button, action) {
  button.disabled = true;
  showMessage("paymentError", "");
  try {
    await action();
  } catch (error) {
    showMessage("paymentError", error.message);
  } finally {
    button.disabled = false;
  }
}

$("paymentForm").addEventListener("submit", event => {
  event.preventDefault();
  paymentAction($("savePayment"), async () => {
    await savePaymentBatch();
    renderPaymentDialog();
    notify("Rascunho salvo.");
  });
});

$("printPayment").onclick = () => paymentAction($("printPayment"), async () => {
  if (!paymentLocked()) {
    await savePaymentBatch();
    renderPaymentDialog();
  }
  printReceipts(paymentBatch, $("paymentUnit").value);
});

$("markPaymentPaid").onclick = () => paymentAction($("markPaymentPaid"), async () => {
  if (!confirm("Marcar o lote como pago? Depois disso ele não poderá mais ser alterado nem excluído, só reimpresso.")) return;
  await savePaymentBatch();
  paymentBatch = await api(`pagamentos/${paymentBatch.id}/pagar`, jsonRequest("POST", { versao: paymentBatch.versao }));
  renderPaymentDialog();
  notify("Lote marcado como pago.");
});

$("deletePayment").onclick = () => paymentAction($("deletePayment"), async () => {
  if (!confirm("Excluir este rascunho de recibos?")) return;
  await api("pagamentos/" + paymentBatch.id, jsonRequest("DELETE", { versao: paymentBatch.versao }));
  $("paymentDialog").close();
  notify("Rascunho excluído.");
});

function receiptMarkup(batch, item) {
  const [year, month, day] = batch.dataRecibo.split("-").map(Number);
  const payer = [`<b>${esc(item.razaoSocial)}</b>`, item.cnpj && `CNPJ ${esc(formatCnpj(item.cnpj))}`, item.endereco && esc(item.endereco)].filter(Boolean).join(", ");
  return `<section class="receipt">
    <header><span>Nº ${batch.id}/${item.seq}</span><strong>RECIBO</strong><span class="receipt-value">${esc(money(item.valor))}</span></header>
    <p>Recebi de ${payer}, a importância de <b>${esc(amountInWords(item.valor))}</b>, referente a <b>${esc(item.referente)}</b></p>
    <p>Para maior clareza, firmo o presente.</p>
    <p class="receipt-date">${item.cidade ? esc(item.cidade) + ", " : ""}${day} de ${MONTHS[month - 1]} de ${year}.</p>
    <footer><div class="receipt-line"></div><b>${esc(item.nome)}</b>${item.cpf ? `<span>CPF ${esc(formatCpf(item.cpf))}</span>` : ""}</footer>
  </section>`;
}

// Três recibos por folha A4, como na planilha de mala direta. "Salvar como PDF" no diálogo de impressão gera o arquivo.
function printReceipts(batch, unitId) {
  const items = batch.itens.filter(item => !unitId || item.unitId === unitId);
  if (!items.length) throw new Error("Nenhum recibo desta unidade no lote.");
  $("receiptPrint").innerHTML = items.map(item => receiptMarkup(batch, item)).join("");
  document.body.classList.add("printing-receipts");
  window.addEventListener("afterprint", () => {
    document.body.classList.remove("printing-receipts");
    $("receiptPrint").replaceChildren();
  }, { once: true });
  window.print();
}

// Recibos assinados devolvidos: foto ou PDF anexado a cada recibo de um lote pago.
const SIGNED_LIMIT = 1024 * 1024;
let signedSeq = null;
const latestSigned = (batch, seq) => (batch.assinados ?? []).filter(row => row.seq === seq && !row.substituido).at(-1);
const signedCount = batch => new Set((batch.assinados ?? []).map(row => row.seq)).size;

function signedCell(batch, item) {
  const signed = latestSigned(batch, item.seq);
  const previous = (batch.assinados ?? []).filter(row => row.seq === item.seq && row.substituido).length;
  const cpf = item.cpf ? "" : ' <small class="payment-warn">sem CPF</small>';
  if (!signed) return `<span class="payment-warn">Assinado pendente</span>${cpf} <button type="button" class="small-btn" data-attach-signed="${item.seq}">Anexar assinado</button>`;
  return `<span class="payment-ok">Assinado</span>${cpf} <a class="small-btn" href="./api/pagamentos/assinados/${signed.id}" target="_blank" rel="noopener">Ver</a>
    <button type="button" class="small-btn" data-attach-signed="${item.seq}">Trocar</button>` +
    `<small class="signed-meta">${esc(new Date(signed.enviadoEm).toLocaleDateString("pt-BR"))} · ${esc(signed.enviadoPor)}${previous ? ` · ${previous} substituído${previous === 1 ? "" : "s"}` : ""}</small>`;
}

async function toBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// Fotos são reduzidas e convertidas para JPEG antes do envio, para ocupar pouco espaço no banco.
async function signedPayload(file) {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) {
    if (file.size > SIGNED_LIMIT) throw new Error("O PDF tem mais de 1 MB. Escaneie em resolução menor ou envie uma foto.");
    return toBase64(file);
  }
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error("Não foi possível abrir a imagem. Envie uma foto em JPG ou PNG, ou um PDF.");
  }
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  for (const quality of [0.75, 0.6, 0.45]) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
    if (blob && blob.size <= SIGNED_LIMIT) return toBase64(blob);
  }
  throw new Error("A foto ficou maior que 1 MB mesmo depois de reduzida. Tire a foto mais de perto, só do recibo.");
}

$("paymentRows").addEventListener("click", event => {
  const seq = event.target.closest("[data-attach-signed]")?.dataset.attachSigned;
  if (!seq || !paymentLocked()) return;
  signedSeq = Number(seq);
  $("signedFile").value = "";
  $("signedFile").click();
});

$("signedFile").addEventListener("change", async () => {
  const file = $("signedFile").files[0];
  const seq = signedSeq;
  if (!file || !seq || !paymentBatch) return;
  const item = paymentBatch.itens.find(row => row.seq === seq);
  showMessage("paymentError", "");
  notify(`Enviando o recibo assinado de ${item?.nome ?? "funcionário"}...`);
  try {
    const arquivo = await signedPayload(file);
    paymentBatch = await api(`pagamentos/${paymentBatch.id}/recibos/${seq}/assinado`, jsonRequest("POST", { arquivo }));
    renderPaymentDialog();
    notify("Recibo assinado anexado.");
  } catch (error) {
    showMessage("paymentError", error.message);
  } finally {
    signedSeq = null;
  }
});

// Documentos das lojas: todos os perfis consultam as unidades do seu acesso; escritório e gestor da loja enviam.
const DOCUMENT_LIMIT = 4 * 1024 * 1024;
let documents = [];
let editingDocument = null;
let replacingDocument = null;
const canSendDocuments = () => viewer?.role === "office" || viewer?.role === "manager";
const canEditDocument = doc => viewer?.role === "office" || (viewer?.role === "manager" && doc.unitId === viewer.unitId);
const daysUntil = day => Math.round((Date.parse(day + "T00:00:00") - Date.parse(localDay() + "T00:00:00")) / 86400000);

const fileSize = bytes => bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + " KB" :
  (bytes / 1024 / 1024).toFixed(1).replace(".", ",") + " MB";

function validityTag(doc) {
  if (!doc.validade) return '<span class="tag tag-priority">Sem validade</span>';
  const days = daysUntil(doc.validade);
  const label = esc(dayLabel(doc.validade));
  if (days < 0) return `<span class="tag doc-expired">Vencido em ${label}</span>`;
  if (days <= 30) return `<span class="tag tag-pendente">Vence em ${days} dia${days === 1 ? "" : "s"} (${label})</span>`;
  return `<span class="tag tag-concluida">Até ${label}</span>`;
}

function fillDocumentFilters() {
  const unit = $("filterDocumentUnit").value;
  const category = $("filterDocumentCategory").value;
  $("filterDocumentUnit").innerHTML = '<option value="">Todas as unidades</option>' +
    data.units.map(row => `<option value="${esc(row.id)}">${esc(row.name)}</option>`).join("");
  $("filterDocumentCategory").innerHTML = '<option value="">Todos os tipos</option>' +
    DOCUMENT_CATEGORIES.map(name => `<option>${esc(name)}</option>`).join("");
  $("filterDocumentUnit").value = data.units.some(row => row.id === unit) ? unit : "";
  $("filterDocumentCategory").value = category;
}

async function loadDocuments() {
  fillDocumentFilters();
  $("addDocument").hidden = !canSendDocuments();
  $("documentArchivedLabel").hidden = !isAdmin();
  try {
    const archived = isAdmin() && $("documentArchived").checked;
    documents = (await api("documentos" + (archived ? "?arquivados=1" : ""))).documentos;
    renderDocuments();
  } catch (error) {
    documents = [];
    $("documentTable").innerHTML = `<tr><td colspan="6" class="empty">${esc(error.message)}</td></tr>`;
    $("documentAlerts").hidden = true;
  }
}

function renderDocuments() {
  const unit = $("filterDocumentUnit").value;
  const category = $("filterDocumentCategory").value;
  const search = looseKey($("searchDocuments").value);
  const archived = isAdmin() && $("documentArchived").checked;
  const rows = documents.filter(doc => (!unit || doc.unitId === unit) && (!category || doc.categoria === category) &&
      (!search || looseKey(doc.titulo + " " + doc.nomeArquivo).includes(search)))
    .sort((a, b) => unitName(a.unitId).localeCompare(unitName(b.unitId), "pt-BR") || a.categoria.localeCompare(b.categoria, "pt-BR") || a.titulo.localeCompare(b.titulo, "pt-BR"));
  $("documentTable").innerHTML = rows.map(doc => {
    const actions = [
      `<a class="small-btn" href="./api/documentos/${doc.id}/arquivo" target="_blank" rel="noopener">Abrir</a>`,
      `<a class="small-btn" href="./api/documentos/${doc.id}/arquivo?baixar=1">Baixar</a>`,
      ...(!archived && canEditDocument(doc) ? [
        `<button class="small-btn" data-document-version="${doc.id}">Nova versão</button>`,
        `<button class="small-btn" data-document-edit="${doc.id}">Editar</button>`] : []),
      ...(!archived && isAdmin() ? [`<button class="small-btn" data-document-archive="${doc.id}">Arquivar</button>`] : [])
    ].join(" ");
    return `<tr><td>${esc(unitName(doc.unitId))}</td>
      <td><b>${esc(doc.titulo)}</b>${doc.restrito ? ' <span class="tag tag-priority">Restrito à gestão</span>' : ""}<small class="signed-meta">${esc(doc.nomeArquivo)} · ${esc(fileSize(doc.tamanho))}</small></td>
      <td>${esc(doc.categoria)}</td>
      <td>${archived ? `<small>Arquivado em ${esc(new Date(doc.arquivadoEm).toLocaleDateString("pt-BR"))} por ${esc(doc.arquivadoPor)}</small>` : validityTag(doc)}</td>
      <td>${esc(doc.enviadoPor)}<small class="signed-meta">${esc(new Date(doc.enviadoEm).toLocaleDateString("pt-BR"))}</small></td>
      <td class="document-actions">${actions}</td></tr>`;
  }).join("") || `<tr><td colspan="6" class="empty">${archived ? "Nenhum documento arquivado." : "Nenhum documento enviado."}</td></tr>`;
  const current = archived ? [] : documents.filter(doc => doc.validade);
  const expired = current.filter(doc => daysUntil(doc.validade) < 0).length;
  const soon = current.filter(doc => daysUntil(doc.validade) >= 0 && daysUntil(doc.validade) <= 30).length;
  $("documentAlerts").textContent = [expired && `${expired} documento${expired === 1 ? " vencido" : "s vencidos"}`,
    soon && `${soon} vence${soon === 1 ? "" : "m"} nos próximos 30 dias`].filter(Boolean).join(" · ");
  $("documentAlerts").hidden = !expired && !soon;
}

for (const id of ["filterDocumentUnit", "filterDocumentCategory"]) $(id).onchange = renderDocuments;
$("searchDocuments").oninput = renderDocuments;
$("documentArchived").onchange = loadDocuments;

function openUnitDocuments(unitId) {
  showPage("documents");
  $("filterDocumentUnit").value = unitId;
  renderDocuments();
}

function openDocument(doc, mode) {
  editingDocument = mode === "edit" ? doc : null;
  replacingDocument = mode === "version" ? doc : null;
  const units = viewer.role === "office" ? data.units : data.units.filter(unit => unit.id === viewer.unitId);
  $("documentUnit").innerHTML = units.map(unit => `<option value="${esc(unit.id)}">${esc(unit.name)}</option>`).join("");
  $("documentUnit").value = doc?.unitId ?? ($("filterDocumentUnit").value || units[0]?.id || "");
  $("documentUnit").disabled = Boolean(doc) || units.length < 2;
  $("documentCategory").innerHTML = DOCUMENT_CATEGORIES.map(name => `<option>${esc(name)}</option>`).join("");
  $("documentTitle").value = doc?.titulo ?? "";
  $("documentCategory").value = doc?.categoria ?? DOCUMENT_CATEGORIES[0];
  $("documentValidity").value = mode === "version" ? "" : doc?.validade ?? "";
  $("documentRestricted").checked = doc?.restrito ?? false;
  $("documentFile").value = "";
  $("documentFileLabel").hidden = mode === "edit";
  $("documentDialogTitle").textContent = mode === "edit" ? "Editar documento" : mode === "version" ? "Enviar nova versão" : "Enviar documento";
  $("documentNote").textContent = mode === "version" ? "A versão atual será arquivada e continuará disponível para o Escritório. Atualize a validade." :
    mode === "edit" ? "Para trocar o arquivo, use Nova versão." : "";
  $("documentNote").hidden = !$("documentNote").textContent;
  $("saveDocument").textContent = mode === "edit" ? "Salvar" : "Enviar";
  showMessage("documentError", "");
  $("documentDialog").showModal();
}

$("addDocument").onclick = () => openDocument(null, "new");
$("documentTable").onclick = async event => {
  const button = event.target.closest("[data-document-edit],[data-document-version],[data-document-archive]");
  if (!button) return;
  const id = Number(button.dataset.documentEdit ?? button.dataset.documentVersion ?? button.dataset.documentArchive);
  const doc = documents.find(row => row.id === id);
  if (!doc) return;
  if (button.dataset.documentEdit) return openDocument(doc, "edit");
  if (button.dataset.documentVersion) return openDocument(doc, "version");
  if (!confirm(`Arquivar "${doc.titulo}"? Ele sai da lista, mas continua guardado e pode ser consultado em "Mostrar arquivados".`)) return;
  try {
    await api(`documentos/${id}/arquivar`, jsonRequest("POST", {}));
    notify("Documento arquivado.");
    loadDocuments();
  } catch (error) {
    notify(error.message);
  }
};

// Imagens maiores que 4 MB são reduzidas antes do envio; PDF vai como está.
async function documentPayload(file) {
  const pdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  if (pdf || file.size <= DOCUMENT_LIMIT) {
    if (file.size > DOCUMENT_LIMIT) throw new Error("O PDF tem mais de 4 MB. Escaneie em resolução menor ou divida o arquivo.");
    if (!pdf && !/^image\/(jpeg|png)$/.test(file.type)) return documentImage(file, 3000);
    const ext = pdf ? ".pdf" : file.type === "image/png" ? ".png" : ".jpg";
    return { arquivo: await toBase64(file), nomeArquivo: documentName(file.name, ext) };
  }
  return documentImage(file, 2400);
}

// Nome do arquivo sem barras nem caracteres de controle, sempre com a extensão do tipo enviado.
function documentName(name, ext) {
  const base = name.replace(/\.[^.]*$/, "").replace(/[/\\\p{C}]/gu, "").trim().slice(0, 140) || "documento";
  return base + ext;
}

async function documentImage(file, size) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    throw new Error("Não foi possível abrir a imagem. Envie um PDF ou uma foto em JPG ou PNG.");
  }
  const scale = Math.min(1, size / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  for (const quality of [0.85, 0.7, 0.55]) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
    if (blob && blob.size <= DOCUMENT_LIMIT) {
      return { arquivo: await toBase64(blob), nomeArquivo: documentName(file.name, ".jpg") };
    }
  }
  throw new Error("A imagem ficou maior que 4 MB mesmo depois de reduzida.");
}

$("documentForm").addEventListener("submit", async event => {
  event.preventDefault();
  const meta = {
    titulo: $("documentTitle").value.trim(), categoria: $("documentCategory").value,
    validade: $("documentValidity").value || null, restrito: $("documentRestricted").checked
  };
  const button = $("saveDocument");
  button.disabled = true;
  showMessage("documentError", "");
  try {
    if (editingDocument) {
      await api("documentos/" + editingDocument.id, jsonRequest("PATCH", meta));
    } else {
      const file = $("documentFile").files[0];
      if (!file) throw new Error("Escolha o arquivo do documento.");
      button.textContent = "Enviando...";
      const payload = await documentPayload(file);
      await api("documentos", jsonRequest("POST", { ...meta, ...payload, unitId: $("documentUnit").value,
        ...(replacingDocument ? { substitui: replacingDocument.id } : {}) }));
    }
    $("documentDialog").close();
    notify(editingDocument ? "Documento atualizado." : "Documento enviado.");
    loadDocuments();
  } catch (error) {
    showMessage("documentError", error.message);
  } finally {
    button.disabled = false;
    button.textContent = editingDocument ? "Salvar" : "Enviar";
  }
});

// Notificações push do Chat geral, ativadas por aparelho.
const appleDevice = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const installedApp = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window && window.isSecureContext;
const keyBytes = text => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=")), c => c.charCodeAt(0));

function pushInfo(text) {
  $("chatPushMessage").textContent = text;
  $("chatPushMessage").hidden = !text;
}

async function currentSubscription() {
  if (!pushSupported()) return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  return registration ? registration.pushManager.getSubscription() : null;
}

// Mostra o botão certo e, ao entrar, garante que a assinatura deste aparelho está no nome de quem está logado.
async function pushStatus(register = false) {
  const button = $("chatPush");
  button.hidden = false;
  button.disabled = false;
  if (!pushSupported()) {
    if (appleDevice && !installedApp) {
      button.textContent = "🔔 Ativar notificações";
      button.dataset.mode = "ios";
    } else {
      button.hidden = true;
    }
    return;
  }
  try {
    const subscription = Notification.permission === "granted" ? await currentSubscription() : null;
    button.dataset.mode = subscription ? "on" : "off";
    button.textContent = subscription ? "🔕 Desativar notificações neste aparelho" : "🔔 Ativar notificações";
    if (subscription && register) await api("push/assinar", jsonRequest("POST", { subscription: subscription.toJSON() }));
  } catch (error) {
    if (error.status === 503) button.hidden = true;
  }
}

$("chatPush").onclick = async () => {
  const button = $("chatPush");
  pushInfo("");
  if (button.dataset.mode === "ios") {
    return pushInfo("No iPhone, as notificações só funcionam com o Tarefas na Tela de Início: no Safari, toque em Compartilhar e em Adicionar à Tela de Início. Depois abra pelo ícone e ative aqui.");
  }
  button.disabled = true;
  try {
    if (button.dataset.mode === "on") {
      const subscription = await currentSubscription();
      if (subscription) {
        await api("push/remover", jsonRequest("POST", { endpoint: subscription.endpoint }));
        await subscription.unsubscribe();
      }
      notify("Notificações desativadas neste aparelho.");
    } else {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        throw new Error(permission === "denied"
          ? "As notificações estão bloqueadas neste navegador. Libere nas configurações do site (ícone ao lado do endereço) e tente de novo."
          : "Permita as notificações quando o navegador perguntar.");
      }
      const { publicKey } = await api("push/chave");
      const registration = await navigator.serviceWorker.ready;
      let subscription = await registration.pushManager.getSubscription();
      if (subscription) await subscription.unsubscribe();
      subscription = await Promise.race([
        registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("O serviço de notificações do navegador não respondeu. Verifique a conexão e tente de novo.")), 20000))
      ]);
      await api("push/assinar", jsonRequest("POST", { subscription: subscription.toJSON() }));
      notify("Notificações ativadas neste aparelho.");
      if (!appleDevice && !installedApp) pushInfo("No computador, o aviso chega com o navegador aberto, mesmo minimizado.");
    }
  } catch (error) {
    pushInfo(error.message || "Não foi possível ativar as notificações.");
  } finally {
    await pushStatus();
  }
};

async function closeChatNotifications() {
  try {
    const registration = pushSupported() && await navigator.serviceWorker.getRegistration("/");
    if (registration) for (const notification of await registration.getNotifications({ tag: "chat-geral" })) notification.close();
  } catch {}
}

function openRequestedPage() {
  const params = new URLSearchParams(location.search);
  if (params.get("pagina") !== "chat") return;
  history.replaceState(null, "", location.pathname);
  showPage("chat");
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", event => {
    if (event.data?.type === "abrir-chat" && viewer) showPage("chat");
  });
}
