import { validatePlan } from "./schedule.mjs";

const INITIAL_UNITS = [
  { id: "vila-sao-pedro", name: "Vila São Pedro", store: true },
  { id: "parque-sao-bernardo", name: "Parque São Bernardo", store: true },
  { id: "escritorio", name: "Escritório", store: false }
];
const digitsOnly = value => typeof value === "string" ? value.replace(/\D/g, "") : "";

function checkDigits(digits, weights) {
  const sum = weights.reduce((total, weight, index) => total + Number(digits[index]) * weight, 0);
  const rest = sum % 11;
  return rest < 2 ? 0 : 11 - rest;
}

// Devolve só os 11 dígitos do CPF ou null quando os dígitos verificadores não conferem.
export function cleanCpf(value) {
  const digits = digitsOnly(value);
  if (!/^\d{11}$/.test(digits) || /^(\d)\1{10}$/.test(digits)) return null;
  const first = checkDigits(digits, [10, 9, 8, 7, 6, 5, 4, 3, 2]);
  const second = checkDigits(digits, [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  return Number(digits[9]) === first && Number(digits[10]) === second ? digits : null;
}

export function cleanCnpj(value) {
  const digits = digitsOnly(value);
  if (!/^\d{14}$/.test(digits) || /^(\d)\1{13}$/.test(digits)) return null;
  const first = checkDigits(digits, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const second = checkDigits(digits, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return Number(digits[12]) === first && Number(digits[13]) === second ? digits : null;
}

export const formatCpf = cpf => cpf ? cpf.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4") : "";
export const formatCnpj = cnpj => cnpj ? cnpj.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5") : "";

const UNITS_WORDS = ["", "um", "dois", "três", "quatro", "cinco", "seis", "sete", "oito", "nove", "dez", "onze", "doze",
  "treze", "quatorze", "quinze", "dezesseis", "dezessete", "dezoito", "dezenove"];
const TENS_WORDS = ["", "", "vinte", "trinta", "quarenta", "cinquenta", "sessenta", "setenta", "oitenta", "noventa"];
const HUNDREDS_WORDS = ["", "cento", "duzentos", "trezentos", "quatrocentos", "quinhentos", "seiscentos", "setecentos", "oitocentos", "novecentos"];

function upTo999(n) {
  if (n === 100) return "cem";
  const parts = [];
  if (n >= 100) parts.push(HUNDREDS_WORDS[Math.floor(n / 100)]);
  const rest = n % 100;
  if (rest >= 20) parts.push(TENS_WORDS[Math.floor(rest / 10)], ...(rest % 10 ? [UNITS_WORDS[rest % 10]] : []));
  else if (rest) parts.push(UNITS_WORDS[rest]);
  return parts.join(" e ");
}

function wholeNumber(n) {
  const groups = [
    [Math.floor(n / 1_000_000), value => value === 1 ? "um milhão" : upTo999(value) + " milhões"],
    [Math.floor(n / 1000) % 1000, value => value === 1 ? "mil" : upTo999(value) + " mil"],
    [n % 1000, upTo999]
  ].filter(([value]) => value);
  // "mil e duzentos", "mil duzentos e cinquenta": usa "e" antes de um grupo menor que cem ou de centena redonda.
  return groups.map(([value, words], index) =>
    (index ? (value < 100 || value % 100 === 0 ? " e " : " ") : "") + words(value)).join("");
}

// Valor em centavos escrito por extenso, como nos recibos: "mil duzentos e cinquenta reais e cinquenta centavos".
export function amountInWords(cents) {
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents >= 100_000_000_000) return "";
  const reais = Math.floor(cents / 100);
  const centavos = cents % 100;
  const parts = [];
  if (reais) {
    const unit = reais === 1 ? " real" : reais % 1_000_000 === 0 ? " de reais" : " reais";
    parts.push(wholeNumber(reais) + unit);
  }
  if (centavos) parts.push(upTo999(centavos) + (centavos === 1 ? " centavo" : " centavos"));
  return parts.join(" e ");
}

export const unitNameKey = name => name.trim().toLocaleLowerCase("pt-BR");
// Comparação de nomes e cargos na importação: ignora maiúsculas, acentos e espaços repetidos.
export const looseKey = value => unitNameKey(value).normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, " ");
export const STATUSES = ["Pendente", "Em andamento", "Concluída"];
export const DOCUMENT_CATEGORIES = ["Alvará de funcionamento", "Licença sanitária", "AVCB / Bombeiros",
  "CRF / Responsável técnico", "Cartão CNPJ", "Inscrição estadual / municipal", "Contrato social", "Contrato de locação", "Outros"];
const PRIORITIES = ["Baixa", "Média", "Alta", "Urgente"];
export const CHECKLIST = [
  "Conferir o dinheiro em caixa com o total do sistema",
  "Conferir Pix e cartões com os comprovantes",
  "Registrar divergências, sangrias e suprimentos",
  "Guardar o relatório e os comprovantes do fechamento"
];

const saoPauloDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit"
});

