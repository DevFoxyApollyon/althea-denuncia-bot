# 📋 Changelog

Todas as mudanças relevantes deste projeto serão documentadas neste arquivo.

Este projeto segue o padrão de versionamento semântico (SemVer).

---

## [4.8.0] - 2026-12-16
### ✨ Novidades
- **API da gamemode em Rust (ALTHEA 2.0, etapa 1):** a `althea-api` (projeto separado em `Documents\althea-rs`, pasta irmã do bot) atende `GET /ponte/gm/v1/pedidos` e `POST /ponte/gm/v1/resultados/:id` com o mesmo protocolo gm/v1 (HMAC, relógio, nonce, selos, entrega atômica, devoluções, TIMEOUT com espera, reenvio segurado, bloqueio de IP), no mesmo banco. A include da gamemode não muda.
- **Repasse no Node, desligado por padrão:** com `PONTE_GM_RUST_URL` e `PONTE_GM_RUST_SEGREDO`, o Node repassa `/ponte/gm/v1/*` para o Rust com o corpo exato e o IP do cliente; `PONTE_GM_RUST_CONEXOES` limita a algumas conexões, para começar por uma gamemode só. Se o Rust não responder, o Node atende como antes.
- **Eventos do Rust para o Node:** o Rust grava em `ponteeventosgm` (some em 7 dias) o que depende do Discord e do site; o worker `services/ponteSamp/eventosGm.js` (a cada 2 s, só com o repasse ligado) faz o embed "entregue", o registro de aplicada, o Ao vivo, o fechamento da punição, a troca de ban, a consulta, os avisos e os alertas. Evento repetido não registra em dobro; falha tenta até 5 vezes.
- **Projeto Rust separado:** o ALTHEA 2.0 mora em `Documents\althea-rs`, com git, CI, `.env` e zip próprios (`scripts\pacote.ps1` gera `althea-rs-squarecloud.zip`, app próprio na Square Cloud com subdomínio `althea-api-rs`). `MAPA.md` lá diz para onde vai cada parte do bot (comandos, botões, site, ponte, jobs, banco) e o que já está em Rust. O `.env` do bot ganhou `PONTE_GM_RUST_SEGREDO`, o mesmo do projeto Rust.
- Avisos no Discord de um resultado (Relatório, alertas, console) saem uma vez por evento, mesmo se o worker repetir o evento depois de uma queda.
- Testes de concorrência no Rust: buscas ao mesmo tempo nunca entregam o mesmo pedido; resultados ao mesmo tempo gravam um só.
- Teste de contrato (`test/contratoGmRust.test.js`): o mesmo roteiro contra o Node e contra o Rust, comparando respostas e banco. Roda com `ALTHEA_API_RS` apontando para o binário do projeto Rust; sem ela, fica pulado.
- **ALTHEA 2.0 começou (Fase 3, fundação):** workspace Rust com a base da `althea-api` (Axum): configuração por variáveis de ambiente, logs com `tracing` (texto ou JSON), erros no mesmo formato JSON da API em Node, `GET /saude`, limite de corpo, prazo por pedido e parada limpa. Auditoria e plano em `docs/` do projeto Rust.

## [4.7.0] - 2026-12-16
### ✨ Novidades
- **Troca de ban mostra o motivo anterior e o novo:** quando a conta já tem ban do bot e o bot desbane e bane de novo, o motivo que vai para o jogo junta os dois (ex.: `RUSH + KOS + CL [DC]`), sem repetir motivo e dentro das 60 letras (não cabendo, saem primeiro as partes mais antigas; o motivo novo fica inteiro). A mensagem do Discord mostra "Motivo antes → agora" e o painel da ponte mostra a troca na lista de bans. A correção de ban somado pelo painel também junta os motivos.
- **Ban permanente troca o motivo:** ban novo permanente numa conta com ban de dias do bot ainda valendo agora desbane e bane permanente com o motivo juntado (antes a gamemode respondia `JA_BANIDO` e ficava o motivo antigo). Conta que já tem ban permanente do bot continua sem troca.
### 🔧 Correções
- Se o desban da troca falhar, o ban sai do jeito antigo com o motivo só dele (não o juntado).

## [4.6.1] - 2026-12-10
### 🔧 Correções
- **Finalização automática com o Discord fora do ar:** quando a rede do servidor cai (ex.: `getaddrinfo EAI_AGAIN discord.com`), o AutoFinalizador tratava o tópico como apagado e finalizava a denúncia sem exportar os anexos e sem avisar o denunciante. Agora só finaliza sem o tópico quando o Discord responde que ele não existe ou que o bot não tem acesso (10003, 50001, 404, 403); queda de rede, 5xx e afins deixam a denúncia para o próximo ciclo.

