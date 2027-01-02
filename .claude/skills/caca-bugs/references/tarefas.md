# Guia do Drogalink Tarefas para quem caça bugs

O Drogalink Tarefas é o sistema interno da rede de farmácias. Nele ficam as tarefas, as unidades,
os funcionários e o RH, os pagamentos com recibo, os documentos das lojas, as escalas, o chat e as notas.
Ele roda num Cloudflare Worker (`tarefas-d1/worker.mjs`), e a tela é um aplicativo em JavaScript puro
(`tarefas-d1/public/`). Em produção, o banco é o Turso, com a cota de leituras apertada.

## Índice
1. Como o código está dividido
2. O que nunca pode quebrar (gravidade máxima)
3. Privacidade
4. Onde os defeitos costumam morar
5. O que parece defeito e não é
6. Como testar

## 1. Como o código está dividido

| Arquivo | O que é |
|---|---|
| `worker.mjs` | Rotas da API, login, permissões por perfil, `snapshot`, `writeState` e o chat. |
| `database.mjs` | Adaptador: D1 por padrão; Turso por HTTP com `DATABASE_BACKEND=turso`. |
| `auth.mjs` | Login interno, sessões, senhas e limite de tentativas. |
| `rh.mjs` | Cadastro de funcionários pelo gestor, RH (CPF, admissão e históricos) e importação da planilha. |
| `pagamentos.mjs` | Lotes de recibos, marcação como pago e recibos assinados. |
| `documentos.mjs` | Documentos das lojas, gravados em partes. |
| `push.mjs` | Notificações push do chat (VAPID e criptografia `aes128gcm`). |
| `public/model.mjs` | `normalize` (validação de todo o JSON da rede), `nextId`, `personId`, extenso e importação. É usado pelo servidor e pela tela. |
| `public/app.js` | A tela inteira, menos as escalas (`schedule-ui.mjs`, `schedule.mjs`). |
| `public/service-worker.js` | Página offline, push e clique na notificação. |
| `migrations/NNNN_*.sql` | O esquema. Em produção, o dono aplica cada uma à mão no Turso, uma instrução por vez. |

- Os dados da rede (unidades, departamentos, pessoas, tarefas, escalas e `removedPeople`) são **um único JSON** em `tarefas_rede`, gravado com trava de revisão (`revisao`). Os dados sensíveis ou grandes ficam em tabelas próprias: RH, pagamentos, documentos, chat, notas, acessos e push.
- Os perfis são `office` (Escritório, tudo), `network_manager` (vê todas as unidades), `manager` (a própria unidade) e `employee` (só as próprias tarefas). `networkAccess(role)` e `unitScope(viewer)` decidem o alcance. **A permissão vale no servidor**: a tela só esconde botões.

## 2. O que nunca pode quebrar

Qualquer caminho do código que chegue a um destes resultados é **Grave**:

- **Perder dado da rede.** Uma gravação que não confere a `revisao`, ou uma que troca o JSON inteiro por um menor sem querer. Unidade não pode ser apagada, e o código e o tipo dela precisam ser preservados.
- **Funcionário sumir de vez.** Quem sai de `people` vai para `removedPeople`, e é o servidor que mantém essa lista (`removedPeople` em `worker.mjs`). Um código novo não pode reaproveitar o de um excluído (`personId`). Quem tem histórico de RH ou pagamentos não pode ser excluído (`assertRemovable`).
- **Apagar ou alterar o que é só acréscimo.** Os históricos de RH, os lotes pagos, os recibos assinados e as partes de documentos são protegidos por gatilhos (`RAISE(ABORT, ...)`). Nenhum código pode depender de UPDATE ou DELETE nessas tabelas.
- **Gravação pela metade.** O adaptador do Turso **não tem transação nem `batch`**: cada `prepare().run()` é uma ida separada ao banco. Gravação em várias etapas precisa do padrão "linha incompleta que não aparece" (veja `completo` em `documentos.mjs`) ou precisa ser uma instrução só.
- **Vazamento entre perfis.** Colaborador vendo a tarefa de outro, gestor vendo outra loja, qualquer perfil que não seja o Escritório vendo pagamentos, RH, excluídos ou documento restrito. Isso inclui o `snapshot`, as rotas de arquivo e as listas.
- **Arquivo de fora executando na página.** Todo upload confere os bytes iniciais, e a resposta leva `nosniff`. Imagem é servida com `CSP sandbox`.
- **Estourar a cota do Turso.** Uma consulta que varre tabela grande a cada tela, ou um laço que consulta uma vez por linha. Leitura nova precisa usar índice.
- **Texto de fora entrando na página sem `esc()`.**

