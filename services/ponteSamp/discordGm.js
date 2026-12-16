// Punição para o jogo no modo gamemode: o embed "🎮 Punição para o jogo" no Relatório
// de punições e o que os botões dele fazem (enviar, editar, cancelar).
// Nada é enviado à gamemode sem um responsável clicar em "Enviar ao jogo".
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const PontePunicao = require('../../models/PontePunicao');
const PontePedidoGm = require('../../models/PontePedidoGm');
const PonteServidor = require('../../models/PonteServidor');
const PonteUso = require('../../models/PonteUso');
const Usuario = require('../../models/Usuario');
const { motivoComSufixo, validarAlvos, RE_NICK } = require('./validacao');
const { motivoParaGamemode, nomeParaGamemode } = require('./protocoloGm');
const { fecharPunicaoSePronta, explicarCodigo } = require('./pedidosGm');
const { LIMITES_GM_PADRAO } = require('./constantes');
const { getConfig } = require('../../utils/configCache');
const { botaoSoltoEntrarNoTopico } = require('../../utils/restricaoTopicos');
const { temOrganizacao, nomeDaOrganizacao, cargoLegivel } = require('./avisoOrganizacao');
const { Logger } = require('../../utils/logger');

const log = new Logger({ tag: 'PonteGamemode' });

const BOTAO_ENVIAR = 'ponte_gm_enviar:';
const BOTAO_EDITAR = 'ponte_gm_editar:';
const BOTAO_CANCELAR = 'ponte_gm_cancelar:';
// Aceita sem mandar ao jogo (já aplicada à mão, ou não precisa): fecha sem voltar à Cadeia Staff.
const BOTAO_SEM_JOGO = 'ponte_gm_semjogo:';
// Motivo fora da tabela com um parecido: usa o da tabela e já envia (um clique).
const BOTAO_USAR_SUGESTAO = 'ponte_gm_sugestao:';
// Motivo fora da tabela: cadastra na tabela ali mesmo (formulário) e envia o que ficou completo.
const BOTAO_CADASTRAR_MOTIVO = 'ponte_gm_cadmotivo:';
const MODAL_CADASTRAR_MOTIVO = 'ponte_gm_cadmotivo_modal:';
const SEM_JOGO = 'manual:';
const MENU_ALVO = 'ponte_gm_alvo:';
const MODAL_ALVO = 'ponte_gm_modal:';
// Embed travado com pedido incerto (a gamemode não respondeu): o responsável
// confirma que foi aplicada ou manda de novo (ver incertosGm.resolverIncertosDaPunicao).
const BOTAO_GM_APLICADA = 'ponte_gm_aplicada:';
const BOTAO_GM_REAPLICAR = 'ponte_gm_reaplicar:';