## [4.6.0] - 2026-12-10
### ✨ Novidades
- **Gamemode lenta deixa de virar incerto à toa:** a include 1.0.3 manda o `ALTHEA_TIMEOUT_GAMEMODE_S` dela em cada busca (`prazo`), e o bot espera esse prazo + 60 s antes de dar o pedido como incerto (sem o prazo, 240 s, como antes). Para a BRASIL ROLEPLAY 3, que aplica depois dos 180 s: `ALTHEA_TIMEOUT_GAMEMODE_S (600)` e `ALTHEA_LOTE (3)`.
- **Reenvio pelo botão consulta a conta antes:** **Tentar novamente** e **Não foi aplicada, reenviar** perguntam à gamemode como a conta está (ban e cadeia com ID). Já punida = fica como aplicada, sem pedido novo; sem a punição = reenvia em nome de quem clicou. Consulta sem resposta = não reenvia; um novo clique reenvia sem consultar.
- **Botão de reenviar travado enquanto a resposta atrasada pode chegar:** 10 min depois da entrega (ou o prazo do bot + 5 min, se for maior). O aviso mostra a hora em que libera; **Foi aplicada** continua livre.
- **Resposta atrasada:** quando a gamemode responde um pedido já incerto, o aviso de incerto dele fecha sozinho ("respondeu depois do prazo") e o log diz que a gamemode está lenta, com o que ajustar.
- Include 1.0.3 (`althea_gamemode_v1.0.3.zip`): manda o `prazo`, avisa no log quando a resposta chega depois do TIMEOUT e não conta resposta atrasada para o `ALERTA` dos 3 TIMEOUTs.

### 🔧 Correções
- O aviso de incerto não diz mais que o problema é o código da gamemode quando ela só está lenta.

## [4.5.0] - 2026-12-10
### ✨ Novidades
- **Consulta antes de reenviar:** quando a gamemode não responde um ban ou cadeia (TIMEOUT ou prazo vencido), o bot espera 2 min por uma resposta atrasada e depois **pergunta à gamemode como a conta está** (pedido `consultar`, o mesmo do `/desbanir` pelo ID). Conta banida (ou presa, na cadeia) = a gamemode aplicou e só não respondeu: fica como aplicada, sem punir de novo. Conta sem a punição = reenvia uma vez. Consulta recusada, com erro ou sem resposta em 5 min = não reenvia; vai para o aviso de pedido incerto, com os botões. Pedido só com nick (sem ID) continua reenviando como antes.
- **Link da denúncia para a gamemode (informativo):** cada pedido que veio de denúncia leva `link` (o link dela no Discord) e `seloLink`, um selo próprio, fora do selo do pedido. A include 1.0.2 ignora os dois; a 1.0.3 entrega o link por `Althea_LinkDoPedido`. O link **não entra no motivo do ban**.
- **Perfil do jogador no site:** novo cartão **No jogo (aplicado pelo bot)** com os avisos separados das punições: avisos dados, avisos tirados pelo `/desbanir`, bans (e permanentes), cadeias, a última consulta da conta no jogo e a lista de cada punição com o seu número de avisos. Ban permanente não conta aviso.
- **Include da gamemode 1.0.3** (`althea_gamemode_v1.0.3.zip`, fora do git): `Althea_LinkDoPedido(dest)`, conferência do selo do link e um `ALERTA` no log no terceiro TIMEOUT seguido, com o que conferir quando `Althea_Concluir` nunca é chamado. O exemplo grava o link na `althea_pedidos`. Ainda não compilada: compilar e testar no servidor de teste antes.

### 🔧 Correções
- Diagnóstico do TIMEOUT só fala em "limite de 60 s" para a include 1.0.0 (a 1.0.1 em diante espera 180 s).

## [4.4.0] - 2026-12-10
### ✨ Novidades
- **Cadastrar motivo direto no Relatório de punições:** punição parada por motivo fora da tabela ganha o botão **📝 Cadastrar motivo**. O formulário já vem com o motivo escrito no aceite (nome, sinônimos, tipo, tempo e avisos). Ao salvar, o motivo entra na tabela de todos os servidores e o que ficou completo vai sozinho para o jogo em nome de quem cadastrou, igual ao `/ponte motivos`. Motivo que já existe não é trocado por aqui.
- Aceite com **"os demais"**, **"o resto"**, **"os outros"** ou **"os restantes"**: o motivo que vem depois vale para quem não foi citado antes (`878 quebra de negociação e os demais DM` → 878 com o primeiro motivo; os outros com DM).

### 🔧 Correções
- Aceite que cita no motivo uma conta que não está entre os acusados (ex.: `678 ...` com acusados 878 e 61): ninguém recebe punição automática. Antes o motivo inteiro ia para todos e, com um motivo permanente no meio, todos levavam ban permanente. O embed avisa qual número não bate e o responsável confere cada jogador no Editar.

