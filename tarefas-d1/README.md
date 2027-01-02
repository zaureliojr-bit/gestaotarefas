# Drogalink Tarefas

Módulo online de tarefas da Drogaria Mais Barato. O navegador consulta o Worker,
que usa um binding D1 e verifica a sessão do Cloudflare Access a cada chamada de
API. A senha compartilhada do painel de pedidos segue no fluxo de pedidos.

| Perfil | Acesso no módulo |
|---|---|
| `office` | Cadastra unidades, funcionários e departamentos, administra tarefas, rotinas e backup da rede. É o único perfil com acesso aos dados de RH (CPF, admissão, salário e históricos) |
| `network_manager` | Acompanha e atualiza o status e os checklists de todas as unidades e consulta o cadastro básico dos funcionários de todas as lojas, sem dados de RH. A gestão de acessos é reservada ao Escritório. |
| `manager` | Acompanha e atualiza o status e os checklists da unidade autorizada. Cadastra e edita os dados básicos dos funcionários da própria unidade, sem alterar unidade nem cargo e sem ver dados de RH |
| `employee` | Atualiza o status e os checklists das tarefas atribuídas a si na unidade autorizada |

O cadastro de funcionário liga a tarefa ao e-mail do login. O perfil no cadastro
descreve o funcionário. Para gerenciar a autorização do aplicativo, entre como
Escritório e abra **Usuários e acessos**. Use **Novo acesso** para cadastrar
o e-mail e selecione perfil, unidade e situação. Em **Editar**, é possível
alterar essas opções ou desativar o acesso sem excluir o cadastro. A própria
conta fica protegida contra alterações nessa tela.

O novo usuário também precisa estar na política do Cloudflare Access com o
mesmo e-mail. Use contas individuais e revogue as duas concessões quando
alguém deixar a equipe. O primeiro acesso de Escritório ainda é criado no D1.

## Minhas tarefas e tarefas da equipe

A aba **Tarefas** abre em **Minhas tarefas**: as tarefas cujo responsável é o funcionário
com o mesmo e-mail do login. O primeiro filtro troca para **Toda a equipe**, **Não
atribuídas** ou um funcionário específico, com a contagem de tarefas abertas de cada um.
Na lista de funcionários do filtro entram só as pessoas com acesso ativo ao portal (em
Usuários e acessos) e quem ainda tem tarefas abertas.
O filtro só muda o que aparece na tela; quem pode ver e alterar cada tarefa continua igual.
Se a conta não estiver ligada a um funcionário, a lista explica como ligar.

## Funcionários excluídos

Excluir um funcionário não apaga o cadastro: ele vai para **Funcionários → Situação →
Excluídos**, visível só para o Escritório, com a data e quem excluiu. O botão **Restaurar**
devolve o cadastro com o mesmo código e os mesmos dados. A lista é mantida pelo servidor
(`removedPeople` em `tarefas_rede`), então nenhuma tela consegue apagar alguém de vez, e
um funcionário novo nunca recebe o código de um excluído. O histórico de RH do excluído
fica guardado e volta com ele. Continua valendo: quem tem tarefas precisa tê-las
reatribuídas antes, e quem tem pagamentos não é excluído (use a situação Desligado).

## Dados de RH

Abra **Funcionários → RH** com uma conta de Escritório para informar CPF e data
de admissão e registrar o histórico de salário, cargo e unidade. Cada lançamento
tem data de início e motivo. O histórico só aceita inclusões: o banco bloqueia
alteração e exclusão. Para corrigir, registre um novo lançamento marcado como
correção. O valor vigente é o lançamento com a data de início mais recente até
hoje. Reajustes de salário podem ser programados com data futura. Mudanças de
cargo e unidade são registradas na data em que acontecem.

Quando o Escritório muda a unidade ou o cargo pelo cadastro do funcionário, a
mudança também entra no histórico, com a data do dia. Se a pessoa ainda não
tinha histórico, o valor anterior é guardado como "valor anterior ao histórico".
Excluir um funcionário com dados de RH mantém o histórico, que volta se ele for restaurado.
Para quem saiu da empresa, use a situação Desligado.

CPF, salário e históricos ficam em tabelas próprias (`tarefas_rh_*`) e não são
enviados com os dados gerais do painel. A regra de unidade é aplicada no
servidor: o gestor só recebe e grava funcionários da própria unidade.

