// Fila de pedidos da gamemode (protocolo gm/v1, doc/PONTE_GAMEMODE.md seções 4 a 6).
// Entrega atômica, resultados idempotentes e fechamento da punição quando todos
// os alvos têm resposta final.
const mongoose = require('mongoose');
const PontePedidoGm = require('../../models/PontePedidoGm');
const PontePunicao = require('../../models/PontePunicao');
const PonteConexaoGm = require('../../models/PonteConexaoGm');
const { selarPedido, selarLink } = require('./protocoloGm');
const { marcarAplicadaNoDiscord } = require('./aceite');
const { avisarAplicadas } = require('./avisoOrganizacao');

// Tem que passar do ALTHEA_TIMEOUT_GAMEMODE_S da include (180 s) com folga para o envio do resultado.
const LEASE_S = 240;
// A include 1.0.3 informa o prazo dela na busca (gamemode lenta sobe para 600 s): o bot espera
// esse prazo + 60 s. Sem o prazo (include antiga), 240 s.
const FOLGA_LEASE_S = 60;
const PRAZO_GM_MIN_S = 30;
const PRAZO_GM_MAX_S = 1800;
const leaseDaConexao = (conexao) => {
  const prazo = Number(conexao?.prazoGamemodeS) || 0;
  return prazo >= PRAZO_GM_MIN_S ? Math.min(PRAZO_GM_MAX_S, prazo) + FOLGA_LEASE_S : LEASE_S;
};
const MAX_DEVOLUCOES = 5;
// Sem volta: o pedido já tem resposta (ou foi encerrado pela staff).
const STATUS_FINAIS = ['aplicada', 'simulada', 'recusada', 'erro', 'cancelado'];

// Tabela da seção 6: status/código da gamemode → status do pedido.
const CODIGOS = {
  aplicada: ['OK', 'DUPLICADO'],
  simulada: ['SIMULADA'],
  recusada: ['CONTA_INEXISTENTE', 'CONTA_PROTEGIDA', 'JA_BANIDO', 'NAO_BANIDO', 'NAO_PRESO', 'RECUSADO', 'DADOS_INVALIDOS', 'EXPIRADO', 'SELO_INVALIDO'],
  devolvida: ['PAUSADO', 'LIMITE_HORA'],
  erro: ['ERRO_GAMEMODE', 'TIMEOUT_GAMEMODE']
};
const DESTINO = { aplicada: 'aplicada', simulada: 'simulada', recusada: 'recusada', devolvida: 'aprovado', erro: 'incerto' };

// O que cada código da gamemode quer dizer, para o log e o Relatório de punições.
const EXPLICACOES = {
  OK: 'aplicada no jogo.',
  DUPLICADO: 'este pedido já tinha sido aplicado antes.',
  SIMULADA: 'modo teste ligado na gamemode ou no bot: só simulou.',
  CONTA_INEXISTENTE: 'a conta não existe no jogo. Confira o ID.',
  CONTA_PROTEGIDA: 'conta de staff ou admin: a gamemode não pune.',
  JA_BANIDO: 'a conta já está banida.',
  NAO_BANIDO: 'pediu para desbanir, mas a conta não está banida.',
  NAO_PRESO: 'pediu para soltar, mas a conta não está presa.',
  RECUSADO: 'a gamemode recusou sem dar um motivo específico. O motivo aparece no log da gamemode (ex.: aplicação real desligada).',
  DADOS_INVALIDOS: 'passou dos limites da gamemode (ALTHEA_MAX_*) ou o motivo não é aceito por ela.',
  EXPIRADO: 'o pedido ficou velho demais antes de a gamemode pegar.',
  SELO_INVALIDO: 'a assinatura do pedido não conferiu. A credencial foi pausada.',
  PAUSADO: 'a gamemode está pausada (rcon althea pausar): o pedido volta para a fila.',
  LIMITE_HORA: 'a gamemode bateu o limite de punições por hora (ALTHEA_MAX_POR_HORA): o pedido volta para a fila.',
  ERRO_GAMEMODE: 'erro dentro da gamemode ao aplicar. Veja o log dela.',
  TIMEOUT_GAMEMODE: 'a gamemode não respondeu a tempo. Pode ou não ter aplicado: confira no jogo.'
};
const explicarCodigo = (codigo) => EXPLICACOES[codigo] || 'código sem explicação cadastrada.';

