#!/usr/bin/env python3
"""Lista de tarefas do caça-bugs: o que foi pedido, o que foi prometido e a prova de cada coisa.

  python tarefas.py abre TAREFAS.md --pedidos CHECKLIST.md 891 893 896     abre (ou completa) a lista com esses pedidos
  python tarefas.py confere TAREFAS.md [--codigo PASTA] [--provas PASTA]   confere, e sai com erro se algo ficou aberto
                            [--pedidos CHECKLIST.md [--versao v108]]       e cruza com a lista de pedidos da pessoa

Só escreve na lista de tarefas, e só no "abre". Nunca mexe no código nem na lista de pedidos.
"""
import argparse
import os
import re
import sys

PEDIDO = re.compile(r"^\s*[-*] \[(.)\]\s*\**\s*(\d+)\s*\.\s*(.*)$")
TITULO = re.compile(r"^##\s+(\d+)\.\s*(.*)$")
ITEM = re.compile(r"^- \[(.)\]\s*(.*)$")
CAMPO = re.compile(r"^\s+- (onde|caminho|prova|motivo|aceite):\s*(.*)$", re.I)
ESTADO = {" ": "aberta", "x": "feita", "X": "feita", "/": "pela metade", "-": "adiada", "!": "diferente do pedido"}
FRACA = re.compile(r"^(ok|feito|testado|testei|conferido|funciona|funcionando|sim|li o c[oó]digo|visto|passou)\W*$", re.I)
PULA = {".git", "node_modules", "__pycache__", "versoes_anteriores", "backups", "cache"}


def le(p):
    with open(p, encoding="utf-8", errors="replace") as f:
        return f.read()


def pedidos(txt):
    """{número: {marca, texto, detalhes}} de uma lista com linhas "- [ ] 123. pedido"."""
    fora, atual = {}, None
    for l in txt.split("\n"):
        m = PEDIDO.match(l)
        if m:
            atual = fora[int(m[2])] = {"marca": m[1], "texto": m[3].replace("**", "").strip(), "detalhes": []}
        elif atual and re.match(r"^\s+\S", l):
            atual["detalhes"].append(re.sub(r"^\s*[-*]\s*", "", l).replace("**", "").strip())
        elif l.strip():
            atual = None
    return fora


def tarefas(txt):
    """[{n, titulo, itens: [{estado, texto, linha, campos}]}] da lista de tarefas."""
    fora, item = [], None
    for i, l in enumerate(txt.split("\n"), 1):
        m = TITULO.match(l)
        if m:
            fora.append({"n": int(m[1]), "titulo": m[2], "linha": i, "itens": []})
            item = None
            continue
        if re.match(r"^##?\s", l):
            item = None
            continue
        m = ITEM.match(l)
        if m and fora:
            item = {"marca": m[1], "texto": m[2], "linha": i, "campos": {}}
            fora[-1]["itens"].append(item)
            continue
        m = CAMPO.match(l)
        if m and item:
            item["campos"].setdefault(m[1].lower(), []).append(m[2].strip())
    return fora


def abre(a):
    todos = pedidos(le(a.pedidos))
    velho = le(a.lista) if os.path.exists(a.lista) else f"# {os.path.splitext(os.path.basename(a.lista))[0]}\n"
    ja = {t["n"] for t in tarefas(velho)}
    novo, falta = [], []
    for n in a.numeros:
        if n in ja:
            continue
        if n not in todos:
            falta.append(n)
            continue
        p = todos[n]
        novo.append("\n".join([f"## {n}. {p['texto'][:90]}", "", *[f"> {x}" for x in [p["texto"], *p["detalhes"]]], "",
                               "- [ ] (quebre o pedido em promessas, uma por linha)", ""]))
    if novo:
        with open(a.lista + ".novo", "w", encoding="utf-8") as f:
            f.write(velho.rstrip("\n") + "\n\n" + "\n".join(novo))
        os.replace(a.lista + ".novo", a.lista)
    print(f"{len(novo)} pedidos abertos em {a.lista}; {len(ja & set(a.numeros))} já estavam lá.")
    if falta:
        sys.exit(f"Não achei na lista de pedidos: {', '.join(map(str, falta))}")


def acha(raiz, rel):
    """O caminho de verdade de 'rel' dentro de 'raiz': direto ou, se for só o nome, procurando."""
    p = os.path.join(raiz, rel)
    if os.path.isfile(p):
        return [p]
    fora = []
    for r, ds, fs in os.walk(raiz):
        ds[:] = [d for d in ds if d not in PULA]
        fora += [os.path.join(r, f) for f in fs if os.path.relpath(os.path.join(r, f), raiz).replace("\\", "/").endswith("/" + rel) or f == rel]
    return fora