## [4.3.1] - 2026-12-10
### 🔧 Correções
- **Reenvio automático segurado quando a gamemode só devolve TIMEOUT:** depois de 3 `TIMEOUT_GAMEMODE` seguidos na mesma gamemode (ela busca o pedido, mas nunca chama `Althea_Concluir`), o bot para de reenviar sozinho. Se a gamemode aplica e só não responde, cada reenvio punia de novo (ban somado e aviso em dobro). Os pedidos ficam incertos e vão para o aviso com os botões **Foi aplicada** e **Não foi aplicada, reenviar**. Os que já esperavam o reenvio também param. O reenvio volta sozinho na primeira resposta que não for TIMEOUT; pausa e limite por hora não contam.
- package.json e README com a versão certa (a 4.3.0 tinha ficado como 4.2.6).

## [4.3.0] - 2026-12-09
### ✨ Novidades
- **Ban com o motivo certo quando a conta já está banida:** se a conta tem um ban do bot ainda valendo, o bot desbane (sem tirar avisos) e bane de novo com os dias que faltavam + os novos e o motivo novo, em vez de pedir para a gamemode somar (que mantinha o motivo antigo). Se o desban falhar, o ban sai como antes, somando. Bans que a staff deu direto no jogo o bot não conhece: nesses, continua somando.
- Painel da ponte, **Bans aplicados**: botões **Corrigir no jogo** e **Corrigir todos da lista** para os bans já somados com o motivo antigo (mesma troca: desbane e bane com os dias que faltam e o motivo certo).
- Painel da ponte, **Pedidos e credenciais** › **Bans aplicados (corrigir motivo)**: os bans das últimas 24 h (até 7 dias) com o motivo certo e o ban anterior do bot na mesma conta, com download em CSV. Serve para corrigir os bans que a gamemode somou mantendo o motivo antigo.
- Pacote da gamemode (exemplo e documentação): com `somar`, o `Gm_Banir` precisa trocar o motivo do ban pelo novo, não só somar os dias.

### 🔧 Correções
- ID do aceite com emoji colado (`🔄1198817`): a conta é lida (antes a punição ficava sem jogador).
- Log sem o aviso do mongoose 9 sobre a opção `new` (trocada por `returnDocument: 'after'`).

## [4.2.5] - 2026-12-09
### 🔧 Correções
- Aviso "gamemode sem buscar pedidos" não sai mais logo depois de o bot ligar (elas ficaram sem buscar porque o bot estava fora): espera 5 min para elas se reconectarem.
- Dependências: mongodb-memory-server 12 (o driver 7.5 dos testes tinha falha crítica; o bot já usava o 7.9.1) e minimatch 11.0.12. `npm audit` zerado.
- Prova do formulário maior que o limite do servidor: o bot não baixa mais o arquivo para o Discord recusar; manda o link no tópico e pede o arquivo ao denunciante.

## [4.2.4] - 2026-12-03
### 🔧 Correções
- Aceite com o motivo de cada conta entre chaves ou colchetes (`{2216309+2008579 rpftw} {2014105 saav+cs}`): cada conta leva o seu motivo. Antes as chaves não eram entendidas, o motivo saía quebrado e a punição precisava ser editada à mão.

## [4.2.3] - 2026-12-01
### ⚡ Desempenho
- ZIP das denúncias (AutoFinalizador e exportação): vídeo, imagem e áudio entram só guardados, sem comprimir de novo. Eles já vêm comprimidos; comprimir gastava muita CPU (picos de 70%) e quase não diminuía o arquivo.

## [4.2.2] - 2026-12-01
### 🔧 Correções
- Reinício pelo painel da hospedagem não aparece mais como queda: ao receber o sinal de desligar, o bot marca a saída num arquivo na hora, antes do banco. A mensagem de queda só fala em memória quando ela estava alta.

## [4.2.1] - 2026-12-01
### 🔧 Estabilidade
- Exportação manual (botão Finalizar): anexos e partes do ZIP no disco (pasta temporária apagada no fim), não mais até 300 MB na memória. Era o último ponto que podia derrubar o bot por memória.