## 3. Privacidade

Os dados são reais: CPF, salário, e-mail e documentos das lojas. Nunca teste contra o banco de produção (o Turso `drogalink-tarefas-migrado`), porque cada consulta gasta a cota. Use dados fictícios. No relatório, não copie CPF, salário, e-mail nem o conteúdo das mensagens: diga só o arquivo e a linha.

## 4. Onde os defeitos costumam morar

- **Migração que não foi aplicada.** Cada tabela nova precisa de uma mensagem 503 no tratamento de erro do `worker.mjs` ("Aplique a migração NNNN"). Quem lê dados de uma tabela opcional deve tolerar que ela ainda não exista, como em `personPayments` e `notifyChat`.
- **Tela com dado velho.** O `select` é refeito, perde a escolha e volta ao padrão (veja `fillTaskPersonFilter`). Uma lista carregada depois não faz a tela se refazer (foi o caso do filtro de acesso ao portal).
- **`data` do Escritório e dos outros perfis.** O `snapshot` de quem não é Escritório monta um objeto novo sem alguns campos (`removedPeople`, rotinas de caixa). Código de tela que lê esses campos precisa aceitar `undefined`.
- **Comparação de e-mail.** Sempre com `trim().toLowerCase()`, dos dois lados. No SQL, com `COLLATE NOCASE`.
- **Data.** `localDay()` é o dia em São Paulo. `Date.now()` é UTC em milissegundos. Validade e vencimento comparam dia com dia.
- **Dinheiro.** Sempre em centavos inteiros (`total_centavos`). Valor por extenso com `amountInWords`.
- **Tamanho de corpo.** `body(request, maxBytes)` tem por padrão o limite do JSON da rede (`MAX_BYTES`). Rota que recebe arquivo precisa passar o limite dela.
- **Duas abas abertas.** Salvar com a revisão velha precisa dar 409 e pedir para sincronizar, nunca sobrescrever.
- **Tema escuro.** Estilo novo com cor fixa costuma falhar no `[data-theme="dark"]`.
- **Celular (até 700 px).** Grade de filtros e tabelas largas. Coluna de grade com `minmax(0, 1fr)`.

## 5. O que parece defeito e não é

- `catch {}` em `localStorage` (no aviso de mensagens do chat) e no `event.data?.json()` do service worker: é de propósito. Navegador em modo privado e push sem corpo não podem quebrar a tela.
- `catch {}` em `closeChatNotifications`: fechar notificação é melhor esforço.
- "Texto entra na página sem escapar" em `schedule-ui.mjs` com `${name}` de `weekNames`: são os nomes fixos dos dias da semana, não vêm de fora.
- O `snapshot` do Escritório devolve `data` inteiro sem filtro: o Escritório vê tudo mesmo.
- `completo = 0` em `tarefas_documentos`: é o envio interrompido, que fica escondido de propósito.
- O Turso sem `batch`: é limitação do adaptador. A saída é o padrão descrito acima, não "trocar por transação".

## 6. Como testar

Na raiz do repositório:

```bash
node --test tarefas-d1/database.test.mjs
for t in teste teste-rh teste-pagamentos teste-documentos teste-push teste-excluidos; do node tarefas-d1/$t.mjs; done
```

- Os testes usam SQLite em memória (`node:sqlite`), com todas as migrações aplicadas. O modelo para um teste novo é o começo de `teste-documentos.mjs`: as contas por perfil, o login simulado e a função `call(quem, rota, método, corpo)`.
- Para ver a tela, suba localmente um servidor que chame `worker.fetch` com o banco em memória, sirva `public/` como `ASSETS` e simule o login como nos testes (o token do Access). Depois, abra no Chromium com Playwright, com dados fictícios, e confira se há erros de JavaScript (`pageerror`).
- Teste novo entra no `.github/workflows/tarefas-tests.yml`.
- Um conserto pronto mexe só no necessário, roda todos os testes e é explicado em português simples, sem jargão.
