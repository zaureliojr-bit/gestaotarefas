#!/usr/bin/env python3
"""Varredura do caça-bugs: aponta lugares para olhar. Só lê. Uso: python varre.py PASTA [--so arquivo ...]"""
import ast
import collections
import os
import re
import shutil
import subprocess
import sys

PULA = {".git", "node_modules", "__pycache__", "venv", ".venv", "dist", "build", "versoes_anteriores", "backups", "cache"}
TELA = (".js", ".mjs", ".ts", ".html")
achados = collections.defaultdict(list)
conhecidos = set()       # tudo o que algum arquivo define no alto: há programas em que as peças dividem os mesmos nomes


def nota(tipo, arq, linha, texto=""):
    achados[tipo].append((arq, linha, " ".join(texto.split())[:110]))


def nome(no):
    """O nome de quem é chamado: subprocess.run -> 'subprocess.run'"""
    p = []
    while isinstance(no, ast.Attribute):
        p.append(no.attr)
        no = no.value
    p.append(no.id if isinstance(no, ast.Name) else "?")
    return ".".join(reversed(p))


def python(arq, txt):
    try:
        t = ast.parse(txt)
    except SyntaxError as ex:
        return nota("NÃO COMPILA", arq, ex.lineno or 0, str(ex))
    L = [""] + txt.split("\n")
    for x in t.body:
        for y in ast.walk(x) if not isinstance(x, (ast.FunctionDef, ast.ClassDef)) else [x]:
            if isinstance(y, (ast.FunctionDef, ast.ClassDef)):
                conhecidos.add(y.name)
            elif isinstance(y, ast.Name) and isinstance(y.ctx, ast.Store):
                conhecidos.add(y.id)
            elif isinstance(y, ast.alias):
                conhecidos.add((y.asname or y.name).split(".")[0])
    com_with = {id(i.context_expr) for n in ast.walk(t) if isinstance(n, (ast.With, ast.AsyncWith)) for i in n.items}
    faz_o_que = {id(h): L[n.body[0].lineno] for n in ast.walk(t) if isinstance(n, ast.Try) for h in n.handlers}
    for n in ast.walk(t):
        if isinstance(n, ast.ExceptHandler):
            mudo = all(isinstance(x, (ast.Pass, ast.Continue)) for x in n.body)
            largo = n.type is None or isinstance(n.type, ast.Name) and n.type.id in ("Exception", "BaseException")
            if mudo and largo:
                nota("erro engolido sem deixar rastro", arq, n.lineno, "tentava: " + faz_o_que.get(id(n), "").strip())
        elif isinstance(n, ast.Call):
            f, k = nome(n.func), {x.arg for x in n.keywords}
            fim = f.rsplit(".", 1)[-1]
            if f in ("subprocess.run", "subprocess.check_output", "subprocess.call", "subprocess.check_call") and "timeout" not in k:
                nota("processo sem limite de tempo", arq, n.lineno, L[n.lineno])
            if any(x.arg == "shell" and isinstance(x.value, ast.Constant) and x.value.value is True for x in n.keywords):
                nota("comando montado em texto (shell=True)", arq, n.lineno, L[n.lineno])
            if fim == "communicate" and "timeout" not in k:
                nota("processo sem limite de tempo", arq, n.lineno, L[n.lineno])
            if fim == "urlopen" and "timeout" not in k and len(n.args) < 3 or f.startswith("requests.") and "timeout" not in k:
                nota("rede sem limite de tempo", arq, n.lineno, L[n.lineno])
            if f == "open":
                modo = next((a.value for a in n.args[1:2] if isinstance(a, ast.Constant)), next((x.value.value for x in n.keywords if x.arg == "mode" and isinstance(x.value, ast.Constant)), "r"))
                if "b" not in str(modo) and "encoding" not in k:
                    nota("texto aberto sem dizer o encoding", arq, n.lineno, L[n.lineno])
                if "w" in str(modo) and not re.search(r"tmp|novo|temp", L[n.lineno], re.I):
                    nota("grava direto por cima (se parar no meio, sobra metade)", arq, n.lineno, L[n.lineno])
                if id(n) not in com_with and not re.search(r"\.close\(|self\.", L[n.lineno]):
                    nota("arquivo aberto sem with", arq, n.lineno, L[n.lineno])
            if f in ("os.remove", "os.unlink", "shutil.rmtree", "os.rmdir"):
                nota("apaga do disco: conferir o que vem antes", arq, n.lineno, L[n.lineno])
            if f in ("eval", "exec", "os.system", "pickle.load", "pickle.loads"):
                nota("executa texto ou dado de fora", arq, n.lineno, L[n.lineno])
            if f in ("datetime.utcnow", "datetime.datetime.utcnow", "datetime.utcfromtimestamp"):
                nota("hora UTC sem fuso: conferir com o que é comparada", arq, n.lineno, L[n.lineno])
        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
            for d in n.args.defaults + n.args.kw_defaults:
                if isinstance(d, (ast.List, ast.Dict, ast.Set)):
                    nota("valor padrão que guarda sujeira entre chamadas", arq, n.lineno, L[n.lineno])
        elif isinstance(n, ast.For):
            alvo = ast.dump(n.iter)
            for m in ast.walk(ast.Module(n.body, [])):
                if isinstance(m, ast.Call) and isinstance(m.func, ast.Attribute) and m.func.attr in ("remove", "pop", "append", "insert", "clear", "add", "discard") and ast.dump(m.func.value) == alvo:
                    nota("muda a lista enquanto percorre", arq, m.lineno, L[m.lineno])
        elif isinstance(n, ast.Compare) and any(isinstance(o, (ast.Is, ast.IsNot)) for o in n.ops) and any(isinstance(c, ast.Constant) and isinstance(c.value, (str, int)) and not isinstance(c.value, bool) for c in n.comparators):
            nota("compara valor com 'is'", arq, n.lineno, L[n.lineno])
        elif isinstance(n, ast.ClassDef):
            c = collections.Counter(x.name for x in n.body if isinstance(x, ast.FunctionDef) and not x.decorator_list)
            for q, v in c.items():
                if v > 1:
                    nota("método repetido na mesma classe: o segundo apaga o primeiro", arq, n.lineno, f"{n.name}.{q}")
    c = collections.Counter(x.name for x in t.body if isinstance(x, (ast.FunctionDef, ast.ClassDef)) and not x.decorator_list)
    for q, v in c.items():
        if v > 1:
            nota("nome repetido no mesmo arquivo: o segundo apaga o primeiro", arq, 0, q)