Antes de publicar esta versão, aplique a migração `0007_rh_funcionarios.sql` com
`npx wrangler d1 migrations apply DB --remote`. Se o Worker usa o Turso
(variável `DATABASE_BACKEND=turso`), o comando do Wrangler não alcança esse banco:
execute o conteúdo do arquivo no console SQL do Turso.

O valor de salário serve ao controle gerencial e não substitui a folha oficial.

### Importar a planilha de controle

**Funcionários → Importar funcionários** aceita também o arquivo completo
(`formato: drogalink-rh-1`), com `dataReferencia`, `unidades` (nome, CNPJ e
endereço) e `funcionarios` (nome, unidade, cargo, e-mail, CPF, admissão e
`salarioCentavos`). Os dados de RH só são aceitos para o Escritório. Antes de gravar,
a janela mostra uma prévia com os funcionários que seriam criados como novos.
Confira essa lista: um nome diferente do cadastro sem e-mail igual gera
um cadastro duplicado. O salário entra no histórico com a data de referência
da planilha e não é repetido quando o mesmo arquivo é importado de novo.
Campos vazios não apagam dados já gravados.

## Pagamentos com recibo

**Pagamentos** (somente Escritório) substitui a planilha de mala direta de recibos.
Em **Novo lote de recibos**, informe a data, o "referente a" do lote e o valor de
cada funcionário. A lista mostra os funcionários ativos; marque a opção para incluir
férias, afastados e desligados. Quem fica sem valor não gera recibo, e cada linha pode
ter um "referente a" próprio. **Imprimir recibos** grava o rascunho e abre a
impressão com 3 recibos por folha A4, com o valor por extenso. Para gerar PDF,
escolha "Salvar como PDF" no diálogo de impressão. Com uma unidade escolhida no
filtro, só os recibos dela são impressos.

O recibo usa a razão social, o CNPJ, o endereço e a cidade da unidade (em
**Unidades**) e o nome e o CPF do funcionário (do RH). Esses dados são copiados para o
lote ao gravar: mudanças posteriores no cadastro não alteram um recibo já pago.
Enquanto o lote é rascunho, ele pode ser alterado e excluído. **Marcar como pago**
fecha o lote: o banco bloqueia alteração e exclusão, e ele só pode ser reimpresso.
Os pagamentos aparecem no histórico de cada funcionário, em **Funcionários → RH**,
e o total pago por mês e unidade aparece na página de Pagamentos. Funcionários com
pagamentos não podem ser excluídos do cadastro.

Antes de publicar esta versão, aplique a migração `0008_pagamentos.sql`, da mesma
forma que a `0007` (no Turso, execute cada instrução do arquivo no console SQL).

### Recibos assinados

Quando os recibos voltam assinados, abra o lote pago e use **Anexar assinado** em cada
recibo. No celular, o botão permite tirar a foto na hora. A foto é reduzida e convertida
para JPEG antes do envio; PDF é aceito com até 1 MB. O lote mostra quantos recibos já
foram anexados, e o histórico de pagamentos do funcionário, no RH, ganha o botão **Ver**.
**Trocar** envia um arquivo novo para o mesmo recibo: o anterior fica guardado como
substituído, porque o banco não permite alterar nem excluir um recibo assinado.
Só o Escritório anexa e abre esses arquivos, e só em lotes marcados como pagos.

Aplique antes a migração `0009_pagamentos_assinados.sql` (no Turso, uma instrução por
vez). Sem ela, os pagamentos continuam funcionando e o envio avisa que falta a migração.

## Documentos das lojas

**Documentos das lojas** guarda alvarás, licenças, AVCB, cartão CNPJ, contratos e outros
documentos de cada unidade, em PDF, JPG ou PNG de até 4 MB (imagens maiores são reduzidas
no navegador). O botão **Documentos** no cartão de cada unidade, em Unidades, abre a lista
já filtrada. Cada documento pode ter validade: a lista marca os vencidos e os que vencem em
até 30 dias, e mostra um aviso no topo.

| Perfil | Vê | Envia e edita | Arquiva |
| --- | --- | --- | --- |
| Escritório | Todas as unidades, inclusive arquivados | Todas as unidades | Sim |
| Gestor de rede | Todas as unidades | Não | Não |
| Gestor de unidade | A própria unidade | A própria unidade | Não |
| Colaborador | A própria unidade, exceto os restritos à gestão | Não | Não |

