import { simulate, uncovered, times, stores, days } from "./pharmacy-sim.mjs";
import { monthDays, weekday, dailyMinutes, hoursLabel, shiftEnd, defaultShift, generatePlan, analyzePlan, validMonth, normalizeShiftTime, isPharmacist, reconcileRoster } from "./schedule.mjs";
import { localDay } from "./model.mjs";

const $ = id => document.getElementById(id);
const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const weekNames = ["Seg", "Ter", "Qua", "Qui", "Sex", "Sáb", "Dom"];
const stateNames = { T: "Trabalho", F: "Folga", V: "Férias", A: "Afastamento" };
const fixedHolidays = ["01-01", "04-21", "05-01", "09-07", "10-12", "11-02", "11-15", "11-20", "12-25"];
const option = (value, label, selected = false) => `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;

export function setupSchedules({ api, notify, getData, getViewer, getRevision, sync }) {
  const simCard = document.createElement("article");
  simCard.className = "card";
  simCard.hidden = true;
  simCard.innerHTML = '<div class="card-heading"><h2>Simulador farmacêutico — Rede</h2></div><p class="task-meta">Prudente, Menezes e Oliveira · Seg–Sáb 07h–22h · Dom 08h–20h · 40h semanais. Cenário fictício, não publica escalas.</p><div class="filters"><label>Fixos<select id="pharmFlex"><option value="yes">Flexíveis entre filiais</option><option value="no">Exclusivos da origem</option></select></label><label>Folguistas<select id="pharmCount"><option>1</option><option selected>2</option><option>3</option></select></label><label>Semana de referência<select id="pharmWeek"><option value="0">A</option><option value="1">B</option></select></label><button type="button" class="btn btn-primary" id="pharmGenerate">Simular rede</button></div><div id="pharmPermissions"></div><div id="pharmResult" class="schedule-table-wrap" role="status"></div>';
  $("scheduleError").before(simCard);
  const showSim = () => {
    const role = getViewer()?.role;
    simCard.hidden = !["office","network_manager"].includes(role);
    if(simCard.hidden) $("pharmResult").replaceChildren();
  };
  const renderPermissions = () => {
    const n=6+Number($("pharmCount").value);
    $("pharmPermissions").innerHTML='<details><summary>Filiais autorizadas por profissional (simulação)</summary>'+Array.from({length:n},(_,i)=>'<div><strong>'+ (i<6?stores[Math.floor(i/2)]+" "+(i%2?"Fechamento":"Abertura"):"Folguista "+(i-5))+'</strong> '+stores.map((s,j)=>'<label><input type="checkbox" data-pharm-person="'+i+'" value="'+j+'" checked> '+s+'</label>').join(" ")+'</div>').join("")+'</details>';
  };
  renderPermissions();
  $("pharmCount").onchange=renderPermissions;
  $("pharmGenerate").onclick = () => {
    if(!["office","network_manager"].includes(getViewer()?.role)) return;
    let result;
    try {
      const permissions=Array.from({length:6+Number($("pharmCount").value)},(_,i)=>Array.from(simCard.querySelectorAll('[data-pharm-person="'+i+'"]:checked'),el=>Number(el.value)));
      result=simulate(Number($("pharmCount").value),Number($("pharmWeek").value),$("pharmFlex").value==="yes",permissions);
    } catch(e) { $("pharmResult").textContent=e.message; return; }
    const gaps = uncovered(result);
    const fmt = m => String(Math.floor(m/60)).padStart(2,"0")+":"+String(m%60).padStart(2,"0");
    $("pharmResult").innerHTML = '<p><strong>'+result.people.length+' profissionais · '+result.people.length*40+'h contratadas · 306h necessárias</strong></p><p class="schedule-issue">'+(gaps.length ? 'Simulação incompleta: '+gaps.length+' períodos sem assistência, '+hoursLabel(gaps.reduce((a,g)=>a+g.end-g.start,0))+' no total.' : 'Sem lacunas no cenário de horários testado. Revisão obrigatória de descansos entre semanas e habilitação CRF.')+'</p><table class="schedule-grid"><thead><tr><th>Profissional</th>'+days.map(d=>'<th>'+d+'</th>').join("")+'<th>Horas</th></tr></thead><tbody>'+result.people.map((p,i)=>'<tr><th>'+esc(p.name)+'</th>'+result.grid[i].map((slot,d)=>{if(!slot)return '<td>Folga</td>';const t=times(d,slot.side);return '<td>'+stores[slot.store]+(p.store>=0&&p.store!==slot.store?' · Rodízio':'')+'<small>'+t[0]+'–'+t[1]+'</small><small>Pausa '+t[2]+'–'+t[3]+'</small></td>';}).join("")+'<td>'+result.grid[i].filter(Boolean).length*8+'h</td></tr>').join("")+'</tbody></table><h3>Períodos sem cobertura</h3><ul>'+gaps.map(g=>'<li>'+days[g.day]+' · '+stores[g.store]+' · '+fmt(g.start)+'–'+fmt(g.end)+'</li>').join("")+'</ul><p class="task-meta">Um turno por profissional por dia. Não realiza fracionamento ou deslocamentos intradiários. Sem integração com cadastro, férias ou publicação. Sem validação de continuidade entre semanas.</p>';
  };
  let plan;
  let context;
  let requestVersion = 0;
  let busy = false;
  let dirty = false;
  let account;
  let refreshing = false;
  let expandedCoverageShift = null;
  const error = message => { $("scheduleError").textContent = message; $("scheduleError").hidden = !message; };
  const status = () => { $("scheduleStatus").textContent = !plan ? "" : dirty ? "Alterações pendentes" : plan.status === "published" ? "Publicada" : "Rascunho"; };
  const markDirty = () => { dirty = true; plan.status = "draft"; status(); };
  const feedback = message => { $("scheduleFeedback").textContent = message; };
  const shiftOptions = selected => plan.shifts.map(s => option(s.id, `${s.name} · ${s.start}–${shiftEnd(s)}`, s.id === selected)).join("");
  const jobs = () => [...new Set([...context.people.map(p => p.jobTitle), ...plan.rows.map(p => p.jobTitle)].filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR"));
  const jobKey = value => value.trim().toLocaleLowerCase("pt-BR");
  const assignedCount = (shiftId, job) => plan.rows.filter(r => r.shiftId === shiftId && jobKey(r.jobTitle) === jobKey(job)).length;
  function renderRulePeople(shift, rule) {
    const matching = plan.rows.filter(r => jobKey(r.jobTitle) === jobKey(rule.jobTitle));
    const assigned = matching.filter(r => r.shiftId === shift.id);
    const available = matching.filter(r => r.shiftId !== shift.id);
    return `<div class="schedule-rule-people"><strong>Funcionários neste turno (${assigned.length})</strong><div class="schedule-assigned-list">${assigned.map(r => `<span class="schedule-person-chip">${esc(r.name)}</span>`).join("") || '<small>Nenhum funcionário atribuído.</small>'}</div>${available.length ? `<label>Mover funcionário para ${esc(shift.name)}<select data-assign-person="${shift.id}" data-assignment-rule="${rule.index}">${option("", "Selecionar funcionário")}${available.map(r => option(r.personId, `${r.name} · ${plan.shifts.find(s => s.id === r.shiftId)?.name ?? "Sem turno"}`)).join("")}</select></label>` : '<small>Todos os funcionários disponíveis deste cargo já estão no turno.</small>'}</div>`;
  }
  function availableJobs(shiftId, currentIndex = -1) {
    const current = plan.coverage[currentIndex]?.jobTitle;
    const used = new Set(plan.coverage.filter((r, i) => r.shiftId === shiftId && i !== currentIndex).map(r => jobKey(r.jobTitle)));
    const unique = new Map(jobs().map(j => [jobKey(j), j]));
    if (current) unique.set(jobKey(current), current);
    return [...unique.values()].filter(j => j === current || !used.has(jobKey(j)))
      .sort((a, b) => assignedCount(shiftId, b) - assignedCount(shiftId, a) || a.localeCompare(b, "pt-BR"));
  }
  const endpoint = () => `schedules?unit=${encodeURIComponent($("scheduleUnit").value)}`;
  const allowed = () => ["office", "network_manager", "manager"].includes(getViewer()?.role);
  function setupUnitOptions() {
    showSim();
    const viewer = getViewer();
    const units = getData()?.units.filter(u => u.store) ?? [];
    const selected = $("scheduleUnit").value;
    $("scheduleUnit").innerHTML = units.map(u => option(u.id, u.name, u.id === selected)).join("");
    if (!selected && units.some(u => u.id === viewer?.unitId)) $("scheduleUnit").value = viewer.unitId;
    $("scheduleUnit").disabled = units.length <= 1;
  }
  function newPlan(month, unitId) {
    const template = context.plans.filter(p => p.month < month).sort((a, b) => b.month.localeCompare(a.month))[0];
    const shifts = structuredClone(template?.shifts ?? [defaultShift()]);
    const days = monthDays(month);
    const rows = context.people.filter(p => p.employmentStatus === "Ativo").map(p => {
      const previous = template?.rows.find(r => r.personId === p.id);
      return { personId: p.id, name: p.name, jobTitle: p.jobTitle, shiftId: preferredShift(p, shifts, previous?.shiftId), rosterPreferredShiftId: p.preferredShiftId ?? null, fixedRestDay: previous?.fixedRestDay ?? null, weekendRestDay: previous?.weekendRestDay ?? null, days: days.map(() => "T") };
    });
    return { unitId, month, shifts, rows, coverage: structuredClone(template?.coverage ?? []), holidays: days.filter(d => fixedHolidays.includes(d.slice(5))), restPattern: template?.restPattern ?? "separate", status: "draft" };
  }
  function preferredShift(person, shifts, fallback) {
    const id = person.preferredShiftId;
    if (!id) return fallback ?? shifts[0].id;
    if (!shifts.some(s => s.id === id)) shifts.push({ ...defaultShift(), id, name: `Turno ${id}` });
    shifts.sort((a, b) => a.id - b.id);
    return id;
  }
  async function load() {
    const unit = $("scheduleUnit").value;
    const month = $("scheduleMonth").value;
    const version = ++requestVersion;
    $("scheduleEditor").hidden = true;
    plan = undefined;
    context = undefined;
    expandedCoverageShift = null;
    dirty = false;
    status();
    error("");
    feedback("");
    if (!unit || !validMonth(month) || month < "2026-12") return error("Selecione a filial e um mês a partir de dezembro de 2026.");
    try {
      const result = await api(endpoint());
      if (version !== requestVersion || !allowed()) return;
      context = result;
      const stored = result.plans.find(p => p.month === month);
      plan = structuredClone(stored ?? newPlan(month, unit));
      if (stored && plan.status !== "published") {
        const updated = reconcileRoster(plan, context.people);
        if (JSON.stringify(updated) !== JSON.stringify(plan)) { plan = updated; markDirty(); feedback("Equipe sincronizada com o cadastro. Gere a escala para recalcular as folgas."); }
      }
      if (!stored && plan.rows.length) plan = generatePlan(plan, context.plans);
      $("scheduleEditor").hidden = false;
      render();
    } catch (e) { if (version === requestVersion) error(e.message); }
  }
  function render() {
    if (!plan) return;
    $("scheduleRestPattern").value = plan.restPattern ?? "free";
    $("scheduleFixedRest").innerHTML = plan.rows.length ? `<h3>Folgas fixas e revezamento 5x2</h3><p class="task-meta">Defina a folga semanal e o fim de semana de referência (30/11 a 06/12/2026). Nas semanas seguintes, sábado e domingo alternam automaticamente. Farmacêuticos podem escolher domingo fixo.</p>${plan.rows.map(r => `<div><label>${esc(r.name)} · ${esc(r.jobTitle)}<select data-fixed-rest="${r.personId}">${option("", "Não configurado / geração livre", r.fixedRestDay == null)}${weekNames.slice(0, isPharmacist(r.jobTitle) && r.weekendRestDay == null ? 6 : 5).map((name, day) => option(day, name, r.fixedRestDay === day)).join("")}</select></label>${r.fixedRestDay != null ? `<label>Fim de semana<select data-weekend-rest="${r.personId}">${isPharmacist(r.jobTitle) ? option("", "Domingo fixo", r.weekendRestDay == null) : ""}${option(5, "Sábado na semana de referência", r.weekendRestDay === 5)}${option(6, "Domingo na semana de referência", r.weekendRestDay === 6)}</select></label>` : ""}</div>`).join("")}` : "";
    const days = monthDays(plan.month);
    $("scheduleHeading").textContent = `${getData().units.find(u => u.id === plan.unitId)?.name ?? plan.unitId} · ${plan.month.slice(5)}/${plan.month.slice(0, 4)}`;
    $("scheduleShiftSummary").textContent = plan.shifts.map(s => `${s.name}: ${s.start}–${shiftEnd(s)} · intervalo ${s.breakMinutes} min`).join(" | ");
    $("scheduleHours").textContent = `${hoursLabel(dailyMinutes())} de trabalho por dia · ${hoursLabel(dailyMinutes() * 5)} por semana · pausa adicionada ao horário de saída.`;
    $("scheduleShifts").innerHTML = plan.shifts.map(s => `<div class="schedule-shift" data-shift="${s.id}"><label>Nome<input data-field="name" value="${esc(s.name)}" maxlength="60"></label><label>Entrada (24h)<input class="schedule-time-input" type="text" inputmode="numeric" autocomplete="off" data-field="start" maxlength="5" placeholder="HH:MM" value="${esc(s.start)}"></label><label>Saída <output class="schedule-time-output">${shiftEnd(s)}${shiftEnd(s) < s.start ? '<span>Dia seguinte</span>' : ''}</output></label><label>Intervalo (min)<input type="number" data-field="breakMinutes" min="30" max="120" value="${s.breakMinutes}"></label><label>Mínimo<input type="number" data-field="minimum" min="0" max="100" value="${s.minimum}"></label><button class="small-btn" type="button" data-delete-shift="${s.id}"${plan.shifts.length === 1 || plan.rows.some(r => r.shiftId === s.id) ? " disabled" : ""}>Excluir</button></div>`).join("");
    $("scheduleCoverageRules").innerHTML = plan.shifts.map(shift => {
      const rules = plan.coverage.map((c, i) => ({ ...c, index: i })).filter(c => c.shiftId === shift.id);
      const count = plan.rows.filter(r => r.shiftId === shift.id).length;
      const expanded = expandedCoverageShift === shift.id;
      return `<section class="schedule-coverage-group"><div class="schedule-coverage-heading"><button class="schedule-coverage-toggle" type="button" data-toggle-coverage="${shift.id}" aria-expanded="${expanded}" aria-controls="coverage-shift-${shift.id}"><span aria-hidden="true">${expanded ? "▾" : "▸"}</span><div><strong>${esc(shift.name)}</strong><small>${esc(shift.start)}–${esc(shiftEnd(shift))} · ${count} funcionário(s) · ${rules.length} cargo(s)</small></div></button><button class="btn btn-light" type="button" data-add-coverage="${shift.id}"${!availableJobs(shift.id).length || plan.coverage.length >= 40 ? " disabled" : ""}>＋ Cargo</button></div><div id="coverage-shift-${shift.id}"${expanded ? "" : " hidden"}>${rules.map(c => `<div class="schedule-rule" data-rule="${c.index}"><label>Cargo<select data-rule-field="jobTitle">${availableJobs(shift.id, c.index).map(j => option(j, `${j} (${assignedCount(shift.id, j)})`, c.jobTitle === j)).join("")}</select></label><label>Mínimo<input type="number" data-rule-field="minimum" min="1" max="100" value="${c.minimum}"></label><button type="button" class="small-btn" data-delete-rule="${c.index}">Excluir</button><div class="schedule-flex-days"><strong>Permitir falta de cobertura nestes dias</strong><div>${weekNames.map((name, day) => `<label><input type="checkbox" data-flex-day="${day}"${c.flexibleDays?.includes(day) ? " checked" : ""}>${name}</label>`).join("")}</div></div>${renderRulePeople(shift, c)}</div>`).join("") || '<p class="task-meta">Nenhuma exigência por cargo.</p>'}</div></section>`;
    }).join("");
    $("scheduleHoliday").min = days[0]; $("scheduleHoliday").max = days.at(-1);
    $("scheduleHolidays").innerHTML = plan.holidays.map(d => `<button type="button" class="small-btn" data-remove-holiday="${d}">${d.slice(-2)} ×</button>`).join(" ");
    const report = analyzePlan(plan, context.plans);
    $("scheduleDiagnosis").innerHTML = report.diagnosis.length ? `<table><thead><tr><th>Turno</th><th>Cargo</th><th>Equipe atual</th><th>Mínimo estimado</th><th>Faltam</th></tr></thead><tbody>${report.diagnosis.map(r => `<tr><td>${esc(r.shift)}</td><td>${esc(r.job)}</td><td>${r.assigned}</td><td>${r.required}</td><td class="${r.missing ? "schedule-issue" : ""}">${r.missing}</td></tr>`).join("")}</tbody></table>` : '<p class="task-meta">Configure a cobertura mínima para obter o diagnóstico.</p>';
    const head = days.map(d => `<th class="${weekday(d) === 6 || plan.holidays.includes(d) ? "schedule-holiday" : ""}" title="${d}${plan.holidays.includes(d) ? ' — Feriado' : ''}">${d.slice(-2)}<small>${weekNames[weekday(d)]}</small></th>`).join("");
    const rows = plan.rows.map(row => `<tr><th scope="row"><strong>${esc(row.name)}</strong><small>${esc(row.jobTitle || "Sem cargo")}</small><select aria-label="Turno de ${esc(row.name)}" data-person-shift="${row.personId}">${shiftOptions(row.shiftId)}</select></th>${row.days.map((s, index) => `<td><select class="schedule-day state-${s}" aria-label="${esc(row.name)} ${days[index]}" data-person="${row.personId}" data-day="${index}">${Object.entries(stateNames).map(([v, label]) => option(v, v, s === v)).join("")}</select></td>`).join("")}<td>${row.days.filter(s => s === "T").length}</td><td>${row.days.filter(s => s === "F").length}</td></tr>`).join("");
    const totals = plan.shifts.map((shift, i) => `<tr class="schedule-total"><th>${esc(shift.name)} · cobertura</th>${days.map((_, j) => `<td class="${report.coverage[j][i] < shift.minimum ? 'schedule-short' : ''}">${report.coverage[j][i]}</td>`).join("")}<td colspan="2"></td></tr>`).join("");
    $("scheduleTable").innerHTML = plan.rows.length ? `<table class="schedule-grid"><thead><tr><th>Funcionário / turno</th>${head}<th>Trab.</th><th>Folga</th></tr></thead><tbody>${rows}${totals}</tbody></table>` : '<p class="empty">Nenhum funcionário ativo nesta filial.</p>';
    $("scheduleValidationCount").textContent = `${report.issues.length} conflitos · ${report.warnings.length} avisos`;
    const findings = [...report.issues.map(s => `<li class="schedule-issue">${esc(s)}</li>`), ...report.warnings.map(s => `<li>${esc(s)}</li>`)].join("");
    $("scheduleValidation").innerHTML = findings ? `<ul>${findings}</ul>` : '<p class="task-meta">Nenhum conflito nas regras verificadas.</p>';
    $("schedulePublish").disabled = busy || refreshing;
    $("schedulePublishHint").textContent = plan.status === "published" && !dirty ? "Escala publicada e salva na rede. Disponível para consulta e exportação pela gestão." : report.issues.length ? `Publicação pendente: corrija ${report.issues.length} conflito(s) obrigatório(s). É possível salvar o rascunho.` : "Publique para registrar a versão final da escala na rede.";
    $("scheduleSave").disabled = busy || refreshing;
    $("scheduleGenerate").disabled = busy || refreshing;
    $("scheduleRoster").disabled = busy || refreshing;
    status();
  }
  function changeSelection() {
    if (dirty && !window.confirm("Descartar alterações não salvas nesta escala?")) {
      $("scheduleUnit").value = plan.unitId; $("scheduleMonth").value = plan.month; return;
    }
    load();
  }
  $("scheduleUnit").onchange = changeSelection;
  $("scheduleMonth").onchange = changeSelection;
  $("scheduleReload").onclick = changeSelection;
  $("scheduleAddShift").onclick = () => { if (plan.shifts.length >= 12) return; const id = Math.max(...plan.shifts.map(s => s.id)) + 1; plan.shifts.push({ ...defaultShift(), id, name: `Turno ${id}` }); expandedCoverageShift = null; markDirty(); render(); };
  $("scheduleShifts").onchange = e => {
    const input = e.target;
    if (!input.dataset.field) return;
    const shift = plan.shifts.find(s => s.id === Number(input.closest("[data-shift]").dataset.shift));
    if (input.dataset.field === "start") {
      const value = normalizeShiftTime(input.value);
      if (!value) { input.value = shift.start; return error("Digite um horário válido no formato HH:MM (00:00 a 23:59)."); }
      shift.start = value; error(""); markDirty(); render(); return;
    }
    if (!input.checkValidity() || !input.value.trim()) return render();
    shift[input.dataset.field] = input.type === "number" ? Number(input.value) : input.value.trim(); markDirty(); render();
  };
  $("scheduleShifts").onclick = e => { const id = Number(e.target.dataset.deleteShift); if (!id || plan.rows.some(r => r.shiftId === id) || plan.shifts.length === 1) return; plan.shifts = plan.shifts.filter(s => s.id !== id); plan.coverage = plan.coverage.filter(c => c.shiftId !== id); markDirty(); render(); };
  $("scheduleCoverageRules").onchange = e => {
    const input = e.target;
    if (input.dataset.flexDay !== undefined) {
      const rule = plan.coverage[Number(input.closest("[data-rule]").dataset.rule)];
      const day = Number(input.dataset.flexDay);
      const days = new Set(rule.flexibleDays ?? []);
      if (input.checked) days.add(day); else days.delete(day);
      rule.flexibleDays = [...days].sort((a, b) => a - b);
    } else if (input.dataset.assignPerson) {
      const shiftId = Number(input.dataset.assignPerson);
      const rule = plan.coverage[Number(input.dataset.assignmentRule)];
      const person = plan.rows.find(r => r.personId === Number(input.value));
      if (!person || rule?.shiftId !== shiftId || jobKey(person.jobTitle) !== jobKey(rule.jobTitle)) return;
      person.shiftId = shiftId;
    } else {
      if (!input.dataset.ruleField || !input.checkValidity() || !input.value.trim()) return render();
      const rule = plan.coverage[Number(input.closest("[data-rule]").dataset.rule)];
      rule[input.dataset.ruleField] = input.dataset.ruleField === "jobTitle" ? input.value : Number(input.value);
    }
    markDirty(); render();
  };
  $("scheduleCoverageRules").onclick = e => {
    const toggle = e.target.closest("[data-toggle-coverage]");
    if (toggle) {
      const id = Number(toggle.dataset.toggleCoverage);
      expandedCoverageShift = expandedCoverageShift === id ? null : id;
      render();
      return;
    }
    const shiftId = Number(e.target.dataset.addCoverage);
    if (shiftId) {
      const job = availableJobs(shiftId)[0];
      if (!job || plan.coverage.length >= 40) return;
      plan.coverage.push({ shiftId, jobTitle: job, minimum: 1 });
      expandedCoverageShift = shiftId;
    } else if (e.target.dataset.deleteRule !== undefined) plan.coverage.splice(Number(e.target.dataset.deleteRule), 1);
    else return;
    markDirty(); render();
  };
  $("scheduleTable").onchange = e => { const input = e.target; if (input.dataset.personShift) plan.rows.find(r => r.personId === Number(input.dataset.personShift)).shiftId = Number(input.value); else if (input.dataset.person) plan.rows.find(r => r.personId === Number(input.dataset.person)).days[Number(input.dataset.day)] = input.value; else return; markDirty(); render(); };
  $("scheduleAddHoliday").onclick = () => { const day = $("scheduleHoliday").value; if (!monthDays(plan.month).includes(day) || plan.holidays.includes(day)) return; plan.holidays.push(day); plan.holidays.sort(); markDirty(); render(); };
  $("scheduleHolidays").onclick = e => { const day = e.target.dataset.removeHoliday; if (!day) return; plan.holidays = plan.holidays.filter(d => d !== day); markDirty(); render(); };
  $("scheduleGenerate").onclick = async () => {
    if (!await refreshRoster(false, true)) return;
    try {
      if (!plan.rows.length) return error("Nenhum funcionário ativo nesta filial.");
      plan = generatePlan(plan, context.plans); markDirty(); render();
      const report = analyzePlan(plan, context.plans);
      feedback(`Escala recalculada para ${plan.rows.length} funcionário(s). ${report.issues.length} conflito(s) e ${report.warnings.length} aviso(s).`);
      notify("Escala atualizada.");
    } catch (e) { error(e.message); }
  };
  $("scheduleFixedRest").onchange = e => {
    const fixed = e.target.dataset.fixedRest;
    const weekend = e.target.dataset.weekendRest;
    const row = plan.rows.find(r => r.personId === Number(fixed ?? weekend));
    if (!row) return;
    if (fixed != null) {
      row.fixedRestDay = e.target.value === "" ? null : Number(e.target.value);
      if (row.fixedRestDay == null) row.weekendRestDay = null;
      else if (!isPharmacist(row.jobTitle) && row.weekendRestDay == null) row.weekendRestDay = 5;
    } else if (weekend != null) {
      row.weekendRestDay = e.target.value === "" ? null : Number(e.target.value);
      if (row.weekendRestDay != null && row.fixedRestDay === 5) row.fixedRestDay = 4;
    } else return;
    markDirty(); render();
  };
  $("scheduleRestPattern").onchange = () => { plan.restPattern = $("scheduleRestPattern").value; markDirty(); render(); };
  async function refreshRoster(forcePreferred = false, editingPublished = false) {
    if (!plan || busy || refreshing) return false;
    refreshing = true;
    error("");
    render();
    const version = requestVersion;
    try {
      const fresh = await api(endpoint());
      if (version !== requestVersion) return false;
      if (JSON.stringify(fresh.plans) !== JSON.stringify(context.plans)) {
        if (dirty) { const message = "As escalas foram alteradas em outra sessão. Recarregue para evitar sobrescrever os dados."; error(message); feedback(message); return false; }
        plan = structuredClone(fresh.plans.find(p => p.month === plan.month) ?? plan);
      }
      context = fresh;
      const updated = reconcileRoster(plan, fresh.people, forcePreferred);
      if (JSON.stringify(updated) !== JSON.stringify(plan)) {
        if (plan.status === "published" && !editingPublished) feedback("O cadastro mudou. Gere novamente para atualizar a escala publicada.");
        else { plan = updated; markDirty(); feedback("Equipe sincronizada com o cadastro."); }
      }
      return true;
    } catch (e) { if (version === requestVersion) { error(e.message); feedback(e.message); } return false; }
    finally { refreshing = false; if (version === requestVersion) render(); }
  }
  $("scheduleRoster").onclick = async () => {
    if (!window.confirm("Atualizar funcionários ativos e aplicar os turnos padrão do cadastro? Os dias dos funcionários mantidos serão preservados.")) return;
    if (await refreshRoster(true, true)) { feedback("Equipe atualizada. Gere a escala para recalcular as folgas."); notify("Equipe atualizada."); }
  };
  async function save(publish) {
    if (!await refreshRoster(false, true)) return;
    if (publish) {
      const report = analyzePlan(plan, context.plans);
      if (!plan.rows.length || report.issues.length) {
        feedback(!plan.rows.length ? "Cadastre funcionários antes de publicar." : `Publicação bloqueada: ${report.issues.length} conflito(s). Confira a validação abaixo.`);
        $("scheduleValidation").scrollIntoView({ behavior: "smooth", block: "center" });
        notify("Verifique os conflitos antes de publicar.");
        return;
      }
    }
    busy = true; error(""); render();
    $("scheduleEditor").inert = true; $("scheduleUnit").disabled = true; $("scheduleMonth").disabled = true; $("scheduleReload").disabled = true;
    const version = requestVersion;
    try {
      const result = await api(endpoint(), { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ revision: context.revision, plan: { ...plan, status: publish ? "published" : "draft" } }) });
      if (version !== requestVersion) return;
      context = result; plan = structuredClone(result.plans.find(p => p.month === plan.month)); dirty = false;
      feedback(publish ? "Escala publicada com sucesso e salva na rede." : "Rascunho salvo com sucesso.");
      notify(publish ? "Escala publicada." : "Rascunho salvo.");
      sync();
    } catch (e) { if (version === requestVersion) { error(e.message); feedback(`Não foi possível salvar: ${e.message}`); } }
    finally { busy = false; $("scheduleEditor").inert = false; $("scheduleMonth").disabled = false; $("scheduleReload").disabled = false; setupUnitOptions(); render(); }
  }
  $("scheduleSave").onclick = () => save(false);
  $("schedulePublish").onclick = () => save(true);
  $("schedulePrint").onclick = () => window.print();
  $("scheduleExport").onclick = () => {
    const quote = value => { const s = String(value); return `"${(/^[=+\-@\t\r]/.test(s) ? "'" + s : s).replaceAll('"', '""')}"`; };
    const days = monthDays(plan.month);
    const rows = [["Funcionário", "Cargo", "Turno", "Entrada", "Intervalo (min)", "Saída", ...days], ...plan.rows.map(r => { const shift = plan.shifts.find(s => s.id === r.shiftId); return [r.name, r.jobTitle, shift.name, shift.start, shift.breakMinutes, shiftEnd(shift), ...r.days.map(s => stateNames[s])]; })];
    const url = URL.createObjectURL(new Blob(["\ufeff", rows.map(r => r.map(quote).join(";")).join("\r\n")], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a"); a.href = url; a.download = `escala-${plan.unitId}-${plan.month}.csv`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return {
    open() { if (!allowed()) return; setupUnitOptions(); if (!$("scheduleMonth").value) $("scheduleMonth").value = localDay().slice(0, 7) < "2026-12" ? "2026-12" : localDay().slice(0, 7); if (!plan || plan.unitId !== $("scheduleUnit").value) load(); else if (!busy && !refreshing && getRevision() !== context?.revision) refreshRoster(); },
    accountChanged() { showSim(); const viewer = getViewer(); const identity = `${viewer?.email}|${viewer?.role}|${viewer?.unitId}`; if (account !== identity) { account = identity; requestVersion++; plan = context = undefined; dirty = false; $("scheduleEditor").hidden = true; } },
  };
}