def confere(a):
    lista = tarefas(le(a.lista))
    erros, avisos, conta = [], [], {}
    liso = lambda s: re.sub(r"\s+", " ", s)
    for t in lista:
        quem = f"{t['n']}"
        if not t["itens"]:
            erros.append(f"{quem}: nenhuma promessa escrita (linha {t['linha']})")
        for i in t["itens"]:
            e = ESTADO.get(i["marca"])
            onde = f"{quem}, linha {i['linha']}: {i['texto'][:80]}"
            conta[e or "?"] = conta.get(e or "?", 0) + 1
            c = i["campos"]
            if i["texto"].startswith("(quebre"):
                erros.append(f"{quem}: o pedido não foi quebrado em promessas")
                continue
            if e is None:
                erros.append(f"{onde} -> marca desconhecida [{i['marca']}]")
            elif e in ("aberta", "pela metade"):
                erros.append(f"{onde} -> {e}" + (f" ({c['motivo'][0]})" if c.get("motivo") else ""))
            elif e in ("adiada", "diferente do pedido"):
                if not c.get("motivo"):
                    erros.append(f"{onde} -> {e} sem motivo")
                if not c.get("aceite"):
                    erros.append(f"{onde} -> {e} sem o aceite da pessoa")
            else:
                if not c.get("onde"):
                    erros.append(f"{onde} -> feita, mas sem dizer onde está no código")
                if not c.get("prova"):
                    erros.append(f"{onde} -> feita, mas sem prova")
                for p in c.get("prova", []):
                    if FRACA.match(p):
                        erros.append(f"{onde} -> \"{p}\" não é prova: diga o teste, a foto ou o resultado")
                    for f in re.findall(r"`([^`]+\.(?:png|jpg|txt|log|json|md))`", p) if a.provas else []:
                        if not acha(a.provas, f):
                            erros.append(f"{onde} -> a prova {f} não existe")
                if not c.get("caminho"):
                    avisos.append(f"{onde} -> sem o caminho que a pessoa faz para chegar lá")
            for o in c.get("onde", []) if a.codigo else []:
                arq, _, trecho = o.partition(" :: ")
                arq, trecho = arq.strip().strip("`"), trecho.strip().strip("`")
                achados = acha(a.codigo, arq)
                if not achados:
                    erros.append(f"{onde} -> o arquivo {arq} não existe no código")
                elif not trecho:
                    avisos.append(f"{onde} -> {arq} sem o trecho (use: arquivo :: trecho)")
                elif not any(liso(trecho) in liso(le(f)) for f in achados):
                    erros.append(f"{onde} -> o trecho \"{trecho[:60]}\" não está em {arq}")
    if a.pedidos:
        todos, aqui = pedidos(le(a.pedidos)), {t["n"] for t in lista}
        for n in sorted(aqui - set(todos)):
            avisos.append(f"{n}: está nas tarefas e não está na lista de pedidos")
        if a.versao:
            v = re.compile(re.escape(a.versao) + r"(?!\d)", re.I)
            for n, p in sorted(todos.items()):
                if n not in aqui and v.search(p["texto"] + " " + " ".join(p["detalhes"])):
                    (erros if p["marca"] == " " else avisos).append(f"{n}: {'aberto para' if p['marca'] == ' ' else 'cita'} a {a.versao} e não está nas tarefas: {p['texto'][:80]}")
        for t in lista:
            if t["n"] in todos and todos[t["n"]]["marca"] in "xX" and any(i["marca"] not in "xX" for i in t["itens"]):
                erros.append(f"{t['n']}: marcado como pronto na lista de pedidos, mas tem promessa que não está feita")
    print(f"{len(lista)} pedidos, {sum(conta.values())} promessas: " + ", ".join(f"{v} {k}" for k, v in sorted(conta.items())))
    for nome, v in (("NÃO FECHA", erros), ("Olhar", avisos)):
        if v:
            print(f"\n== {nome}: {len(v)}")
            print("\n".join("   " + x for x in v))
    if not lista:
        sys.exit("\nA lista está vazia: nada foi conferido.")
    if erros:
        sys.exit("\nNão está pronto para entregar.")
    print("\nA papelada fecha. Falta a parte que só quem lê e testa faz: conferir se cada prova prova mesmo.")


p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
s = p.add_subparsers(dest="o_que", required=True)
x = s.add_parser("abre")
x.add_argument("lista")
x.add_argument("numeros", nargs="+", type=int)
x.add_argument("--pedidos", required=True)
x.set_defaults(f=abre)
x = s.add_parser("confere")
x.add_argument("lista")
x.add_argument("--codigo")
x.add_argument("--provas")
x.add_argument("--pedidos")
x.add_argument("--versao")
x.set_defaults(f=confere)
if __name__ == "__main__":
    a = p.parse_args()
    a.f(a)