const segundos = (ms) => Math.floor(ms / 1000);
// eslint-disable-next-line no-control-regex
const texto = (valor, max) => String(valor ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

// A gamemode manda a organização como "4 GTO [35]": o número entre colchetes é o
// ID da organização, não o cargo (o cargo vai entre parênteses: "4 GTO [35] (Membro - 3)").
// Vira "4 GTO · ID 35", para o relatório não ler o ID como cargo. ID 0 (sem
// organização) some. Colchetes dentro dos parênteses não mudam.
function organizacaoDaGamemode(valor) {
  const textoOrg = texto(valor, 60);
  const parenteses = textoOrg.indexOf('(');
  const antes = parenteses === -1 ? textoOrg : textoOrg.slice(0, parenteses);
  const depois = parenteses === -1 ? '' : textoOrg.slice(parenteses);
  const comId = antes.replace(/\s*\[(\d+)\]\s*/, (_, id) => (id === '0' || /^0+$/.test(id) ? ' ' : ` · ID ${Number(id)} `));
  return `${comId.trim()}${depois ? ` ${depois}` : ''}`.replace(/\s+/g, ' ').trim().slice(0, 70);
}

// Corpo do POST /resultados já parseado → { status, codigo, nome, organizacao, conta } ou { erro }.
function lerResultado(corpo) {
  if (!corpo || typeof corpo !== 'object' || Array.isArray(corpo)) return { erro: 'Corpo inválido.' };
  const status = String(corpo.status || '');
  const codigo = String(corpo.codigo || '');
  if (!CODIGOS[status]?.includes(codigo)) return { erro: 'Status ou código inválido.' };
  const conta = Number(corpo.conta);
  return {
    status,
    codigo,
    nome: texto(corpo.nome, 40),
    organizacao: organizacaoDaGamemode(corpo.organizacao),
    conta: Number.isInteger(conta) && conta > 0 && conta <= 999999999 ? conta : 0,
    // Consulta: situação da conta (só vem nela).
    ...(corpo.banido !== undefined || corpo.preso !== undefined ? {
      banido: Number(corpo.banido) === 1 || corpo.banido === true,
      preso: Number(corpo.preso) === 1 || corpo.preso === true,
      avisos: Math.max(0, Math.min(99, Math.round(Number(corpo.avisos) || 0)))
    } : {})
  };
}

// "gamemode: ban 5d +1 aviso", "gamemode: cadeia 120min", "gamemode: ban permanente".
function descreverComando(p) {
  const partes = [p.tipo];
  if (p.tipo === 'ban') partes.push(p.tempo === 0 ? 'permanente' : `${p.tempo}d`);
  if (p.tipo === 'cadeia') partes.push(`${p.tempo}min`);
  if (p.avisos > 0) partes.push(`+${p.avisos} aviso${p.avisos > 1 ? 's' : ''}`);
  return `gamemode: ${partes.join(' ')}`;
}

// Campos que vão para a gamemode, na ordem do protocolo.
const paraProtocolo = (p) => ({
  id: String(p._id),
  tipo: p.tipo,
  conta: p.conta,
  nick: p.nick || '',
  tempo: p.tempo,
  avisos: p.avisos,
  somar: p.tipo === 'ban' && p.somar === true,
  motivo: p.motivo,
  aprovadoPor: p.aprovadoPor,
  emitidoEm: p.emitidoEm,
  teste: p.teste === true
});

// Passa até "limite" pedidos de aprovado para entregue, um de cada vez (duas buscas
// ao mesmo tempo nunca levam o mesmo), e devolve cada um com o selo.
async function entregarPedidos({ conexao, segredo, limite, agora = Date.now() }) {
  const emitidoEm = segundos(agora);
  const leaseS = leaseDaConexao(conexao);
  const entregues = [];
  while (entregues.length < limite) {
    const pedido = await PontePedidoGm.findOneAndUpdate(
      { guildId: conexao.guildId, status: 'aprovado' },
      {
        $set: { status: 'entregue', conexaoId: conexao._id, entregueEm: new Date(agora), leaseAte: new Date(agora + leaseS * 1000), leaseS, emitidoEm },
        $inc: { entregas: 1 }
      },
      { sort: { criadoEm: 1 }, returnDocument: 'after' }
    ).lean();
    if (!pedido) break;
    entregues.push({ pedido, selado: selarPedido(segredo, paraProtocolo(pedido)) });
  }
  // Link da denúncia (informativo): o da punição; pedido avulso (consulta, /desbanir pelo ID) não tem.
  const punicoes = entregues.length
    ? await PontePunicao.find({ _id: { $in: entregues.map(e => e.pedido.punicaoId) } }, { 'msgDiscord.link': 1 }).lean().catch(() => [])
    : [];
  const links = new Map(punicoes.map(p => [String(p._id), p.msgDiscord?.link || '']));
  return entregues.map(({ pedido, selado }) => selarLink(segredo, selado, links.get(String(pedido.punicaoId))));
}

// Entregue sem resposta depois do lease: vira incerto (conferência humana, nunca volta sozinho).
// A gamemode não respondeu (TIMEOUT ou prazo vencido): manda de novo, uma vez só,
// para ban e cadeia. No TIMEOUT espera antes 2 minutos por uma resposta atrasada
// (a gamemode às vezes aplica depois dos 60 s da include 1.0.0); se ela chegar, não
// reenvia. Com o ID da conta, antes de reenviar o bot consulta a conta (incertosGm):
// banida/presa = a gamemode aplicou e não respondeu, fica como aplicada.
// O pedido antigo vira "cancelado" e o novo é a rodada seguinte, com o
// mesmo "somar" (um segundo ban soma os dias ao ban que a conta já tem). Se a
// segunda também não responder, vira incerto e espera alguém conferir no jogo.
const TIPOS_COM_REENVIO = ['ban', 'cadeia'];
const ESPERA_REENVIO_MS = 2 * 60 * 1000;
const podeReenviarSozinho = (pedido) => !!pedido && !pedido.reenvioAutomatico && TIPOS_COM_REENVIO.includes(pedido.tipo);

// Gamemode que só devolve TIMEOUT (busca o pedido, mas nunca chama Althea_Concluir): o
// reenvio automático fica segurado. Se ela aplica e só não responde, cada reenvio pune de
// novo (ban somado e aviso em dobro). Os pedidos vão para o aviso de incerto, com os botões.
// Volta sozinho na primeira resposta que não for TIMEOUT. Pausa e limite por hora não contam.
const TIMEOUTS_SEGUIDOS_PARA_SEGURAR = 3;
async function gamemodeSemResponder(conexaoId) {
  if (!conexaoId) return false;
  const ultimos = await PontePedidoGm.find(
    { conexaoId, respondidoEm: { $ne: null }, codigo: { $nin: ['PAUSADO', 'LIMITE_HORA'] } }, { codigo: 1 }
  ).sort({ respondidoEm: -1 }).limit(TIMEOUTS_SEGUIDOS_PARA_SEGURAR).lean();
  return ultimos.length >= TIMEOUTS_SEGUIDOS_PARA_SEGURAR && ultimos.every(p => p.codigo === 'TIMEOUT_GAMEMODE');
}

async function reenviarSozinho(pedido, agora = Date.now()) {
  if (!podeReenviarSozinho(pedido)) return null;
  const resolvidoPor = { id: 'althea', nome: 'Althea (reenvio automático)', em: new Date(agora) };
  const fechado = await PontePedidoGm.findOneAndUpdate(
    { _id: pedido._id, status: 'incerto' }, { $set: { status: 'cancelado', resolvidoPor, reenviarApos: null } }, { returnDocument: 'after' }
  ).lean();
  if (!fechado) return null;
  const ultimo = await PontePedidoGm.findOne({ punicaoId: pedido.punicaoId, alvoId: pedido.alvoId }).sort({ rodada: -1 }).lean();
  const novo = await PontePedidoGm.create({
    punicaoId: pedido.punicaoId,
    alvoId: pedido.alvoId,
    rodada: (ultimo?.rodada || pedido.rodada) + 1,
    denunciaId: pedido.denunciaId,
    guildId: pedido.guildId,
    tipo: pedido.tipo,
    conta: pedido.conta,
    nick: pedido.nick,
    tempo: pedido.tempo,
    avisos: pedido.avisos,
    somar: pedido.somar === true,
    motivo: pedido.motivo,
    aprovadoPor: pedido.aprovadoPor,
    teste: pedido.teste,
    confirmadoPor: pedido.confirmadoPor || [],
    reenvioAutomatico: true,
    status: 'aprovado',
    criadoEm: new Date(agora)
  });
  await require('../../models/PonteUso').create({
    guildId: pedido.guildId, acao: 'gm_incerto_reenviar', punicaoId: pedido.punicaoId,
    detalhes: { automatico: true, pedidoId: String(pedido._id), novoPedidoId: String(novo._id), codigo: pedido.codigo || 'PRAZO' }
  }).catch(() => {});
  return novo;
}

async function marcarIncertos(agora = Date.now()) {
  const marcados = [];
  for (;;) {
    const pedido = await PontePedidoGm.findOneAndUpdate(
      { status: 'entregue', leaseAte: { $lt: new Date(agora) } },
      { $set: { status: 'incerto' } },
      { returnDocument: 'after' }
    ).lean();
    if (!pedido) break;
    marcados.push(pedido);
  }
  return marcados;
}

// Grava o item no resultado da punição: histórico, relatório e Log Admin leem dele.
async function registrarAplicada(pedido, conexao, dados, agora) {
  const item = {
    alvoId: pedido.alvoId,
    comando: descreverComando(pedido),
    ok: true,
    nome: dados.nome,
    organizacao: dados.organizacao,
    contaId: String(dados.conta || pedido.conta || ''),
    pc: `gamemode:${conexao.nome}`,
    // Modo teste: a gamemode só simulou (fica marcado; não entra no histórico de punições).
    resposta: pedido.status === 'simulada' ? 'SIMULADA' : '',
    em: new Date(agora)
  };
  await PontePunicao.updateOne({ _id: pedido.punicaoId }, { $push: { resultado: item } });
  // Alvo que veio só com o nick ganha o ID que a gamemode achou.
  if (item.contaId && item.contaId !== '0') {
    await PontePunicao.updateOne(
      { _id: pedido.punicaoId, alvos: { $elemMatch: { _id: pedido.alvoId, contaId: '' } } },
      { $set: { 'alvos.$.contaId': item.contaId } }
    );
  }
  return item;
}

// Ban (permanente ou com tempo) que a gamemode recusou porque a conta já estava banida: a
// conta fica banida do mesmo jeito, então conta como aplicado e sai da fila de envio.
const banJaBanido = (p) => p.status === 'recusada' && p.codigo === 'JA_BANIDO' && p.tipo === 'ban';
// Simulada (modo teste): fecha como se tivesse sido aplicada, marcada como simulada, em vez
// de voltar a esperar envio.
const contaComoAplicado = (p) => p.status === 'aplicada' || p.status === 'simulada' || banJaBanido(p);

// Quando o último pedido de cada alvo tem resposta final, a punição sai de "executando":
// aplicada se ao menos um foi aplicado; senão volta para "aceita" (a staff decide de novo).
async function fecharPunicaoSePronta({ client, punicaoId, conexao, agora = Date.now() }) {
  const pedidos = await PontePedidoGm.find({ punicaoId }).sort({ rodada: -1 }).lean();
  const ultimos = new Map();
  for (const p of pedidos) if (!ultimos.has(String(p.alvoId))) ultimos.set(String(p.alvoId), p);
  const lista = [...ultimos.values()];
  if (lista.length === 0 || !lista.every(p => STATUS_FINAIS.includes(p.status))) return null;

  const algumAplicado = lista.some(contaComoAplicado);
  // Fechada por um cancelamento no Discord: o nome vem da conexão que aplicou.
  if (!conexao) {
    const aplicou = lista.find(p => contaComoAplicado(p) && p.conexaoId);
    conexao = (aplicou && await PonteConexaoGm.findById(aplicou.conexaoId, { nome: 1 }).lean()) || { nome: 'gamemode' };
  }
  const nomePc = `gamemode:${conexao.nome}`;
  const $set = algumAplicado
    ? { status: 'aplicada', aplicadaEm: new Date(agora), aplicadaPor: { instalacaoId: null, nomePc }, executandoDesde: null }
    : { status: 'aceita', executor: '', executandoDesde: null };
  const punicao = await PontePunicao.findOneAndUpdate(
    { _id: punicaoId, status: 'executando' }, { $set, $inc: { versao: 1 } }, { returnDocument: 'after' }
  ).lean();
  if (!punicao) return null;

  if (punicao.status === 'aplicada') {
    require('./incertosGm').apagarAvisosDeIncerto(client, punicaoId).catch(() => {});
    marcarAplicadaNoDiscord(client, punicao, `➱ Aplicado (gamemode: ${conexao.nome})`).catch(() => {});
    const aplicados = new Set(lista.filter(contaComoAplicado).map(p => String(p.alvoId)));
    const itens = (punicao.resultado || []).filter(r => r.ok && aplicados.has(String(r.alvoId)) && String(r.pc || '').startsWith('gamemode:'));
    // Quem apertou o botão que mandou ao jogo (o primeiro que confirmou o envio).
    const quemApertou = lista.find(p => p.confirmadoPor?.length)?.confirmadoPor[0]?.id || '';
    avisarAplicadas(client, punicao, itens, nomePc, { quemApertou }).catch(() => {});
  }
  return punicao;
}

// Resposta repetida (a primeira foi gravada, mas a gamemode não recebeu o OK — por exemplo, o
// banco caiu na hora — e mandou de novo): confere que o registro de aplicada e o fechamento
// da punição ficaram feitos. Os dois passos não fazem nada se já estão feitos.
async function garantirEfeitos({ client, pedido, conexao, dados, agora }) {
  if (!pedido || !STATUS_FINAIS.includes(pedido.status)) return;
  const registra = (['aplicada', 'simulada'].includes(pedido.status) && ['ban', 'cadeia'].includes(pedido.tipo)) || banJaBanido(pedido);
  if (registra) {
    const punicao = await PontePunicao.findById(pedido.punicaoId, { resultado: 1 }).lean();
    const jaTem = (punicao?.resultado || []).some(r => String(r.alvoId) === String(pedido.alvoId) && r.ok && String(r.pc || '').startsWith('gamemode:'));
    if (!jaTem) await registrarAplicada(pedido, conexao, dados, agora);
  }
  await fecharPunicaoSePronta({ client, punicaoId: pedido.punicaoId, conexao, agora });
}

// O que vem depois de gravar um resultado novo: registro de aplicada, tela Ao vivo, fechamento
// da punição, troca de ban e consulta. Aguenta rodar de novo para o mesmo pedido (o worker de
// eventos da API em Rust pode repetir um evento): o registro só entra uma vez, e o Ao vivo só
// avisa quando o registro entrou agora.
async function depoisDoResultado({ client, conexao, pedido, dados, agora = Date.now() }) {
  // Desbanimento não entra no histórico de punições aplicadas.
  if ((['aplicada', 'simulada'].includes(pedido.status) && ['ban', 'cadeia'].includes(pedido.tipo)) || banJaBanido(pedido)) {
    const punicao = await PontePunicao.findById(pedido.punicaoId, { resultado: 1 }).lean();
    const jaTem = (punicao?.resultado || []).some(r => String(r.alvoId) === String(pedido.alvoId) && r.ok && String(r.pc || '').startsWith('gamemode:'));
    if (!jaTem) {
      await registrarAplicada(pedido, conexao, dados, agora);
      // Site: tela Ao vivo e aviso de banimento para a staff com o site aberto.
      require('./aoVivo').avisarAoVivo(pedido);
    }
  }
  if (STATUS_FINAIS.includes(pedido.status)) await fecharPunicaoSePronta({ client, punicaoId: pedido.punicaoId, conexao, agora });
  // Desbanir da troca de motivo: libera o ban que esperava por ele (com o total ou do jeito antigo).
  if (pedido.troca && pedido.tipo === 'desbanir') await require('./trocaDeBan').liberarDepoisDoDesban(pedido).catch(() => {});
  // Consulta que confere um pedido sem resposta: decide se reenvia (ver incertosGm).
  if (pedido.tipo === 'consultar' && pedido.verificaPedidoId) {
    await require('./incertosGm').decidirDepoisDaConsulta({ client, consulta: pedido, agora }).catch(() => null);
  }
}

// Aplica um resultado vindo da gamemode. Devolve { http, pedido, novo, alerta }:
//  - 200 gravado (ou repetição idêntica); 404 não é desta conexão; 409 já tem outro resultado.
//  - alerta: 'selo' (SELO_INVALIDO) ou 'devolucoes' (passou de 5), para quem chamou avisar.
async function registrarResultado({ client = null, conexao, pedidoId, dados, agora = Date.now() }) {
  if (!mongoose.isValidObjectId(pedidoId) || !/^[0-9a-f]{24}$/.test(pedidoId)) return { http: 404 };
  const filtro = { _id: pedidoId, guildId: conexao.guildId, conexaoId: conexao._id };
  const atual = await PontePedidoGm.findOne(filtro).lean();
  if (!atual) return { http: 404 };

  const devolvida = dados.status === 'devolvida';
  // LIMITE_HORA não conta como devolução: a include 1.0.2 pausa só 5 minutos e volta, então o
  // mesmo pedido pode ser devolvido várias vezes na hora cheia sem estar com problema.
  const contaDevolucao = devolvida && dados.codigo !== 'LIMITE_HORA';
  const destinoNormal = DESTINO[dados.status];
  const destino = contaDevolucao && atual.devolucoes + 1 > MAX_DEVOLUCOES ? 'erro' : destinoNormal;
  const mesmo = (p) => p.codigo === dados.codigo && (devolvida ? p.status === 'aprovado' || p.status === 'erro' : p.status === destinoNormal);

  if (!['entregue', 'incerto'].includes(atual.status)) {
    if (!mesmo(atual)) return { http: 409, pedido: atual };
    await garantirEfeitos({ client, pedido: atual, conexao, dados, agora });
    return { http: 200, pedido: atual, novo: false };
  }

  const $set = {
    status: destino,
    codigo: dados.codigo,
    resultado: {
      nome: dados.nome, organizacao: dados.organizacao, conta: dados.conta,
      ...(dados.banido !== undefined ? { banido: dados.banido, preso: dados.preso, avisos: dados.avisos } : {})
    },
    leaseAte: null,
    reenviarApos: null,
    respondidoEm: new Date(agora),
    segundosResposta: atual.entregueEm ? Math.max(0, Math.round((agora - new Date(atual.entregueEm).getTime()) / 1000)) : null
  };
  // Banco piscando: repete (só grava se o pedido ainda está entregue/incerto, então não dobra).
  const pedido = await require('../../utils/saudeBanco').comRepeticao(() => PontePedidoGm.findOneAndUpdate(
    { ...filtro, status: { $in: ['entregue', 'incerto'] } },
    { $set, ...(contaDevolucao ? { $inc: { devolucoes: 1 } } : {}) },
    { returnDocument: 'after' }
  ).lean(), { nome: `resultado do pedido ${pedidoId}` });
  // Outra resposta chegou no meio: decide pela que ficou gravada.
  if (!pedido) {
    const gravado = await PontePedidoGm.findOne(filtro).lean();
    if (!gravado || !mesmo(gravado)) return { http: 409, pedido: gravado };
    await garantirEfeitos({ client, pedido: gravado, conexao, dados, agora });
    return { http: 200, pedido: gravado, novo: false };
  }

  await depoisDoResultado({ client, conexao, pedido, dados, agora });
  // TIMEOUT: espera uma resposta atrasada e depois tenta de novo (uma vez; ver verificarIncertos).
  // Com TIMEOUTs seguidos na mesma gamemode, não reenvia: fica incerto para a staff conferir.
  let reenvio = null;
  let segurado = false;
  if (pedido.status === 'incerto' && dados.codigo === 'TIMEOUT_GAMEMODE' && podeReenviarSozinho(pedido)) {
    if (await gamemodeSemResponder(conexao._id)) {
      segurado = true;
    } else {
      reenvio = { reenviarApos: new Date(agora + ESPERA_REENVIO_MS) };
      await PontePedidoGm.updateOne({ _id: pedido._id, status: 'incerto' }, { $set: { reenviarApos: reenvio.reenviarApos } });
    }
  }

  const alerta = dados.codigo === 'SELO_INVALIDO' ? 'selo' : (devolvida && pedido.status === 'erro' ? 'devolucoes' : null);
  // Resposta que chegou depois do TIMEOUT: a gamemode está lenta, não quebrada.
  const atrasada = atual.status === 'incerto' && pedido.status !== 'incerto';
  return { http: 200, pedido, novo: true, alerta, reenvio, segurado, atrasada };
}

// Punições antigas paradas com a conta já banida (JA_BANIDO, antes de contar como aplicado):
// passam a aplicadas, com o aviso "Banimento aplicado" no Relatório de
// punições. Roda ao iniciar; sem nenhuma assim, não muda nada.
async function fecharBansJaSetados(client) {
  const PonteConexaoGm = require('../../models/PonteConexaoGm');
  let fechadas = 0;
  const pendentes = await PontePunicao.find({ status: 'aceita' }).sort({ criadoEm: 1 }).limit(200).lean();
  for (const punicao of pendentes) {
    const ativos = (punicao.alvos || []).filter(a => !a.removido);
    if (!ativos.length || !ativos.every(a => a.cmd === 'ban')) continue;
    const pedidos = await PontePedidoGm.find({ punicaoId: punicao._id }).sort({ rodada: -1 }).lean();
    const ultimos = ativos.map(a => pedidos.find(p => String(p.alvoId) === String(a._id)));
    if (!ultimos.every(p => p && banJaBanido(p))) continue;
    const conexao = await PonteConexaoGm.findById(ultimos[0].conexaoId, { nome: 1 }).lean() || { nome: 'gamemode' };
    // Só quem tomou a punição ainda: o update protege de duas instâncias ao mesmo tempo.
    const tomada = await PontePunicao.findOneAndUpdate({ _id: punicao._id, status: 'aceita' }, { $set: { status: 'executando', executor: 'gamemode' }, $inc: { versao: 1 } }).lean();
    if (!tomada) continue;
    for (const p of ultimos) {
      if (!(punicao.resultado || []).some(r => String(r.alvoId) === String(p.alvoId) && r.ok)) {
        await registrarAplicada(p, conexao, { nome: p.resultado?.nome || p.nick || '', organizacao: p.resultado?.organizacao || '', conta: p.resultado?.conta || p.conta }, new Date(p.respondidoEm || Date.now()).getTime());
      }
    }
    if (await fecharPunicaoSePronta({ client, punicaoId: punicao._id, conexao })) {
      fechadas++;
      await require('./discordGm').atualizarMensagemGm(client, punicao._id).catch(() => {});
    }
  }
  return fechadas;
}

module.exports = {
  depoisDoResultado,
  garantirEfeitos,
  LEASE_S,
  PRAZO_GM_MIN_S,
  PRAZO_GM_MAX_S,
  leaseDaConexao,
  fecharBansJaSetados,
  MAX_DEVOLUCOES,
  STATUS_FINAIS,
  CODIGOS,
  explicarCodigo,
  lerResultado,
  descreverComando,
  paraProtocolo,
  entregarPedidos,
  marcarIncertos,
  reenviarSozinho,
  podeReenviarSozinho,
  gamemodeSemResponder,
  TIMEOUTS_SEGUIDOS_PARA_SEGURAR,
  ESPERA_REENVIO_MS,
  registrarAplicada,
  fecharPunicaoSePronta,
  registrarResultado
};