export function isDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T12:00:00Z");
  return !Number.isNaN(date.getTime()) && localDay(date) === value;
}

export function localDay(date = new Date()) {
  return saoPauloDate.format(date);
}

function dateOffset(days, day = localDay()) {
  const date = new Date(day + "T12:00:00Z");
  date.setUTCDate(date.getUTCDate() + days);
  return localDay(date);
}

export function normalize(raw) {
  function checkRows(rows, check) {
    if (!Array.isArray(rows) || rows.some(row => !row || !Number.isSafeInteger(row.id) ||
        row.id <= 0 || !check(row)) || new Set(rows.map(row => row.id)).size !== rows.length) {
      throw new Error("Estrutura de dados inválida");
    }
  }

  if (!raw || typeof raw !== "object") throw new Error("Estrutura de dados inválida");
  const units = raw.units === undefined ? structuredClone(INITIAL_UNITS) : raw.units;
  if (!Array.isArray(units) || units.some(unit => !unit ||
      typeof unit.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(unit.id) ||
      unit.id === "none" || typeof unit.name !== "string" ||
      !unit.name.trim() || unit.name.trim().length > 100 || typeof unit.store !== "boolean" ||
      (unit.cnpj !== undefined && unit.cnpj !== "" && cleanCnpj(unit.cnpj) !== unit.cnpj) ||
      (unit.address !== undefined && (typeof unit.address !== "string" || unit.address.length > 200)) ||
      (unit.legalName !== undefined && (typeof unit.legalName !== "string" || unit.legalName.length > 150)) ||
      (unit.city !== undefined && (typeof unit.city !== "string" || unit.city.length > 80))) ||
      new Set(units.map(unit => unit.id)).size !== units.length ||
      new Set(units.map(unit => unitNameKey(unit.name))).size !== units.length) {
    throw new Error("Unidades inválidas");
  }
  const unitById = new Map(units.map(unit => [unit.id, unit]));
  checkRows(raw.departments, d => typeof d.name === "string" && typeof d.description === "string");
  const departments = new Set(raw.departments.map(d => d.id));
  checkRows(raw.people, p => typeof p.name === "string" && typeof p.email === "string" &&
    (p.departmentId == null || departments.has(p.departmentId)) && ["Funcionário", "Gestor"].includes(p.role) &&
    (p.unitId == null || unitById.has(p.unitId)) &&
    (p.preferredShiftId == null || Number.isInteger(p.preferredShiftId) && p.preferredShiftId >= 1 && p.preferredShiftId <= 12) &&
    (p.jobTitle === undefined || typeof p.jobTitle === "string" && p.jobTitle.length <= 100) &&
    (p.employmentStatus === undefined || ["Ativo", "Férias", "Afastado", "Desligado"].includes(p.employmentStatus)));
  const people = new Set(raw.people.map(p => p.id));
  // Funcionários excluídos ficam guardados para poderem ser restaurados; os códigos nunca se repetem.
  const removedPeople = raw.removedPeople ?? [];
  if (!Array.isArray(removedPeople) || removedPeople.some(p => !p || !Number.isSafeInteger(p.id) || p.id < 1 ||
      typeof p.name !== "string" || people.has(p.id) || !Number.isFinite(p.removedAt)) ||
      new Set(removedPeople.map(p => p.id)).size !== removedPeople.length) throw new Error("Excluídos inválidos");
  checkRows(raw.tasks, t => typeof t.title === "string" && typeof t.description === "string" &&
    departments.has(t.departmentId) && (t.personId == null || people.has(t.personId)) &&
    (t.unitId == null || unitById.has(t.unitId)) && STATUSES.includes(t.status) &&
    PRIORITIES.includes(t.priority) && (t.due === "" || isDay(t.due)) &&
    Number.isFinite(t.createdAt) && (t.completedAt == null || Number.isFinite(t.completedAt)) &&
    (t.checklist == null || (t.due && unitById.get(t.unitId)?.store &&
      Array.isArray(t.checklist) && t.checklist.length === CHECKLIST.length &&
      t.checklist.every(checked => typeof checked === "boolean") &&
      (t.status !== "Concluída" || t.checklist.every(Boolean)))));

  const routines = raw.cashRoutines === undefined ? [] : raw.cashRoutines;
  if (!Array.isArray(routines) || routines.some(r => !r ||
      !unitById.get(r.unitId)?.store ||
      typeof r.active !== "boolean" || !isDay(r.nextDay) ||
      r.nextDay < "2000-01-01") || new Set(routines.map(r => r.unitId)).size !== routines.length) {
    throw new Error("Rotinas inválidas");
  }
  const cashDepartmentId = raw.cashDepartmentId === undefined && routines.length
    ? raw.departments.find(d => d.name.trim().toLowerCase() === "caixa")?.id ?? null
    : raw.cashDepartmentId ?? null;
  if (cashDepartmentId !== null && !departments.has(cashDepartmentId)) {
    throw new Error("Departamento de fechamento inválido");
  }
  const schedules = raw.schedules ?? [];
  if (!Array.isArray(schedules) || schedules.some(plan => !unitById.get(plan?.unitId)?.store) ||
      new Set(schedules.map(plan => `${plan.unitId}:${plan.month}`)).size !== schedules.length) throw new Error("Escalas inválidas");
  schedules.forEach(validatePlan);
  return {
    units: units.map(unit => ({
      id: unit.id, name: unit.name.trim(), store: unit.store, cnpj: unit.cnpj ?? "", address: (unit.address ?? "").trim(),
      legalName: (unit.legalName ?? "").trim(), city: (unit.city ?? "").trim()
    })),
    departments: raw.departments,
    people: raw.people,
    removedPeople,
    tasks: raw.tasks.map(t => ({ ...t, unitId: t.unitId ?? null })),
    cashRoutines: routines,
    cashDepartmentId,
    schedules
  };
}