def tela(arq, txt):
    for i, l in enumerate(txt.split("\n"), 1):
        if re.search(r"catch\s*(\(\w*\))?\s*\{\s*\}", l):
            nota("erro engolido sem deixar rastro", arq, i, l)
        if re.search(r"\beval\(|new Function\(", l):
            nota("executa texto ou dado de fora", arq, i, l)
        for m in re.finditer(r"\$\{([\w.?]*\b(?:nome|name|title|titulo|artist[ae]|album|texto|text|desc\w*))\}", l):
            if re.search(r"innerHTML|insertAdjacentHTML|<\w+[^`]*$", l[:m.start()][-400:]):
                nota("texto entra na página sem escapar", arq, i, l[max(0, m.start() - 40):m.end() + 20])
        if re.search(r"parseInt\([^,()]+\)", l):
            nota("parseInt sem a base", arq, i, l)
        if re.search(r"[^=!<>]==[^=]\s*(NaN)", l):
            nota("comparação com NaN nunca é verdadeira", arq, i, l)
    if arq.endswith((".js", ".mjs")) and shutil.which("node"):
        r = subprocess.run(["node", "--check", os.path.join(RAIZ, arq)], capture_output=True, text=True, timeout=60)
        if r.returncode:
            nota("NÃO COMPILA", arq, 0, r.stderr.strip().split("\n")[-1])


def java(arq, txt):
    for i, l in enumerate(txt.split("\n"), 1):
        if re.search(r"catch\s*\([^)]*\)\s*\{\s*\}", l):
            nota("erro engolido sem deixar rastro", arq, i, l)
        if re.search(r'==\s*"|"\s*==', l):
            nota("texto comparado com == (em Java, usar equals)", arq, i, l)
        if re.search(r"new File(In|Out)putStream\(", l) and "try (" not in l:
            nota("arquivo aberto sem fechamento garantido", arq, i, l)


def fora(cmd, tipo):
    if not shutil.which(cmd[0]):
        return
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    except subprocess.TimeoutExpired:
        return
    for l in r.stdout.splitlines():
        m = re.match(r"(.+?):(\d+):(?:\d+:)?\s*(.+)", l)
        x = re.search(r"[Uu]ndefined name [`'\"](\w+)", m[3]) if m else None
        if m and not re.search(r"imported but unused|unused-import|unable to detect", m[3]) and not (x and x[1] in conhecidos):
            nota(tipo, os.path.relpath(m[1], RAIZ), int(m[2]), m[3])


if len(sys.argv) < 2 or sys.argv[1] in ("-h", "--help"):
    sys.exit(__doc__)
RAIZ = os.path.abspath(sys.argv[1])
SO = {os.path.normpath(x) for x in sys.argv[sys.argv.index("--so") + 1:]} if "--so" in sys.argv else None
n, py = 0, []
for r, ds, fs in os.walk(RAIZ):
    ds[:] = sorted(d for d in ds if d not in PULA)
    for f in sorted(fs):
        rel = os.path.relpath(os.path.join(r, f), RAIZ)
        if SO and rel not in SO and f not in SO or f.endswith(".min.js"):
            continue
        faz = python if f.endswith((".py", ".pyw")) else tela if f.endswith(TELA) else java if f.endswith((".java", ".kt")) else None
        if not faz:
            continue
        with open(os.path.join(r, f), encoding="utf-8", errors="replace") as g:
            faz(rel, g.read())
        n += 1
        if faz is python:
            py.append(os.path.join(r, f))
if py:
    fora([shutil.which("ruff") or "ruff", "check", "--isolated", "--no-cache", "--output-format", "concise", "--select", "F632,F811,F821,F823,B006,B023,B909,PLE", *py], "análise do ruff")
    if not shutil.which("ruff"):
        fora(["pyflakes", *py], "análise do pyflakes")
print(f"{n} arquivos olhados em {RAIZ}\nCada linha é um lugar para olhar, não um defeito. Abra, leia em volta e decida.\n")
for tipo, v in sorted(achados.items(), key=lambda x: (x[0] != "NÃO COMPILA", len(x[1]))):
    print(f"== {tipo}: {len(v)}")
    for a, l, t in v[:40]:
        print(f"   {a}:{l}  {t}")
    if len(v) > 40:
        print(f"   e mais {len(v) - 40}. Use --so para ver um arquivo por vez.")
    print()