## [4.2.0] - 2026-11-30
### ✨ Novidades
- **Ao vivo** (site, staff): cada punição que a gamemode aplica aparece na hora, como "Antho 1039 tomou banimento por SAAV · 3 dias + 1 aviso". Aviso na tela em qualquer página do site e notificação do navegador com o site em segundo plano (dá para desligar).
- Painel da ponte, **Esperando envio**: o resultado do **Enviar ao jogo** aparece na própria linha (antes, um erro como "motivo fora da tabela" ficava só no topo da página); botão **Salvar e enviar ao jogo** no Corrigir; a lista se atualiza sozinha a cada 15 s.
- Tabela de motivos salva (site ou Discord): a punição que esperava envio só por causa do motivo é corrigida e vai direto para o jogo, em nome de quem salvou.
- Estabilidade: com a memória acima de 2600 MB (o plano tem 3000), o bot reinicia sozinho de forma limpa em vez de ser morto sem aviso.
- Batimento a cada minuto: se o bot cair sem avisar, na volta o log mostra quando foi, a memória e o que ele fazia, e a Saúde do site mostra as quedas da semana.
- Espelho dos tópicos: anexo acima de 25 MB vai como link da mensagem original (não expira), sem baixar e reenviar o vídeo.
- Embed da gamemode: botão **💡 Usar X e enviar** quando o motivo está fora da tabela e há um parecido: troca pelo da tabela e já manda para o jogo.
- Aviso no Log Admin (e para o dono) quando a gamemode fica pausada mais de 15 min, e quando sai da pausa.
- AutoFinalizador: anexos e ZIP no disco (pasta temporária por denúncia), não mais na memória; anexo acima de 50 MB não é baixado e fica como link da mensagem no tópico (não expira).
- Saúde do bot (site): bloco **Jobs do bot**, com a última rodada, a duração, as rodadas puladas e os erros de cada job.

### 🔧 Correções
- AutoFinalizador e exportação: "ZipArchive is not a constructor" na hospedagem. O zip agora sai com o archiver 8 ou com o 7 (`utils/zip.js`).
- Log mais limpo: respostas PAUSADO e JA_BANIDO da gamemode não vão mais para o console (continuam na auditoria); LIMITE_HORA aparece uma vez por pedido; embed da gamemode apagado deixa de gerar "Unknown Message" a cada resposta.
- Downloads de anexos com 60 s de prazo (era 15 s); na exportação manual o prazo agora cancela o download de verdade, e arquivo grande demais pelo cabeçalho nem é baixado.
- Diagnóstico de queda: memória medida a cada 15 s (log ao passar de 1200, 1800 e 2400 MB), aviso de travamento acima de 3 s, linha de saída do processo e o que o bot fazia na hora; relatório do Node em erro fatal (`--report-on-fatalerror`).
- Memória: heap do JavaScript de 2560 para 1536 MB (os vídeos ficam fora do heap e o plano tem 3000 MB no total); anexos por denúncia até 150 MB; com o processo acima de 2000 MB o AutoFinalizador adia o lote; memória alta aparece no log a cada 10 min.
- AutoFinalizador: denúncia que falha espera 30 min, depois 2 h e 6 h antes de tentar de novo (antes tentava a cada 3 min, baixando os mesmos vídeos de novo e de novo).
- Vídeos grandes com a rede da hospedagem limitada: prazo do Discord de 15 s para 60 s (espelho e ZIP do AutoFinalizador); anexo que não copia vai como link no espelho, em vez de sumir.
- Poller de apelidos: o apelido colocado pelo bot de registro nunca era lido (o laço recebia o par da Collection, não a entrada). Agora as contas novas entram pelo registro de auditoria, como era a ideia.

### ⚙️ Por dentro
- Config pelo cache no rank, no AutoFinalizador e no painel; AutoFinalizador no agendador.
- Formulário de punição em `Handlers/statusDenuncia/modalPunicao.js`.
- Testes do aviso de reivindicação, do poller de apelidos, do Ao vivo e do formulário de punição.
- Lint sem avisos; `npm audit` zerado (minimatch 11 por override).

## [4.1.0] - 2026-11-30
Manutenção: dependências na versão nova, código mais organizado e mais testes.

### ✨ Novidades
- Painel da ponte (`/admin`), lista **Esperando envio**: **Corrigir** (motivo com a tabela, tipo, tempo, avisos e o jogador que falta) e **Enviar ao jogo** direto pelo painel. O embed no Relatório de punições é atualizado junto.

### 🔧 Correções
- Links com domínio permitido só no caminho (`golpe.com/?youtube.com`) não passam mais no filtro de strike nem no campo Provas; o bot confere o domínio do link.
- Link de canal de outro servidor pelo `ptb.discord.com` ou `canary.discord.com` agora é recusado nas Provas.
- Download de anexo grande demais no AutoFinalizador para direito (antes, com o fetch nativo, virava erro de timeout).

### ⚙️ Por dentro
- Mongoose 9, Express 5, archiver 8, ESLint 10; `node-fetch` saiu (usa o `fetch` do Node). Precisa do Node 20.19 ou mais novo.
- Agendador único para os jobs: uma rodada não começa por cima da anterior, erros ficam registrados e tudo para no desligamento.
- Validações da denúncia e HTML do AutoFinalizador em arquivos próprios.
- Consultas só de leitura mais leves (`lean` e só os campos usados).
- Testes novos: strikes, validações da denúncia, AutoFinalizador e agendador.