export function generateCashTasks(next, day) {
  let id = nextId(next.tasks);
  for (const routine of next.cashRoutines) {
    if (!routine.active || routine.nextDay > day) continue;
    let department = next.departments.find(d => d.id === next.cashDepartmentId) ??
      next.departments.find(d => d.name.trim().toLowerCase() === "caixa");
    if (!department) {
      department = { id: nextId(next.departments), name: "Caixa", description: "Fechamento e conferência de caixa" };
      next.departments.push(department);
    }
    next.cashDepartmentId = department.id;
    const existing = new Set(next.tasks.filter(t => t.unitId === routine.unitId && t.checklist).map(t => t.due));
    for (let due = routine.nextDay; due <= day; due = dateOffset(1, due)) {
      if (existing.has(due)) continue;
      next.tasks.push({
        id: id++, title: "Fechamento de caixa",
        description: "Confira o caixa da unidade e registre as divergências encontradas.",
        unitId: routine.unitId, departmentId: department.id, personId: null,
        due, priority: "Alta", status: "Pendente", createdAt: Date.now(), checklist: CHECKLIST.map(() => false)
      });
    }
    routine.nextDay = dateOffset(1, day);
  }
}

// Código para um funcionário novo: considera também os excluídos, que podem voltar.
export const personId = data => nextId([...data.people, ...(data.removedPeople ?? [])]);

export function nextId(rows) {
  return rows.reduce((max, row) => Math.max(max, row.id), 0) + 1;
}

export function importEmployees(data, rows, mapping) {
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const conflicts = [];
  for (const row of rows) {
    const unitId = mapping.get(row.unit);
    const name = row.name.trim();
    const email = row.email.trim().toLowerCase();
    const jobTitle = row.jobTitle.trim();
    const byEmail = email && data.people.find(p => p.email.trim().toLowerCase() === email);
    let byName = data.people.find(p => p.unitId === unitId && looseKey(p.name) === looseKey(name));
    // Fora da unidade, o mesmo nome só é a mesma pessoa se os e-mails não disserem o contrário.
    // Com mais de um cadastro assim não dá para saber qual é: vai para conflitos em vez de criar outro.
    if (!byName && !byEmail) {
      const elsewhere = data.people.filter(p => looseKey(p.name) === looseKey(name) &&
        (!email || !p.email.trim() || p.email.trim().toLowerCase() === email));
      if (elsewhere.length > 1) {
        conflicts.push(name);
        continue;
      }
      byName = elsewhere[0];
    }
    if ((byEmail && ((byName && byName.id !== byEmail.id) || (byEmail.unitId && byEmail.unitId !== unitId))) ||
        (byName && email && byName.email && byName.email.trim().toLowerCase() !== email)) {
      conflicts.push(name);
      continue;
    }
    const existing = byEmail || byName;
    if (existing) {
      // Diferença só de maiúsculas ou acentos não conta como mudança de cargo.
      const sameJob = !jobTitle || looseKey(existing.jobTitle ?? "") === looseKey(jobTitle);
      if (existing.unitId === unitId && sameJob && (existing.email || "") === (email || existing.email)) {
        skipped++;
        continue;
      }
      existing.unitId = unitId;
      if (!sameJob) existing.jobTitle = jobTitle;
      if (!existing.email && email) existing.email = email;
      updated++;
      continue;
    }
    data.people.push({ id: personId(data), name, email, unitId, jobTitle, departmentId: null, role: "Funcionário", employmentStatus: "Ativo" });
    imported++;
  }
  return { imported, updated, skipped, conflicts };
}