**Nova versão** envia o documento renovado e arquiva o anterior, que continua disponível
para o Escritório em "Mostrar arquivados e versões anteriores". O banco não permite excluir
documentos nem alterar o arquivo enviado. O arquivo é gravado em partes de cerca de 512 KB
(tabela `tarefas_documentos_partes`), e a lista não carrega o conteúdo.

Aplique antes a migração `0010_documentos_unidades.sql` (no Turso, uma instrução por vez).

## Notificações do Chat geral

No Chat geral, o botão **Ativar notificações** liga o aviso de mensagem nova no aparelho
(PC ou celular). Cada pessoa ativa uma vez em cada aparelho; o mesmo botão desativa. Quem
envia não é avisado, e várias mensagens seguidas viram uma só notificação com a contagem.
Tocar na notificação abre o chat.

- **Android e PC (Chrome, Edge, Firefox):** funciona com o navegador aberto ou o app instalado.
- **iPhone (iOS 16.4 ou mais novo):** só com o Tarefas adicionado à Tela de Início
  (Safari → Compartilhar → Adicionar à Tela de Início), aberto pelo ícone.

As notificações usam Web Push com chaves VAPID que o próprio sistema cria no primeiro uso e
guarda em `tarefas_push_chave`; não há segredo para configurar. Os aparelhos ficam em
`tarefas_push` e são removidos quando o serviço de push informa que deixaram de existir.
Pessoas com acesso desativado não recebem. Cada mensagem avisa no máximo 40 aparelhos, e só
são aceitos endereços dos serviços de push do Google, Mozilla, Apple e Microsoft.

Aplique antes a migração `0011_notificacoes_push.sql` (no Turso, uma instrução por vez).

## Validação local

Use Node.js 24 e execute `node teste.mjs`, `node teste-rh.mjs`, `node teste-pagamentos.mjs`, `node teste-documentos.mjs`, `node teste-push.mjs` e `node teste-excluidos.mjs` nesta pasta. O teste usa SQLite em
memória, chaves de teste e requisições HTTP ao Worker. Nenhum dado real é usado.

## Publicar para o piloto