## [4.0.0] - 2026-11-11
Versão grande: a ponte com o jogo passa a ser só pela gamemode, com painel do dono, e o bot ganha mais estabilidade com o banco instável. Junta tudo da 3.13.0 com:

### ✨ Novidades
- Motivo fora da tabela: o bot sugere o mais parecido ("rusch" → RUSH) no aceite, no embed e no Editar, que já abre com ele.
- `/desbanir` pelo ID: os botões aparecem sempre (mesmo com a consulta falhando ou zerada) e o formulário pergunta quantos avisos tirar.
- Include da gamemode 1.0.2: toda pausa volta sozinha em 5 minutos; limite padrão de 100 punições por hora.
- Saúde do bot (site): ping de cada banco.
- Testes automáticos no GitHub (lint e testes a cada push e PR).

### 🔧 Correções e estabilidade
- Formulário de denúncia abre dentro dos 3 s do Discord mesmo com o banco lento.
- Aceite e resultado da gamemode repetem quando o banco pisca; resultado repetido fecha a punição sem duplicar.
- Aviso no Log Admin quando um banco fica fora do ar mais de 1 minuto; backup que falha tenta de novo e avisa.
- Poller de apelidos parou de regravar o mesmo registro a cada 5 minutos; menos escrita na busca da gamemode; índices novos.

## [3.13.0] - 2026-11-09
### ✨ Novidades
- Ponte só com a gamemode: o PC da staff (mod Lua) saiu. Ao iniciar, o bot apaga os dados do PC e passa a fila dele para a gamemode.
- Painel da ponte (`/admin`): status ao vivo com a lista do que está esperando envio (motivo de cada uma, **Tirar da fila**, **Cancelar** e **Limpar fila**), controle por servidor (modo teste, pausa, limites e trava por IP) e a aba **Bloqueados**.
- Bloqueio no bot: quem está na lista não usa botões, comandos nem o site. Quem banir ou expulsar o dono do bot de um servidor é bloqueado sozinho.
- `/tempban` (com o link de uma denúncia, corrige a dela) e `/desbanir` (pelo link ou pelo ID: desbanir, tirar da cadeia e tirar avisos). Só o responsável e o dono do bot; com a senha da Cadeia Staff ligada, pedem a senha.
- Botão **Sem ir ao jogo** no embed da punição: fica aceita, manda o aviso de aplicada e não volta para a Cadeia Staff.
- Cancelar o envio devolve a denúncia à Cadeia Staff como antes do aceite (Aceitar e Recusar de novo).
- Aviso de aplicada: mostra o cargo na organização; jogador de organização marca quem apertou o botão (não o Responsável Admin).
- Conta já banida (JA_BANIDO), em ban com tempo ou permanente, fecha como aplicada. Simulada (modo teste) fecha como aplicada (simulada), fora do histórico.
- Motivos de punição: só o responsável (e o dono) muda; o Editar já abre com os valores da tabela atual e mudar a tabela atualiza o que espera envio.
- Ban máximo padrão da gamemode passa de 30 para 90 dias.
- Include da gamemode 1.0.2: toda pausa (limite por hora, selo inválido, credencial inválida e `rcon althea pausar`) volta sozinha em 5 minutos (`ALTHEA_PAUSA_S`); limite padrão de 100 punições por hora. O bot não conta mais `LIMITE_HORA` como devolução.

### 🔧 Correções
- ID do aceite com espaço, vírgula, parênteses ou "e" vira jogador (antes a punição ficava sem jogador); as que ficaram assim são refeitas.
- Strikes somam direto no banco: mensagens ao mesmo tempo não dão mais VersionError.
- Painel da ponte mais rápido (nomes do Discord com prazo, índices novos, banco secundário com 30 conexões) e log das rotas lentas com o ping do banco.
- Links de anexos grandes do AutoFinalizador divididos em mensagens de até 2000 caracteres.
- Relatório de punições: nome em texto ao lado da menção do Discord.

### 📦 Pacote
- `.claude/` e a prévia local do painel ficam fora do zip.

---