// A mesma regra do Alt_MotivoValido do include (althea_ponte/althea_util.inc, fora do bot):
// 1 a 60 caracteres deste conjunto, sem "/" nem espaço no começo.
const RE_MOTIVO_GM = /^(?![/ ])[A-Za-z0-9 .,:;!?()[\]\-_+#*@&/]{1,60}$/;
const motivoGmValido = (motivo) => RE_MOTIVO_GM.test(String(motivo)) && String(motivo).endsWith(' [DC]');

const limitesDe = (servidor) => ({ ...LIMITES_GM_PADRAO, ...(servidor?.gm || {}) });
const alvosAtivos = (punicao) => (punicao.alvos || []).filter(a => !a.removido);

// "ban 5 dias + 1 aviso", "ban permanente", "cadeia 120 min".
function descreverPunicao({ tipo, tempo, avisos }) {
  const base = tipo === 'cadeia' ? `cadeia ${tempo} min` : tempo === 0 ? 'ban permanente' : `ban ${tempo} dia${tempo === 1 ? '' : 's'}`;
  return avisos > 0 ? `${base} + ${avisos} aviso${avisos === 1 ? '' : 's'}` : base;
}

// Alvo da punição → campos do pedido (seção 5 da especificação). Devolve { pedido } ou { erro }.
// nickDaConta: nome no jogo já conhecido da conta; vai junto só para a tabela da gamemode ter o
// nick (quem decide quem é punido continua sendo a conta).
function pedidoDoAlvo(alvo, servidor, nickDaConta = '') {
  const limites = limitesDe(servidor);
  const quem = alvo.contaId || alvo.nick || '?';
  if (!alvo.regra) return { erro: `${quem}: motivo fora da tabela${alvo.sugestao ? ` (parecido com ${alvo.sugestao})` : ''}. Edite o alvo antes de enviar.` };
  const tipo = alvo.cmd;
  const tempo = Number(alvo.tempo) || 0;
  // Ban permanente não leva aviso (punições antigas podem ter avisos somados de outros motivos).
  // Acima do máximo da gamemode, vai o máximo e o resto é ignorado.
  const avisos = tipo === 'ban' && tempo === 0 ? 0 : Math.min(Number(alvo.avisos) || 0, limites.maxAvisos);
  const conta = Number(alvo.contaId) || 0;
  const nick = conta ? [alvo.nick, nickDaConta].map(n => String(n || '')).find(n => RE_NICK.test(n)) || '' : String(alvo.nick || '');
  if (!conta && !RE_NICK.test(nick)) return { erro: `${quem}: sem ID de conta nem nick válido.` };
  if (tipo === 'ban') {
    if (tempo === 0 && !limites.permitirPermanente) return { erro: `${quem}: ban permanente não é liberado pelo bot neste servidor.` };
    if (tempo > limites.maxBanDias) return { erro: `${quem}: ban de ${tempo} dias passa do máximo (${limites.maxBanDias}).` };
  } else if (tipo === 'cadeia') {
    if (tempo < 1 || tempo > limites.maxCadeiaMin) return { erro: `${quem}: cadeia precisa ser de 1 a ${limites.maxCadeiaMin} minutos.` };
  } else {
    return { erro: `${quem}: tipo "${tipo}" não vai para a gamemode.` };
  }
  const motivo = motivoParaGamemode(motivoComSufixo(alvo.motivo));
  if (!motivoGmValido(motivo)) return { erro: `${quem}: motivo vazio ou inválido para a gamemode. Edite o alvo.` };
  return { pedido: { alvoId: alvo._id, tipo, conta, nick, tempo, avisos, somar: tipo === 'ban', motivo } };
}

// Último pedido de cada alvo (maior rodada).
function ultimosPorAlvo(pedidos) {
  const mapa = new Map();
  for (const p of [...pedidos].sort((a, b) => b.rodada - a.rodada)) {
    if (!mapa.has(String(p.alvoId))) mapa.set(String(p.alvoId), p);
  }
  return mapa;
}

const ICONES = {
  aguardando: '🔁 trocando o motivo: desbanindo para banir de novo com o total',
  aprovado: '⏳ na fila da gamemode',
  entregue: '📤 entregue, aguardando resposta',
  aplicada: '✅ aplicada',
  simulada: '🧪 simulada (modo teste)',
  recusada: '❌ recusada',
  erro: '⛔ erro',
  incerto: '⚠️ incerto (conferir no jogo)',
  cancelado: '🚫 cancelado'
};

const estadoDoPedido = (p) => `${ICONES[p.status] || p.status}${p.codigo && !['OK', 'SIMULADA'].includes(p.codigo) ? ` (${p.codigo})` : ''}`;

const maiuscula = (texto) => (texto ? texto[0].toUpperCase() + texto.slice(1) : texto);

// Um bloco (campo do embed) por alvo: quem é, a punição, o motivo, o que o servidor do jogo
// informou (nome, organização, cargo) e o estado. Esperando envio, mostra como vai sair.
function blocoDoAlvo(alvo, indice, pedido, servidor, esperandoEnvio, nicks, jaBanido = false) {
  const previa = pedidoDoAlvo(alvo, servidor);
  const dados = esperandoEnvio ? previa.pedido : pedido || previa.pedido;
  const resultado = pedido?.resultado || {};
  const conta = alvo.contaId || (resultado.conta ? String(resultado.conta) : '');
  const nick = resultado.nome || pedido?.nick || alvo.nick || nicks?.get(Number(alvo.contaId)) || '';
  const titulo = `${indice + 1}. ${nick || 'Jogador'}${conta ? ` · conta ${conta}` : ''}`;

  const linhas = [
    `⚖️ ${dados ? maiuscula(descreverPunicao(dados)) : `${alvo.cmd} ${alvo.tempo}`}`,
    `📝 ${dados?.motivo || alvo.motivo || 'sem motivo'}`
  ];
  if (temOrganizacao(resultado.organizacao)) {
    linhas.push(`🏢 ${nomeDaOrganizacao(resultado.organizacao)} · 🎖️ ${cargoLegivel(resultado.organizacao)}`);
  } else if (resultado.nome) {
    linhas.push('🏢 Sem organização');
  }
  if (esperandoEnvio && previa.erro) linhas.push(`⚠️ ${previa.erro.replace(/^[^:]+: /, '')}`);
  if (esperandoEnvio && !alvo.regra && alvo.sugestao) linhas.push(`💡 Você quis dizer **${alvo.sugestao}**? Use o botão **Usar ${alvo.sugestao} e enviar** (ou o Editar, que já abre com ele).`);
  // Ban permanente que a gamemode recusou por já estar banida: só informa, sem a tentativa.
  // Troca de motivo: o ban sai com os dias que faltavam + os novos (ou permanente), sem somar,
  // e com o motivo anterior junto do novo.
  if (pedido?.troca && pedido.tipo === 'ban' && !esperandoEnvio) {
    linhas.push(Number(pedido.tempo) === 0
      ? '🔁 Conta já tinha ban do bot: desbanida e banida permanente com o motivo novo.'
      : '🔁 Conta já tinha ban do bot: desbanida e banida de novo com o total e o motivo novo.');
    if (pedido.motivoAnterior) linhas.push(`↪️ Motivo antes: ${pedido.motivoAnterior} → agora: ${pedido.motivo}`);
  }
  if (jaBanido) linhas.push('🔨 Já está sendo banida');
  else if (pedido) linhas.push(`${esperandoEnvio ? 'Última tentativa: ' : ''}${estadoDoPedido(pedido)}`);
  else if (esperandoEnvio && !previa.erro) linhas.push('⏳ Ainda não enviado');
  return { name: titulo.slice(0, 256), value: linhas.join('\n').slice(0, 1024) };
}

// Embed e botões conforme o estado da punição. Puro: só lê o que recebe.
// nicks: nome no jogo já conhecido de cada conta (para mostrar antes do envio).
function montarMensagemGm(punicao, pedidos, servidor, nicks = new Map()) {
  const ultimos = ultimosPorAlvo(pedidos || []);
  const alvos = alvosAtivos(punicao);
  const pedidosDaVez = alvos.map(a => ultimos.get(String(a._id))).filter(Boolean);
  const enviadoPor = pedidosDaVez.find(p => p.confirmadoPor?.length)?.confirmadoPor[0]?.nome || pedidosDaVez[0]?.aprovadoPor || '';
  const teste = pedidosDaVez.length ? pedidosDaVez.some(p => p.teste) : limitesDe(servidor).modoTeste;

  // Ban permanente recusado com JA_BANIDO em todos os jogadores: a conta já está banida,
  // não há o que reenviar (some Enviar, Editar e Cancelar).
  const jaBanidoPermanente = punicao.status === 'aceita' && alvos.length > 0 && alvos.every(a => {
    const ultimo = ultimos.get(String(a._id));
    return a.cmd === 'ban' && ultimo?.status === 'recusada' && ultimo.codigo === 'JA_BANIDO';
  });
  const semJogo = punicao.status === 'aplicada' && String(punicao.aplicadaPor?.nomePc || '').startsWith(SEM_JOGO);
  const quemFechou = String(punicao.aplicadaPor?.nomePc || '').slice(SEM_JOGO.length) || 'responsável';
  const situacao = jaBanidoPermanente ? '🔨 A conta já está sendo banida no jogo.'
    : semJogo ? `✅ Aceita por **${quemFechou}** sem enviar ao jogo.`
    : {
    aceita: pedidosDaVez.length
      ? '🔁 Nenhum alvo foi aplicado na última tentativa. Confira e envie de novo, se for o caso.'
      : '⏳ Aguardando um responsável enviar ao jogo.',
    executando: `📤 Enviado por **${enviadoPor || 'responsável'}**, aguardando a gamemode.`,
    aplicada: '✅ Aplicada pela gamemode.',
    cancelada: '❌ Cancelada: não vai para o jogo.'
  }[punicao.status] || punicao.status;

  const esperandoEnvio = punicao.status === 'aceita';
  const blocos = alvos.map((a, i) => blocoDoAlvo(a, i, ultimos.get(String(a._id)), servidor, esperandoEnvio, nicks, jaBanidoPermanente));
  // Por que não foi aplicada: um texto por código de recusa ou erro da última tentativa.
  const codigosRuins = [...new Set(pedidosDaVez.filter(p => ['recusada', 'incerto', 'erro'].includes(p.status) && p.codigo).map(p => p.codigo))];
  const falhou = esperandoEnvio && codigosRuins.length > 0 && !jaBanidoPermanente;

  const topo = [
    [punicao.msgDiscord?.acusado && `👤 **Acusado:** ${String(punicao.msgDiscord.acusado).slice(0, 200)}`,
      punicao.aceitoPor?.nome && `✅ **Aceita por:** ${punicao.aceitoPor.nome}`].filter(Boolean).join('  ·  '),
    '',
    situacao,
    esperandoEnvio && punicao.alertaAceite && alvos.some(a => !a.regra) && `⚠️ ${punicao.alertaAceite}`,
    teste && punicao.status !== 'cancelada' && '🧪 Modo teste ligado: a gamemode só simula, nada é aplicado.',
    punicao.msgDiscord?.link && `🔗 [Abrir denúncia](${punicao.msgDiscord.link})`
  ].filter(linha => linha !== false && linha !== null && linha !== undefined);

  const titulo = jaBanidoPermanente ? '🔨 Conta já banida'
    : semJogo ? '✅ Aceita sem ir ao jogo'
    : falhou ? '🔁 Punição não aplicada'
      : { aceita: '🎮 Punição esperando envio ao jogo', executando: '📤 Punição enviada ao jogo', aplicada: '✅ Punição aplicada no jogo', cancelada: '🚫 Punição cancelada' }[punicao.status]
        || '🎮 Punição para o jogo';
  const embed = new EmbedBuilder()
    .setColor(jaBanidoPermanente ? '#C0392B' : falhou ? '#E67E22' : { aceita: '#F1C40F', executando: '#3498DB', aplicada: '#2ECC71', cancelada: '#7F8C8D' }[punicao.status] || '#2B2D31')
    .setTitle(titulo)
    .setDescription(topo.join('\n').replace(/^\n+/, '').slice(0, 4000))
    // Até 20 alvos em campos (o Discord aceita 25); o resto fica numa linha só.
    .addFields(blocos.slice(0, 20).map(b => ({ ...b, inline: blocos.length > 1 })))
    .setFooter({ text: `Punição ${punicao._id}${enviadoPor && punicao.status !== 'aceita' ? ` · enviada por ${enviadoPor}` : ''}` })
    .setTimestamp();
  if (blocos.length > 20) embed.addFields({ name: `e mais ${blocos.length - 20} jogador(es)`, value: 'Veja todos pelo Editar.' });
  if (codigosRuins.length && !jaBanidoPermanente) {
    embed.addFields({ name: 'ℹ️ Por que não foi aplicada', value: codigosRuins.map(c => `**${c}**: ${explicarCodigo(c)}`).join('\n').slice(0, 1024) });
  }

  const id = String(punicao._id);
  const botoes = [];
  if (punicao.status === 'aceita' && !jaBanidoPermanente) {
    botoes.push(
      new ButtonBuilder().setCustomId(BOTAO_ENVIAR + id).setLabel('Enviar ao jogo').setEmoji('🎮').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(BOTAO_EDITAR + id).setLabel('Editar').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(BOTAO_CANCELAR + id).setLabel('Cancelar').setEmoji('✖️').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(BOTAO_SEM_JOGO + id).setLabel('Sem ir ao jogo').setEmoji('✅').setStyle(ButtonStyle.Secondary)
    );
  } else if (punicao.status === 'executando' && punicao.executor === 'gamemode') {
    // A gamemode não respondeu: o responsável confere no jogo e decide aqui mesmo.
    if (pedidosDaVez.some(p => p.status === 'incerto')) {
      botoes.push(
        new ButtonBuilder().setCustomId(BOTAO_GM_APLICADA + id).setLabel('Foi aplicada').setEmoji('✅').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(BOTAO_GM_REAPLICAR + id).setLabel('Tentar novamente').setEmoji('🔁').setStyle(ButtonStyle.Primary)
      );
    }
    botoes.push(new ButtonBuilder().setCustomId(BOTAO_CANCELAR + id).setLabel('Cancelar envio').setEmoji('✖️').setStyle(ButtonStyle.Danger));
  }
  if (punicao.mensagens?.topicoPrivado && punicao.mensagens.topicoId) botoes.push(botaoSoltoEntrarNoTopico(punicao.mensagens.topicoId));
  const linhas = botoes.length ? [new ActionRowBuilder().addComponents(botoes.slice(0, 5))] : [];
  // Motivo fora da tabela com um parecido: botão próprio, numa linha nova (a primeira já tem 4 ou 5).
  const sugestoes = [...new Set(alvos.filter(a => !a.regra && a.sugestao).map(a => a.sugestao))];
  const foraDaTabela = alvos.some(a => !a.regra && a.motivo);
  const extras = [];
  if (punicao.status === 'aceita' && !jaBanidoPermanente && sugestoes.length) {
    const rotulo = sugestoes.length === 1 ? `Usar ${sugestoes[0]} e enviar` : 'Usar os motivos parecidos e enviar';
    extras.push(new ButtonBuilder().setCustomId(BOTAO_USAR_SUGESTAO + id).setLabel(rotulo.slice(0, 80)).setEmoji('💡').setStyle(ButtonStyle.Primary));
  }
  if (punicao.status === 'aceita' && !jaBanidoPermanente && foraDaTabela) {
    extras.push(new ButtonBuilder().setCustomId(BOTAO_CADASTRAR_MOTIVO + id).setLabel('Cadastrar motivo').setEmoji('📝').setStyle(ButtonStyle.Secondary));
  }
  if (extras.length) linhas.push(new ActionRowBuilder().addComponents(extras));
  return { embeds: [embed], components: linhas };
}

async function canalDoRelatorio(client, guildId) {
  const config = await getConfig(guildId).catch(() => null);
  const canalId = config?.channels?.relatorioPunicoes || config?.channels?.log;
  const canal = canalId && client ? await client.channels.fetch(canalId).catch(() => null) : null;
  return canal?.send ? canal : null;
}

// Depois do aceite: posta o embed no Relatório de punições.
async function postarPunicaoGm(client, punicao, servidor) {
  if (!servidor) return null;
  const canal = await canalDoRelatorio(client, punicao.guildId);
  if (!canal) {
    log.warn(`Guild ${punicao.guildId}: sem canal de Relatório de punições (nem Log Admin) para o embed da gamemode.`);
    return null;
  }
  const nicks = await nicksConhecidos(punicao.guildId, alvosAtivos(punicao).map(a => a.contaId)).catch(() => new Map());
  const msg = await canal.send({ ...montarMensagemGm(punicao, [], servidor, nicks), allowedMentions: { parse: [] } });
  await PontePunicao.updateOne({ _id: punicao._id }, { $set: { mensagemGm: { canalId: canal.id, msgId: msg.id } } });
  return msg;
}

// Refaz o embed com o estado atual do banco (resultado da gamemode, edição, cancelamento).
async function atualizarMensagemGm(client, punicaoId) {
  if (!client) return;
  const punicao = await PontePunicao.findById(punicaoId).lean();
  const { canalId, msgId } = punicao?.mensagemGm || {};
  if (!canalId || !msgId) return;
  const [pedidos, servidor] = await Promise.all([
    PontePedidoGm.find({ punicaoId }).lean(),
    PonteServidor.findOne({ guildId: punicao.guildId }).lean()
  ]);
  const nicks = await nicksConhecidos(punicao.guildId, alvosAtivos(punicao).map(a => a.contaId)).catch(() => new Map());
  const canal = await client.channels.fetch(canalId).catch(() => null);
  const msg = canal?.messages ? await canal.messages.fetch(msgId).catch(() => null) : null;
  // Aplicada: o aviso "Punição aplicada" (avisoOrganizacao) já está no canal com
  // todos os dados; este embed sai para não repetir.
  // Aplicada (pela gamemode ou sem ir ao jogo): o aviso de aplicada já está no canal.
  if (punicao.status === 'aplicada') {
    if (msg) await msg.delete().catch(e => log.warn('Falha ao apagar o embed da gamemode', e?.message));
    await PontePunicao.updateOne({ _id: punicao._id }, { $unset: { mensagemGm: 1 } }).catch(() => {});
    return;
  }
  await msg?.edit(montarMensagemGm(punicao, pedidos, servidor, nicks)).catch(async (e) => {
    // Mensagem apagada (por alguém ou por outra atualização ao mesmo tempo): esquece o embed
    // em vez de tentar editar de novo a cada resposta da gamemode.
    if (e?.code === 10008) {
      await PontePunicao.updateOne({ _id: punicao._id, 'mensagemGm.msgId': msgId }, { $unset: { mensagemGm: 1 } }).catch(() => {});
      return;
    }
    log.warn('Falha ao editar o embed da gamemode', e?.message);
  });
}

const auditar = (acao, punicao, staff, detalhes = null) => PonteUso.create({
  guildId: punicao.guildId, acao, punicaoId: punicao._id, detalhes: { por: staff?.id || '', nome: staff?.nome || '', ...(detalhes || {}) }
}).catch(() => {});

async function servidorGm(guildId) {
  const servidor = await PonteServidor.findOne({ guildId: String(guildId), ativo: true }).lean();
  if (!servidor) return { erro: 'A ponte com o jogo não está ativa neste servidor.' };
  return { servidor };
}

// Nome no jogo de cada conta: o último que a gamemode confirmou ao aplicar ou, sem isso, o do
// nick do Discord de quem tem a conta ("nome_no_jogo 1234"). Só nomes que a gamemode aceita.
async function nicksConhecidos(guildId, contas) {
  const lista = [...new Set(contas.map(Number).filter(c => c > 0))];
  const mapa = new Map();
  if (!lista.length) return mapa;
  const confirmados = await PontePedidoGm.find({ guildId: String(guildId), conta: { $in: lista }, 'resultado.nome': { $nin: ['', null] } }, { conta: 1, 'resultado.nome': 1 })
    .sort({ criadoEm: -1 }).limit(200).lean().catch(() => []);
  for (const p of confirmados) if (!mapa.has(p.conta) && RE_NICK.test(p.resultado.nome)) mapa.set(p.conta, p.resultado.nome);
  const faltam = lista.filter(c => !mapa.has(c));
  if (faltam.length) {
    const usuarios = await Usuario.find({ guildId: String(guildId), conta: { $in: faltam.map(String) } }, { conta: 1, nickname: 1 })
      .sort({ updatedAt: -1 }).lean().catch(() => []);
    for (const u of usuarios) {
      const nome = String(u.nickname || '').replace(/\s+\d+\s*$/, '').trim();
      if (!mapa.has(Number(u.conta)) && RE_NICK.test(nome)) mapa.set(Number(u.conta), nome);
    }
  }
  return mapa;
}

// Botão "Enviar ao jogo": cria um pedido por alvo e tira a punição da fila de envio.
async function enviarAoJogo({ client = null, punicaoId, guildId, staff }) {
  const { servidor, erro } = await servidorGm(guildId);
  if (erro) {
    await atualizarMensagemGm(client, punicaoId).catch(() => {});
    return { erro };
  }
  const punicao = await PontePunicao.findOne({ _id: punicaoId, guildId: String(guildId) }).lean();
  if (!punicao) return { erro: 'Punição não encontrada.' };
  if (punicao.status !== 'aceita') return { erro: 'Esta punição não está mais esperando envio.' };
  // Sem jogador (ID do aceite com espaço, vírgula...): tenta remontar com o ID do aceite.
  if (!alvosAtivos(punicao).length) {
    const refeita = await require('./aceite').refazerJogadores(client, punicao).catch(() => null);
    if (!refeita) return { erro: 'A punição não tem jogador e o ID do aceite não deu para ler. Use o Editar para adicionar o jogador.' };
    return enviarAoJogo({ client, punicaoId, guildId, staff });
  }
  const alvos = alvosAtivos(punicao);

  const nicks = await nicksConhecidos(punicao.guildId, alvos.map(a => a.contaId));
  const montados = alvos.map(a => pedidoDoAlvo(a, servidor, nicks.get(Number(a.contaId))));
  const falha = montados.find(m => m.erro);
  if (falha) return { erro: falha.erro };

  // Só sai de "aceita" uma vez: um segundo clique perde a corrida.
  const tomada = await PontePunicao.findOneAndUpdate(
    { _id: punicao._id, status: 'aceita', versao: punicao.versao },
    { $set: { status: 'executando', executor: 'gamemode', executandoDesde: null }, $inc: { versao: 1 } },
    { returnDocument: 'after' }
  ).lean();
  if (!tomada) return { erro: 'A punição mudou ou já foi enviada. Confira o embed.' };

  const anteriores = await PontePedidoGm.find({ punicaoId: punicao._id }, { alvoId: 1, rodada: 1 }).lean();
  const rodadaDe = (alvoId) => 1 + Math.max(0, ...anteriores.filter(p => String(p.alvoId) === String(alvoId)).map(p => p.rodada));
  const aprovadoPor = nomeParaGamemode(staff.nome);
  const agora = Date.now();
  let lista = [];
  try {
    const docs = montados.map(({ pedido }, i) => ({
      ...pedido,
      punicaoId: punicao._id,
      denunciaId: punicao.denunciaId,
      guildId: punicao.guildId,
      rodada: rodadaDe(pedido.alvoId),
      aprovadoPor,
      teste: limitesDe(servidor).modoTeste,
      confirmadoPor: [{ id: String(staff.id), nome: String(staff.nome || '').slice(0, 64), em: new Date(agora) }],
      status: 'aprovado',
      // Mesma ordem dos alvos na entrega.
      criadoEm: new Date(agora + i * 10)
    }));
    // Conta com ban do bot ainda valendo: desbane e bane de novo com o total e o motivo novo,
    // em vez de pedir para somar (a gamemode somaria os dias e manteria o motivo antigo).
    lista = await require('./trocaDeBan').prepararTrocas(docs, { limites: limitesDe(servidor), agora });
    await PontePedidoGm.insertMany(lista);
  } catch (error) {
    // Nada foi para a gamemode: a punição volta a esperar envio (o desban da troca, que fica
    // fora da punição, também é cancelado).
    await PontePedidoGm.updateMany({ punicaoId: punicao._id, status: { $in: ['aprovado', 'aguardando'] } }, { $set: { status: 'cancelado' } }).catch(() => {});
    const desbans = lista.filter(d => d.troca && d.tipo === 'desbanir').map(d => d._id);
    if (desbans.length) await PontePedidoGm.updateMany({ _id: { $in: desbans }, status: 'aprovado' }, { $set: { status: 'cancelado' } }).catch(() => {});
    await PontePunicao.updateOne({ _id: punicao._id, status: 'executando' }, { $set: { status: 'aceita', executor: '' }, $inc: { versao: 1 } }).catch(() => {});
    log.error('Falha ao criar os pedidos da gamemode', error);
    return { erro: 'Não foi possível criar os pedidos. Tente de novo.' };
  }

  await auditar('gm_enviar', punicao, staff, { alvos: montados.length, teste: limitesDe(servidor).modoTeste });
  await atualizarMensagemGm(client, punicao._id).catch(() => {});
  return { ok: true, punicao: tomada, pedidos: montados.length, teste: limitesDe(servidor).modoTeste };
}

// Botão "Cancelar": antes do envio, a punição não vai para o jogo; depois, cancela
// o que a gamemode ainda não buscou (o que já foi entregue espera a resposta).
// Sem nada aplicado nem com a gamemode, a denúncia volta para a Cadeia Staff como
// antes do aceite (Aceitar e Recusar de novo); aceitar outra vez reabre e envia.
async function cancelarGm({ client = null, punicaoId, guildId, staff }) {
  const punicao = await PontePunicao.findOne({ _id: punicaoId, guildId: String(guildId) }).lean();
  if (!punicao) return { erro: 'Punição não encontrada.' };

  if (punicao.status === 'aceita') {
    const cancelada = await PontePunicao.findOneAndUpdate(
      { _id: punicao._id, status: 'aceita' }, { $set: { status: 'cancelada' }, $inc: { versao: 1 } }, { returnDocument: 'after' }
    ).lean();
    if (!cancelada) return { erro: 'A punição mudou. Confira o embed.' };
    const voltouParaCadeia = await require('./aceite').voltarParaCadeiaStaff(client, cancelada).catch(() => false);
    if (!voltouParaCadeia) require('./aceite').limparAguardando(client, cancelada).catch(() => {});
    await auditar('gm_cancelar', punicao, staff, { etapa: 'antes_do_envio', voltouParaCadeia });
    await atualizarMensagemGm(client, punicao._id).catch(() => {});
    return { ok: true, status: 'cancelada', voltouParaCadeia };
  }

  if (punicao.status !== 'executando' || punicao.executor !== 'gamemode') return { erro: 'Esta punição não pode mais ser cancelada por aqui.' };
  // Troca de motivo do ban: cancela o desban junto, se a gamemode ainda não buscou. Se já
  // buscou, o ban continua (senão o jogador ficaria desbanido sem o ban novo).
  let cancelados = 0;
  for (const ban of await PontePedidoGm.find({ punicaoId: punicao._id, status: 'aguardando' }, { esperaPedidoId: 1 }).lean()) {
    const desban = await PontePedidoGm.updateOne({ _id: ban.esperaPedidoId, status: 'aprovado' }, { $set: { status: 'cancelado' } });
    if (desban.modifiedCount) cancelados += (await PontePedidoGm.updateOne({ _id: ban._id, status: 'aguardando' }, { $set: { status: 'cancelado' } })).modifiedCount;
  }
  const { modifiedCount: canceladosAgora } = await PontePedidoGm.updateMany({ punicaoId: punicao._id, status: 'aprovado' }, { $set: { status: 'cancelado' } });
  const modifiedCount = cancelados + canceladosAgora;
  const emAndamento = await PontePedidoGm.countDocuments({ punicaoId: punicao._id, status: { $in: ['entregue', 'incerto', 'aguardando'] } });
  await fecharPunicaoSePronta({ client, punicaoId: punicao._id });
  // Tudo cancelado antes da gamemode buscar: a punição fica cancelada e a denúncia volta
  // para a Cadeia Staff. Sem mensagem da Cadeia Staff (ex.: /tempban), volta a esperar envio.
  let voltouParaCadeia = false;
  if (!emAndamento) {
    const devolvida = await PontePunicao.findOne({ _id: punicao._id, status: 'aceita' }).lean();
    if (devolvida && await require('./aceite').voltarParaCadeiaStaff(client, devolvida).catch(() => false)) {
      voltouParaCadeia = Boolean(await PontePunicao.findOneAndUpdate(
        { _id: punicao._id, status: 'aceita', versao: devolvida.versao }, { $set: { status: 'cancelada' }, $inc: { versao: 1 } }
      ).lean());
    }
  }
  await auditar('gm_cancelar', punicao, staff, { etapa: 'depois_do_envio', cancelados: modifiedCount, emAndamento, voltouParaCadeia });
  await atualizarMensagemGm(client, punicao._id).catch(() => {});
  return { ok: true, cancelados: modifiedCount, emAndamento, voltouParaCadeia };
}

// Botão "Sem ir ao jogo" (ou o painel da ponte): a denúncia continua aceita, mas a punição
// não vai para a gamemode (já foi aplicada à mão, ou não precisa) e não volta à Cadeia Staff.
async function aceitarSemJogo({ client = null, punicaoId, guildId, staff }) {
  const nome = String(staff?.nome || staff?.id || 'responsável').slice(0, 60);
  const fechada = await PontePunicao.findOneAndUpdate(
    { _id: punicaoId, guildId: String(guildId), status: 'aceita' },
    { $set: { status: 'aplicada', executor: '', executandoDesde: null, aplicadaEm: new Date(), aplicadaPor: { instalacaoId: null, nomePc: `${SEM_JOGO}${nome}` } }, $inc: { versao: 1 } },
    { returnDocument: 'after' }
  ).lean();
  if (!fechada) return { erro: 'Esta punição não está mais esperando envio.' };
  await auditar('editar', fechada, staff, { sub: 'sem_jogo' });
  // Registro de cada jogador como aplicado (histórico e "Punições no jogo"), com o nome e a
  // organização que a gamemode já tinha informado numa tentativa anterior, se houver.
  const pedidos = await PontePedidoGm.find({ punicaoId: fechada._id }).sort({ rodada: -1 }).lean();
  const itens = alvosAtivos(fechada).map(a => {
    const ultimo = pedidos.find(p => String(p.alvoId) === String(a._id));
    return {
      alvoId: a._id, ok: true, comando: 'sem ir ao jogo', nome: ultimo?.resultado?.nome || '', organizacao: ultimo?.resultado?.organizacao || '',
      contaId: a.contaId || String(ultimo?.resultado?.conta || ''), pc: `${SEM_JOGO}${nome}`, em: new Date(),
      // A última tentativa foi simulada (modo teste): fica como simulada, fora do histórico.
      resposta: ultimo?.status === 'simulada' ? 'SIMULADA' : ''
    };
  });
  const comResultado = itens.length
    ? await PontePunicao.findOneAndUpdate({ _id: fechada._id }, { $push: { resultado: { $each: itens } } }, { returnDocument: 'after' }).lean()
    : fechada;
  require('./aceite').marcarAplicadaNoDiscord(client, comResultado, `➱ Aceita sem ir ao jogo (por ${nome})`).catch(() => {});
  // O mesmo aviso de punição aplicada no Relatório de punições; o embed de envio sai.
  await require('./avisoOrganizacao').avisarAplicadas(client, comResultado, itens, `${SEM_JOGO}${nome}`, { quemApertou: staff?.id }).catch(() => {});
  await atualizarMensagemGm(client, fechada._id).catch(() => {});
  return { ok: true };
}

// "Limpar fila" do painel da ponte: tira da fila todas as punições do servidor que esperam
// envio, sem ir ao jogo e sem voltar à Cadeia Staff (como o "Sem ir ao jogo" de cada uma).
async function limparFila({ client = null, guildId, staff }) {
  const lista = await PontePunicao.find({ guildId: String(guildId), status: 'aceita' }, { _id: 1 }).limit(200).lean();
  let tiradas = 0;
  for (const { _id } of lista) {
    if ((await aceitarSemJogo({ client, punicaoId: _id, guildId, staff }).catch(() => ({}))).ok) tiradas++;
  }
  return { tiradas };
}

// Modal de edição de um alvo: tipo, tempo, avisos e motivo. Passa pela mesma validação do aceite.
// Botão "Usar X e enviar": cada jogador com motivo fora da tabela e um parecido passa a usar
// o da tabela (tipo, tempo e avisos dela) e a punição vai para o jogo.
async function usarSugestaoEEnviar({ client = null, punicaoId, guildId, staff }) {
  const punicao = await PontePunicao.findOne({ _id: punicaoId, guildId: String(guildId) }).lean();
  if (!punicao || punicao.status !== 'aceita') return { erro: 'Esta punição não está mais esperando envio.' };
  const { tabela } = await require('./motivos').obterTabela();
  const { classificarMotivo } = require('./validacao');
  let trocados = 0;
  const alvos = (punicao.alvos || []).map(a => {
    if (a.removido || a.regra || !a.sugestao) return a;
    const c = classificarMotivo(a.sugestao, tabela);
    if (!c.regra || c.cmd === 'registro') return a;
    trocados++;
    return { ...a, motivo: a.sugestao, cmd: c.cmd, tempo: c.tempo, avisos: c.avisos, regra: c.regra, sugestao: '' };
  });
  if (!trocados) return { erro: 'Nenhum motivo parecido para usar (a tabela pode ter mudado). Use o Editar.' };
  const salva = await PontePunicao.findOneAndUpdate(
    { _id: punicao._id, status: 'aceita', versao: punicao.versao }, { $set: { alvos }, $inc: { versao: 1 } }, { returnDocument: 'after', runValidators: true }
  ).lean();
  if (!salva) return { erro: 'A punição mudou agora mesmo. Confira o embed e tente de novo.' };
  await auditar('editar', punicao, staff, { via: 'sugestao', trocados });
  const envio = await enviarAoJogo({ client, punicaoId: punicao._id, guildId: punicao.guildId, staff });
  if (envio.erro) await atualizarMensagemGm(client, punicao._id).catch(() => {});
  return envio.erro ? { erro: envio.erro, trocados } : { ...envio, trocados };
}

async function editarAlvoGm({ client = null, punicaoId, guildId, alvoId, versao, campos, staff }) {
  const { servidor, erro } = await servidorGm(guildId);
  if (erro) return { erro };
  const punicao = await PontePunicao.findOne({ _id: punicaoId, guildId: String(guildId) }).lean();
  if (!punicao || punicao.status !== 'aceita') return { erro: 'Esta punição não está mais esperando envio.' };
  if (punicao.versao !== versao) return { erro: 'A punição mudou enquanto você editava. Abra a edição de novo.' };
  // "novo": punição sem jogador (ID do aceite fora do formato); o modal traz a conta.
  const novo = alvoId === 'novo';
  const alvo = novo ? null : (punicao.alvos || []).find(a => String(a._id) === String(alvoId) && !a.removido);
  if (!novo && !alvo) return { erro: 'Alvo não encontrado.' };

  const cmd = String(campos.tipo || '').trim().toLowerCase();
  const tempo = Number(String(campos.tempo ?? '').trim());
  const avisos = Number(String(campos.avisos ?? '').trim() || 0);
  const regra = `editado por ${String(staff.nome || '').slice(0, 40)}`;
  // Vários IDs com "+": um jogador por conta; o motivo é separado por conta quando cita cada uma
  // ("1270101 CL + 360429 saav"), como no aceite.
  const contas = require('./validacao').separarContas(campos.conta);
  const porConta = novo ? require('./aceite').motivosPorAcusado(campos.motivo, contas) : new Map();
  const lista = novo
    ? [...(punicao.alvos || []), ...contas.map(c => ({ contaId: c, nick: '', cmd, tempo, avisos, motivo: porConta.get(c.toLowerCase()) || campos.motivo, regra }))]
    : punicao.alvos.map(a => (String(a._id) === String(alvoId) ? { ...a, cmd, tempo, avisos, motivo: campos.motivo, regra } : a));
  if (novo && !contas.length) return { erro: 'Informe o ID da conta do jogador.' };
  const validado = validarAlvos(lista);
  if (validado.erro) return { erro: validado.erro };
  const editado = novo ? validado.alvos[validado.alvos.length - 1] : validado.alvos.find(a => String(a._id) === String(alvoId));
  const previa = pedidoDoAlvo(editado, servidor);

  const salva = await PontePunicao.findOneAndUpdate(
    { _id: punicao._id, status: 'aceita', versao }, { $set: { alvos: validado.alvos }, $inc: { versao: 1 } }, { returnDocument: 'after', runValidators: true }
  ).lean();
  if (!salva) return { erro: 'A punição mudou enquanto você editava. Abra a edição de novo.' };
  await PonteUso.create({ guildId: punicao.guildId, acao: 'editar', punicaoId: punicao._id, detalhes: { via: 'discord_gm', por: staff.id, alvoId: String(alvoId) } }).catch(() => {});
  await atualizarMensagemGm(client, punicao._id).catch(() => {});
  return { ok: true, punicao: salva, aviso: previa.erro || '' };
}

module.exports = {
  BOTAO_USAR_SUGESTAO,
  BOTAO_CADASTRAR_MOTIVO,
  MODAL_CADASTRAR_MOTIVO,
  usarSugestaoEEnviar,
  BOTAO_ENVIAR,
  BOTAO_EDITAR,
  BOTAO_CANCELAR,
  BOTAO_SEM_JOGO,
  aceitarSemJogo,
  limparFila,
  BOTAO_GM_APLICADA,
  BOTAO_GM_REAPLICAR,
  MENU_ALVO,
  MODAL_ALVO,
  RE_MOTIVO_GM,
  motivoGmValido,
  descreverPunicao,
  pedidoDoAlvo,
  nicksConhecidos,
  montarMensagemGm,
  postarPunicaoGm,
  atualizarMensagemGm,
  canalDoRelatorio,
  enviarAoJogo,
  cancelarGm,
  editarAlvoGm,
  alvosAtivos
};