1. No Zero Trust, configure uma aplicação Access do tipo **Self-hosted** para o
   hostname exclusivo do módulo, por exemplo `tarefas.drogalink.com.br`. Inclua
   apenas os e-mails autorizados na política Allow e configure o login por
   código enviado ao e-mail. Copie o domínio da equipe Access e o AUD da
   aplicação. [Configurar a aplicação Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
2. Preencha `ACCESS_TEAM_URL` e `ACCESS_AUD` no Wrangler. Use o URL
   `https://<equipe>.cloudflareaccess.com` sem barra final. Configure
   `database_name` e `database_id` para o D1 escolhido no painel. A migração
   cria apenas tabelas prefixadas com `tarefas_` e tem uma tabela de controle
   separada. Use um D1 de teste para a primeira validação com contas reais.
3. Com a CLI autenticada na conta Cloudflare, execute nesta pasta
   `npx wrangler d1 migrations apply DB --remote`. No D1, conceda acesso
   ao e-mail inicial do escritório com a instrução abaixo, substituindo o
   exemplo. Para cada gestor ou colaborador, use `manager` ou `employee` e
   o código exibido na tela **Unidades** em vez de `NULL`. As unidades
   iniciais preservam os códigos do painel local para a migração do backup.

   ```sql
   INSERT INTO tarefas_acessos (email, perfil, unidade)
   VALUES ('administrador@example.com', 'office', NULL);
   ```

4. Adicione `"routes": [{ "pattern": "<hostname>", "custom_domain": true }]`
   ao Wrangler e publique com `npx wrangler deploy`. Use o mesmo hostname da
   aplicação Access. O módulo tem endereço próprio. O menu do painel de pedidos
   pode receber o link depois da validação em ambiente publicado.
5. Entre em três sessões, uma por perfil. Verifique que a loja recebe a tarefa
   criada pelo escritório, que o escritório vê a conclusão e que a conta de
   outra unidade não tem acesso à tarefa. Use o botão **Sincronizar** para
   atualizar imediatamente. Em uma aba visível, a consulta automática ocorre
   a cada 15 segundos, exceto durante uma edição.

## Cadastrar unidades

Entre como escritório e abra **Unidades → Nova unidade**. Escolha **Loja**
para habilitar a rotina de fechamento diário ou **Administrativa** para
setores como o escritório. A unidade aparece nos filtros e no formulário
de tarefa após salvar. É possível editar o nome mantendo o código e os
vínculos existentes. A concessão de acesso por e-mail continua no D1 e no
Cloudflare Access.

Se a migração inicial já foi aplicada, execute novamente
`npx wrangler d1 migrations apply DB --remote` antes de publicar esta versão.
A migração de unidades mantém as permissões já cadastradas.

## Migrar os dados locais

No painel antigo, exporte o JSON. No novo, abra **Importar backup** com uma conta
do escritório. A importação está disponível enquanto os cadastros e tarefas
estiverem vazios. Confira os e-mails e atribua unidade às tarefas antigas que
ainda estão em **Sem unidade**. O arquivo exportado pode conter registros de
exemplo se vier de uma instalação que ainda não foi configurada.

## Escopo do piloto

Os dados da rede são gravados juntos em um registro D1 limitado a 512 KiB.
Cada gravação compara a revisão para evitar sobrescrever outra edição. Em caso
de conflito, feche o formulário, sincronize, confira a alteração e repita.
A geração do fechamento diário ocorre na primeira consulta ou gravação que
processar o dia, usando o fuso de São Paulo. O módulo precisa de conexão para
operar e não mantém dados da equipe no armazenamento local do navegador.

## Instalar o aplicativo

Abra o endereço publicado em um navegador comum e entre com sua conta.
No Chrome ou Edge compatível, use **Instalar aplicativo** no menu do Drogalink
ou a opção de instalação do navegador. No iPhone ou iPad, use o Safari e
toque em **Compartilhar → Adicionar à Tela de Início**.

O aplicativo precisa de internet para entrar e trabalhar com as tarefas.
Depois de uma visita online, se o dispositivo estiver sem conexão, o ícone
abre uma tela com **Tentar novamente**. O service worker guarda somente
essa tela no cache. A API, as tarefas e os dados de login seguem online.

## Migrar para login interno

1. Em homologação, use um D1 separado com contas de teste e valide a ativação,
   o login e a atualização de tarefas. Configure o segredo do Worker
   `AUTH_PASSWORD_PEPPER` com 32 bytes aleatórios em hexadecimal (64 caracteres).
   Guarde o valor com segurança, pois alterá-lo exige redefinir as senhas.
   Confirme que a derivação de senha
   funciona dentro do limite de CPU do plano do Worker.
2. Em produção, configure um segredo `AUTH_PASSWORD_PEPPER` exclusivo e aplique as migrações pendentes a partir de `tarefas-d1` com
   `npx wrangler d1 migrations apply DB --remote` antes do deploy. Publique
   inicialmente com a política do Cloudflare Access ativa e sem `AUTH_MODE`.
3. Em **Usuários e acessos**, use **Gerar link de senha** para uma conta
   ativa de Escritório e outra de Gestor de rede. Entregue os links
   individualmente. Cada link expira em uma hora e é de uso único.
   Ao definir a senha pelo link, o usuário já pode testá-la pelo formulário
   de login. A redefinição invalida as sessões anteriores.
4. Depois de validar as duas contas, configure `AUTH_MODE=internal` no Worker
   e publique. Esse modo exige sessão do Drogalink para todas as rotas
   protegidas. Retire a proteção do Cloudflare Access para o hostname de
   tarefas depois de confirmar que o modo interno está ativo. Mantenha a
   política anterior disponível para recuperação.
5. Teste em janela anônima. Confirme que uma conta sem sessão não acessa a
   API, que Escritório gerencia usuários e que Gestor de rede enxerga todas
   as unidades com a gestão de usuários bloqueada.

Quando alguém esquecer a senha, confirme sua identidade e gere um novo link
em **Usuários e acessos**. O painel exibe o link para entrega individual.
Desativar um acesso invalida a sessão e qualquer link pendente.

Para reverter, reative a proteção do Cloudflare Access antes de retirar
`AUTH_MODE=internal`. Os perfis continuam na mesma tabela do D1.