## [3.12.0] - 2026-10-23
### ✨ Novidades
- Ponte direta com a gamemode (protocolo gm/v1, `doc/PONTE_GAMEMODE.md`): a gamemode busca as punições aprovadas em `/ponte/gm/v1` e devolve o resultado, sem PC ligado. Autenticação por HMAC na query, nonce, relógio, lista de IPs e bloqueio por falhas; cada pedido vai selado.
- Embed "🎮 Punição para o jogo" no Relatório de punições, com **Enviar ao jogo**, **Editar** e **Cancelar** (só o responsável). O embed mostra o resultado de cada alvo (aplicada, simulada, recusada, incerto).
- Pedido sem resposta vira **incerto** e vai para o Log Admin com "Foi aplicada" e "Não foi aplicada, reenviar". Nada é reenviado sozinho.
- Alertas: selo inválido (DM ao dono e canal de alertas; a conexão é pausada), IP bloqueado por falhas de autenticação e pedido devolvido mais de 5 vezes.
- `/ponte gamemode`: `criar`, `listar`, `revogar`, `renovar` (só o dono; a credencial sai uma vez, em anexo) e `pausar`, `retomar`, `executor`, `limites` (responsável).
- Executor por servidor: PC (padrão), gamemode ou os dois. No modo gamemode o PC recebe 409 ao executar.
- Aba Gamemode no `/admin`: credenciais (online, IP, include, IPs permitidos), pedidos recentes e auditoria `gm_*`.
- Alerta de motivo crítico (zaralho, dark RP, hack, mods proibidos) pode ser ligado e desligado no `/painel` e no Painel do bot do site.
- Variáveis novas no `.env`: `PONTE_CHAVE_MESTRA` e `SITE_PROXIES_CONFIAVEIS` (opcional).

### 🔧 Correções
- Segurança: o cabeçalho `cf-connecting-ip` só vale para pedidos que chegam pela Cloudflare. Antes, qualquer um podia trocar o próprio IP e fugir do limite e do bloqueio do site.
- `npm audit fix`: `body-parser` 1.20.9 e `undici` 6.29.1 (0 vulnerabilidades).
- A liberação de "execução presa" do PC não mexe mais em punições enviadas à gamemode.

### 📦 Pacote
- `gamemode/**` fica fora do zip da SquareCloud.

---

## [3.5.0] - 2026-10-10
### ✨ Novidades
- A fila e as outras listas do site se atualizam na hora quando uma denúncia muda no Discord ou no site.
- Denúncias abertas: mostra as dos últimos 45 dias em qualquer situação (pendente, reivindicada, em análise, aceita ou recusada) enquanto algum acusado não estiver ligado a uma conta do Discord, inclusive quando há mais acusados do que identificados.
- Celular: letras, botões e abas maiores; o chat usa a tela inteira.

### 🔧 Correções
- O auto-finalizador e o aviso de reivindicação também param de enviar mensagens diretas enquanto o Discord bloqueia o bot.
- Removido `utils/syncUsuarioNick.js`, sem uso e com importação inválida.

### 🗑️ Removido
- Música no chat (YouTube/Spotify) e os sons da interface.

---

## [3.4.0] - 2026-10-10
### ✨ Novidades
- Avisos do responsável: publica um aviso (informação, atenção ou urgente, com prazo opcional) que aparece no topo do site para todos os membros do servidor.
- Menu lateral organizado em grupos (Equipe, Comunidade, Ajustes, Ferramentas).
- Links de termos de serviço, privacidade e cookies também no menu da conta, para ficarem à mão no celular.

---

## [3.3.2] - 2026-10-10
### ✨ Novidades
- Versão para celular: barra de abas fixa no rodapé, topo compacto, chat em tela cheia e botões maiores para o toque.

### 🔧 Correções
- O site passa a servir JS e CSS em um endereço que muda a cada versão (`/v/<versão>/`), porque a hospedagem guarda esses arquivos por 31 dias e os navegadores continuavam mostrando telas antigas depois de uma atualização.
- Os cartões de números não deixam mais o texto passar por cima do cartão vizinho.

---

## [3.3.1] - 2026-10-10
### 🔧 Correções
- O bot para de enviar mensagens diretas quando o Discord limita (erro 340002) ou coloca o bot em quarentena (erro 20026), em vez de insistir e piorar o bloqueio.
- Os avisos por DM não essenciais (mensagem nova no tópico, denúncia reivindicada e punição ao acusado) passam a vir desligados; para ligar, defina `DM_AVISOS_EXTRAS=1`.
- O aviso de falha de DM para a staff mostra o motivo real informado pelo Discord.

---

## [3.3.0] - 2026-10-10
### ✨ Novidades
**Portal web (site)**
- Site de denúncias com login pelo Discord: abrir denúncia, enviar provas (com prévia e progresso), acompanhar o caso em tempo real e avaliar o atendimento.
- Áreas separadas para jogador, staff e responsável, com escolha de servidor ao clicar na logo.
- Painel da staff: fila por prioridade e prazo (SLA), ações do caso, notas internas, respostas prontas e perfil do jogador com reincidência.
- Painel do responsável: visão geral, números, ranking (mesmos dados do `/rank`), auditoria e configurações de categorias, prazos e respostas prontas.
- Teste da staff: o responsável monta o teste (vídeo do YouTube, perguntas e alternativas) e a staff responde pelo site; a correção é feita no servidor.
- Chat por servidor: abas de conversa e avisos, respostas, reações, menções (`@nome` e `@all`), envio de imagem, áudio e vídeo, aviso fixado, música (YouTube/Spotify), lista de quem está online e sons.
- Moderação do chat: apagar mensagem, castigo com tempo e motivo, banimento, modo lento, chat fechado, castigo automático por flood e fila de mensagens sinalizadas, tudo registrado na auditoria.
- Notificações do navegador (Web Push) para novidades nos casos e menções no chat.
- Categorias das denúncias reconhecidas pelo motivo (39 categorias em grupos), alerta de denúncia duplicada e rascunho salvo.
- Denúncias abertas: quem é acusado pode se identificar pelo site.
- Páginas de termos de serviço, política de privacidade e política de cookies, com aviso de cookies.

**Bot**
- Os botões da denúncia acompanham a situação: o que já foi feito (reivindicar, analisar, aceitar, recusar) fica desativado, também quando a ação vem do site.
- O denunciante recebe mensagem direta quando a denúncia é reivindicada; o acusado identificado recebe quando ela é aceita e quando há mensagem nova no tópico.
- Se a mensagem direta de arquivamento falhar por causa do anexo, o aviso é reenviado sem ele e o erro real fica no log.
- Comandos de barra `/rank`, `/painel`, `/status` e `/denuncia` (os comandos com `!` continuam funcionando).
- ESLint (`npm run lint`) e testes automatizados (`npm test`).

### 🔧 Correções
- Lista do responsável mostrava as denúncias de todos os servidores em vez de só o servidor escolhido.
- A nota de avaliação do atendimento não era gravada.
- O bot esperava a preparação dos bancos para entrar no Discord; agora entra logo e aplica os prazos em segundo plano.
- O site consultava o Discord a cada requisição para saber os cargos; passa a usar a memória do bot, com cache de 1 minuto.
- O reset mensal do ranking agora move as ações antigas para `moderationactions_arquivo` em vez de apagar tudo.
- O cooldown de reivindicação passa a valer mesmo depois de um restart do bot.
- O painel de status mostrava latência do banco, comandos e erros sempre zerados.
- Sincronização de nickname com mais de um ID em `BOT_ALVO_ID`.
- Datas do model `Denuncia` eram trocadas pelo horário atual ao serem gravadas.
- Erro escondido no auto-finalizador quando a finalização de uma denúncia falhava.
- `uuid` era usado sem estar declarado no `package.json`.

### 🧱 Estrutura
- Regras de retenção por coleção em `utils/retencaoDados.js`: configurações e cadastros são permanentes; denúncias e suas mensagens duram 45 dias, ações da staff 30 dias, acessos 15 dias, strikes 24 horas e o restante 6 meses.
- `utils/persistencia.js` define em qual banco cada modelo fica: tudo no principal, exceto vínculo Discord/ID do jogo, notificações e sugestões (secundário).
- `npm run bancos` lista o conteúdo dos dois bancos (somente leitura) e `npm run pacote` gera o zip para a SquareCloud.
- Segurança do site: sessão assinada, verificação de origem, política de conteúdo (CSP) sem scripts embutidos, limites de requisição e validação do conteúdo dos arquivos enviados.
- Nova dependência: `web-push`.
- Cache único de configurações (`utils/configCache.js`), invalidado automaticamente ao salvar.
- Mensagens dos tópicos gravadas na coleção `DenunciaMensagem` (denúncias antigas continuam sendo lidas do formato anterior).
- Novos índices em `Denuncia` e índice único `{ guildId, userId }` em `Usuario`.
- Validação de todas as variáveis do `.env` na inicialização.
- `handlerStatusButton.js` dividido em `Handlers/statusDenuncia/`.
- Removidos módulos sem uso e as dependências `googleapis`, `limiter` e `uuid`.

---

## [3.2.3] - 2026-09-09
### 🔧 Correção do painel
- Corrigido o processamento dos modais de Canais Externos e Canal de Provas.
- Os IDs de `registro`, `cloud`, `canalDenuncia` e `databaseprovas` agora são salvos corretamente.

---

## [3.2.2] - 2026-09-09
### 🔧 Correção de publicação
- Nova release para garantir que o deploy carregue os handlers de PC, Mobile e envio de formulário da denúncia.
- Atualização da versão exibida no startup do bot para facilitar a conferência do deploy.

---

## [3.2.1] - 2026-09-09
### 🚀 Sistema de denúncias, arquivamento e persistência

#### ✨ Novidades
- Mensagem fixa de abertura de denúncias com botões para PC, Mobile e consulta.
- Configuração dos canais externos `registro` e `cloud` para armazenar denúncias e exportações.
- Persistência das mensagens, anexos, embeds, edições e exclusões das denúncias no banco de dados.
- Menu de feedback integrado diretamente à mensagem principal da denúncia.
- Registro de mensagens da thread no banco em tempo real.

#### 🔧 Ajustes
- Exportação manual alinhada ao AutoFinalizador, com divisão por partes e limite de upload do servidor Cloud.
- AutoFinalizador direcionado ao canal Cloud, com compatibilidade para configurações antigas.
- Painel administrativo ampliado para configurar canais externos e canal fixo de denúncias.
- Limpeza do feedback passa a remover apenas o menu, preservando a mensagem original.

---

## [3.1.0] - 2026-08-16
### 🚀 Atualizações de funcionalidade do ALTHEA

#### ✨ Novidades
- Sistema de restrição de tópicos por denunciante e acusados
- Sincronização automática de nickname e restauração de perfil ao entrar no servidor
- Finalização automática de denúncias sem resposta após prazo definido
- Melhor monitoramento de mensagens com links proibidos, emojis e encaminhamentos
- Fluxo mais robusto de exportação, arquivamento e envio de logs da denúncia
- Revisão dos módulos de automação para maior estabilidade e memória segura em produção

#### 🔧 Ajustes
- Atualização da documentação do projeto para refletir as funcionalidades ativas do bot
- Organização e reforço dos módulos de finalização, monitoramento e sincronização
- Ajustes de compatibilidade para execução com uso real em servidores Discord ativos

---

## [3.0.0] - 2026-08-16
### 🚀 Evolução principal do ALTHEA

#### ✨ Novidades
- Atualização geral da documentação do projeto para a release 3.0
- Melhor organização da estrutura do bot e dos módulos de automação
- Refino no sistema de denúncias, arquivamento e finalização automática
- Melhor suporte a tópicos restritos, sincronização de nicknames e monitoramento
- Ajustes de estabilidade para produção com processamento mais robusto
- Manutenção e revisão de fluxos críticos do bot e da exportação de dados

#### 🔧 Ajustes
- Padronização de nomenclatura e documentação de módulos
- Revisão do fluxo de finalização e exportação de tópicos
- Redução de riscos operacionais em rotinas automáticas do sistema

---

## [1.2.1] - 2026-06-27
### 📝 Documentação e preparação de release

#### ✨ Atualizações
- Ajuste de documentação de fluxo, botões e modelos para a release 1.2.1
- Organização do repositório para publicação no GitHub
- Preparação do projeto para versionamento e distribuição consistentes

---

## [1.0.1] - 2026-01-25
### 🔧 Manutenção, Refatoração e Correções

#### ♻️ Refatoração
- Consolidação de `denunciaButtons.js`: funcionalidades movidas para `commands/denuncia.js`
- Remoção de arquivos não utilizados ou redundantes:
  - `utils/performance.js`
  - `utils/monitoring.js`
  - `utils/commands.js`
  - `utils/templateProcessor.js`
  - `services/notificationService.js`
  - `buttons/denunciaButtons.js`

#### 🐛 Correções
- Correção do aviso deprecated do Discord.js:  
  `ephemeral` → `flags: [MessageFlags.Ephemeral]`
  - `Handlers/handlerStatusButton.js` (inclui `safeDefer`)
  - `jobs/rankJobs.js`
  - `commands/painel.js`
- Correção de imports ausentes em `Handlers/interactionHandler.js`
- Remoção de handlers não implementados (`atualizar`, `detalhe`)

#### ✨ Melhorias
- Código mais limpo e organizado
- Redução de avisos de depreciação
- Melhor separação de responsabilidades

---

## [1.0.0] - 2026-01-25
### 🎉 Lançamento Inicial

#### ✨ Adicionado
- Sistema completo de denúncias com organização automática em threads
- Botões interativos (PC, Mobile, Minhas Denúncias, Correção)
- Modal de criação de denúncia
- Modal de aplicação de punição
- Sistema de reivindicação de denúncias
- Sistema de análise
- Aceitar / Recusar denúncia
- Exportação de denúncias (HTML + ZIP)
- Botão **Finalizar** (exporta, tranca e arquiva o tópico)
- Sistema de correção (`!correcao` + botão)
- Painel de configuração do servidor (`!painel`)
- Ranking mensal (`!rank`)
- Ranking semanal (`!semana`)
- Logs centralizados e auditáveis
- Integração com MongoDB
- Deploy preparado para SquareCloud

#### 🛡️ Segurança
- Tratamento de `Unknown interaction (10062)`
- Tratamento de `InteractionNotReplied`
- Tratamento de DM bloqueada (`50007`)
- Proteção contra cliques duplicados
- Validação de permissões por cargo

---

## [Unreleased]
- Melhorias visuais
- Internacionalização (EN)
- Métricas avançadas 