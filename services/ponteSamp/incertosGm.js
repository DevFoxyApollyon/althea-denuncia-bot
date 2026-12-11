// Pedidos incertos da gamemode: entregues sem resposta (lease vencido) ou com
// ERRO_GAMEMODE/TIMEOUT_GAMEMODE. Não se sabe se foram aplicados, então nunca
// voltam sozinhos: o Log Admin recebe dois botões e um responsável decide.
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { agendar, agendado } = require('../../utils/agendador');
const PontePedidoGm = require('../../models/PontePedidoGm');
const PontePunicao = require('../../models/PontePunicao');
const PonteConexaoGm = require('../../models/PonteConexaoGm');
const PonteServidor = require('../../models/PonteServidor');
const PonteUso = require('../../models/PonteUso');
const mongoose = require('mongoose');
const { marcarIncertos, reenviarSozinho, podeReenviarSozinho, gamemodeSemResponder, registrarAplicada, fecharPunicaoSePronta } = require('./pedidosGm');
const { atualizarMensagemGm, canalDoRelatorio, descreverPunicao } = require('./discordGm');
const { nomeParaGamemode, motivoParaGamemode } = require('./protocoloGm');
const { motivoComSufixo } = require('./validacao');
const { LIMITES_GM_PADRAO } = require('./constantes');
const { ponteLigada } = require('./gestao');
const { getConfig } = require('../../utils/configCache');
const { Logger } = require('../../utils/logger');

const log = new Logger({ tag: 'PonteGamemode' });

const BOTAO_INCERTO_OK = 'ponte_gm_incerto_ok:';
const BOTAO_INCERTO_REENVIAR = 'ponte_gm_incerto_reenviar:';
const VERIFICAR_MS = 30 * 1000;
// Consulta da conta antes de reenviar: quanto tempo espera a gamemode responder a consulta.
const ESPERA_CONSULTA_MS = 5 * 60 * 1000;
const ALTHEA_CONSULTA = { id: 'althea', nome: 'Althea (consulta da conta)' };
// Reenvio pelo botão: gamemode lenta ainda pode responder depois do TIMEOUT. O botão só reenvia
// 10 min depois da entrega (ou o prazo do bot + 5 min, se for maior).
const ESPERA_REENVIO_MANUAL_MS = 10 * 60 * 1000;
const TIPOS_COM_CONSULTA = ['ban', 'cadeia'];
const reenvioLiberadoEm = (pedido) => {
  if (!pedido?.entregueEm) return 0;
  const prazoMs = (Number(pedido.leaseS) || 240) * 1000 + 5 * 60 * 1000;
  return new Date(pedido.entregueEm).getTime() + Math.max(ESPERA_REENVIO_MANUAL_MS, prazoMs);
};
const hora = (ms) => new Date(ms).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });


function mensagemDoIncerto(pedido, punicao, resolvido = null) {
  const embed = new EmbedBuilder()
    .setColor(resolvido ? '#7F8C8D' : '#F39C12')
    .setTitle('⚠️ Punição incerta na gamemode')
    .setDescription([
      `Não dá para saber se a gamemode aplicou **${descreverPunicao(pedido)}** em \`${pedido.conta || pedido.nick}\` (${pedido.motivo}).`,
      pedido.codigo ? `Último código: \`${pedido.codigo}\`.` : 'A gamemode buscou o pedido e não respondeu a tempo.',
      pedido.codigo === 'TIMEOUT_GAMEMODE' ? '-# A gamemode recebeu o pedido e não chamou `Althea_Concluir` no prazo. Ela pode estar só lenta: se a resposta chegar depois, este aviso se resolve sozinho. Se nenhum se resolve, o problema está no código da gamemode.' : '',
      'Confira no jogo e escolha abaixo. Nada é reenviado sozinho.',
      `-# O reenvio só libera às ${hora(reenvioLiberadoEm(pedido) || Date.now())} e consulta a conta antes: se ela já estiver punida, fica como aplicada.`,
      punicao?.msgDiscord?.link ? `🔗 [Abrir denúncia](${punicao.msgDiscord.link})` : '',
      resolvido ? `\n${resolvido}` : ''
    ].filter(Boolean).join('\n'))
    .setFooter({ text: `Pedido ${pedido._id}` })
    .setTimestamp();
  const components = resolvido ? [] : [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(BOTAO_INCERTO_OK + pedido._id).setLabel('Foi aplicada').setEmoji('✅').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(BOTAO_INCERTO_REENVIAR + pedido._id).setLabel('Não foi aplicada, reenviar').setEmoji('🔁').setStyle(ButtonStyle.Secondary)
  )];
  return { embeds: [embed], components };
}

// Avisa cada incerto ainda não avisado (um aviso por pedido) só no Relatório de
// punições (sem ele configurado, no Log Admin).
async function avisarIncertos(client, agora = Date.now()) {
  let avisados = 0;
  for (let i = 0; i < 20; i++) {
    const pedido = await PontePedidoGm.findOneAndUpdate(
      // O desbanir da troca de motivo não vai para o Log Admin: o ban que espera por ele sai do jeito antigo.
      { status: 'incerto', alertaIncertoEm: null, reenviarApos: null, tipo: { $ne: 'consultar' }, troca: { $ne: true } }, { $set: { alertaIncertoEm: new Date(agora) } }, { returnDocument: 'after' }
    ).lean();
    if (!pedido) break;
    try {
      const [config, punicao] = await Promise.all([getConfig(pedido.guildId).catch(() => null), PontePunicao.findById(pedido.punicaoId).lean()]);
      const relatorio = await canalDoRelatorio(client, pedido.guildId);
      atualizarMensagemGm(client, pedido.punicaoId).catch(() => {});
      const cargo = config?.roles?.responsavel_admin;
      const enviar = (canal) => canal.send({
        content: cargo ? `<@&${cargo}>` : undefined,
        ...mensagemDoIncerto(pedido, punicao),
        allowedMentions: { roles: cargo ? [cargo] : [] }
      });
      const $set = {};
      if (relatorio?.send) {
        const msg = await enviar(relatorio).catch(erro => { log.warn(`Aviso do incerto ${pedido._id} não foi para o Relatório de punições: ${erro.message}`); return null; });
        if (msg) $set.mensagemIncertoRelatorio = { canalId: relatorio.id, msgId: msg.id };
      }
      if (!Object.keys($set).length) {
        log.warn(`Incerto ${pedido._id} (guild ${pedido.guildId}) sem canal para avisar: configure o Relatório de punições ou o Log Admin.`);
        continue;
      }
      await PontePedidoGm.updateOne({ _id: pedido._id }, { $set });
      avisados += 1;
    } catch (erro) {
      log.warn(`Falha ao avisar pedido incerto ${pedido._id}: ${erro.message}`);
    }
  }
  return avisados;
}

// Pedido "consultar" que confere um pedido sem resposta (não é de nenhuma punição: ids próprios).
async function criarConsultaDoPedido(pedido, agora = Date.now()) {
  const consulta = await PontePedidoGm.create({
    punicaoId: new mongoose.Types.ObjectId(),
    alvoId: new mongoose.Types.ObjectId(),
    rodada: 1,
    guildId: pedido.guildId,
    tipo: 'consultar',
    conta: pedido.conta,
    nick: pedido.nick || '',
    tempo: 0,
    avisos: 0,
    somar: false,
    motivo: motivoParaGamemode(motivoComSufixo('CONSULTA')),
    aprovadoPor: 'Althea',
    teste: false,
    status: 'aprovado',
    verificaPedidoId: pedido._id,
    criadoEm: new Date(agora)
  });
  const marcado = await PontePedidoGm.updateOne(
    { _id: pedido._id, status: 'incerto', consultaPedidoId: null },
    { $set: { consultaPedidoId: consulta._id, reenviarApos: new Date(agora + ESPERA_CONSULTA_MS) } }
  );
  if (!marcado.modifiedCount) {
    await PontePedidoGm.deleteOne({ _id: consulta._id });
    return null;
  }
  return consulta;
}

// A consulta voltou: conta banida (ou presa, para cadeia) = a gamemode aplicou e não
// respondeu, então fica como aplicada, sem reenviar. Não banida = reenvia uma vez.
// Consulta recusada, com erro ou sem resposta = não reenvia; vai para o aviso de incerto.
// Devolve { decisao: 'aplicada' | 'reenviado' | 'conferir' } ou null (nada a decidir).
async function decidirDepoisDaConsulta({ client = null, consulta, agora = Date.now() }) {
  if (!consulta?.verificaPedidoId || consulta.status === 'aprovado') return null;
  const original = await PontePedidoGm.findOne({ _id: consulta.verificaPedidoId, status: 'incerto', consultaPedidoId: consulta._id }).lean();
  if (!original) return null;
  const r = consulta.resultado || {};
  const respondeu = ['aplicada', 'simulada'].includes(consulta.status) && typeof r.banido === 'boolean';
  const pelaStaff = original.reenvioPedidoPor;
  if (!respondeu) {
    await PontePedidoGm.updateOne({ _id: original._id, status: 'incerto' }, { $set: { reenviarApos: null } });
    if (pelaStaff) {
      log.warn(`Pedido ${original._id}: a consulta da conta ${original.conta} (reenvio pedido por ${pelaStaff.nome}) não deu resposta (${consulta.codigo || consulta.status}). Não reenviou: um novo clique em reenviar manda sem consulta.`);
      return { decisao: 'conferir' };
    }
    log.warn(`Pedido ${original._id}: a consulta da conta ${original.conta} não deu resposta (${consulta.codigo || consulta.status}). Não reenvia: confira no jogo e use os botões do aviso de pedido incerto.`);
    return { decisao: 'conferir' };
  }
  const pegou = original.tipo === 'cadeia' ? r.preso === true : r.banido === true;
  if (pegou) {
    const feito = await resolverIncerto({ client, pedidoId: original._id, guildId: original.guildId, staff: ALTHEA_CONSULTA, aplicada: true, agora });
    if (feito.erro) return null;
    log.warn(`Pedido ${original._id}: a consulta mostra a conta ${original.conta} ${original.tipo === 'cadeia' ? 'presa' : 'banida'} (${r.avisos ?? '?'} aviso(s)). Registrado como aplicado, sem reenviar.`);
    return { decisao: 'aplicada' };
  }
  if (pelaStaff) {
    const feito = await resolverIncerto({ client, pedidoId: original._id, guildId: original.guildId, staff: pelaStaff, aplicada: false, forcar: true, agora });
    if (feito.erro || !feito.novo) return null;
    log.warn(`Pedido ${original._id}: a consulta mostra a conta ${original.conta} sem ${original.tipo === 'cadeia' ? 'cadeia' : 'ban'}. Reenviado como pediu ${pelaStaff.nome} (pedido novo ${feito.novo._id}).`);
    return { decisao: 'reenviado', novo: feito.novo };
  }
  const novo = await reenviarSozinho(original, agora).catch(() => null);
  if (!novo) return null;
  log.warn(`Pedido ${original._id}: a consulta mostra a conta ${original.conta} sem ${original.tipo === 'cadeia' ? 'cadeia' : 'ban'}. Reenviado (pedido novo ${novo._id}).`);
  atualizarMensagemGm(client, original.punicaoId).catch(() => {});
  return { decisao: 'reenviado', novo };
}

// Um ciclo do job: lease vencido vira incerto e todo incerto novo é avisado.
async function verificarIncertos(client, agora = Date.now()) {
  if (!ponteLigada()) return { marcados: 0, avisados: 0 };
  const marcados = await marcarIncertos(agora);
  // TIMEOUT cuja espera por resposta atrasada acabou: vai de novo agora.
  const esperando = await PontePedidoGm.find({ status: 'incerto', reenviarApos: { $ne: null, $lte: new Date(agora) } }).limit(50).lean();
  // Prazo vencido sem resposta: a primeira tentativa vai de novo sozinha.
  for (const pedido of [...esperando, ...marcados]) {
    // Reenvio pedido pela staff cuja consulta não voltou: não reenvia; um novo clique reenvia sem consulta.
    if (pedido.reenvioPedidoPor && pedido.consultaPedidoId) {
      await PontePedidoGm.updateOne({ _id: pedido.consultaPedidoId, status: 'aprovado' }, { $set: { status: 'cancelado' } }).catch(() => {});
      await PontePedidoGm.updateOne({ _id: pedido._id, status: 'incerto' }, { $set: { reenviarApos: null } });
      log.warn(`Pedido ${pedido._id}: a consulta da conta ${pedido.conta} (reenvio pedido por ${pedido.reenvioPedidoPor.nome}) não voltou da gamemode. Não reenviou: um novo clique em reenviar manda sem consulta.`);
      continue;
    }
    // A gamemode passou a só devolver TIMEOUT enquanto este esperava: não reenvia, vai para o aviso de incerto.
    if (await gamemodeSemResponder(pedido.conexaoId).catch(() => false)) {
      await PontePedidoGm.updateOne({ _id: pedido._id, status: 'incerto' }, { $set: { reenviarApos: null } });
      log.warn(`Pedido ${pedido._id}: reenvio automático segurado (a gamemode está só devolvendo TIMEOUT). Confira no jogo e use os botões do aviso de pedido incerto.`);
      continue;
    }
    // Antes de reenviar, pergunta à gamemode como a conta está: se a punição já pegou (a
    // gamemode aplicou e só não respondeu), não pune de novo. Sem a consulta, não reenvia.
    if (podeReenviarSozinho(pedido) && pedido.conta > 0) {
      if (!pedido.consultaPedidoId) {
        const consulta = await criarConsultaDoPedido(pedido, agora).catch(() => null);
        if (consulta) {
          log.warn(`Pedido ${pedido._id} sem resposta da gamemode: consultando a conta ${pedido.conta} antes de reenviar (consulta ${consulta._id}).`);
          continue;
        }
      } else {
        await PontePedidoGm.updateOne({ _id: pedido.consultaPedidoId, status: 'aprovado' }, { $set: { status: 'cancelado' } }).catch(() => {});
        await PontePedidoGm.updateOne({ _id: pedido._id, status: 'incerto' }, { $set: { reenviarApos: null } });
        log.warn(`Pedido ${pedido._id}: a consulta da conta ${pedido.conta} não voltou da gamemode. Não reenvia: confira no jogo e use os botões do aviso de pedido incerto.`);
        continue;
      }
    }
    const novo = await reenviarSozinho(pedido, agora).catch(() => null);
    if (novo) {
      log.warn(`Pedido ${pedido._id} sem resposta da gamemode no prazo: reenviado sozinho (pedido novo ${novo._id}).`);
      atualizarMensagemGm(client, pedido.punicaoId).catch(() => {});
    }
  }
  const avisados = await avisarIncertos(client, agora);
  // Troca de motivo do ban: ban esperando um desban que não respondeu sai do jeito antigo.
  await require('./trocaDeBan').liberarEsperasVencidas(agora).catch(erro => log.warn(`Troca de motivo do ban: ${erro.message}`));
  return { marcados: marcados.length, avisados };
}

async function fecharAviso(client, pedido, punicao, texto) {
  if (!client) return;
  for (const { canalId, msgId } of [pedido.mensagemIncerto, pedido.mensagemIncertoRelatorio].map(m => m || {})) {
    if (!canalId || !msgId) continue;
    const canal = await client.channels.fetch(canalId).catch(() => null);
    const msg = canal?.messages ? await canal.messages.fetch(msgId).catch(() => null) : null;
    await msg?.edit(mensagemDoIncerto(pedido, punicao, texto)).catch(() => {});
  }
}

// A punição foi aplicada (pela gamemode ou pelo botão): os avisos de
// incerto dela saem do Relatório de punições e do Log Admin, porque o aviso da
// aplicação já está no canal.
async function apagarAvisosDeIncerto(client, punicaoId) {
  const pedidos = await PontePedidoGm.find(
    { punicaoId, $or: [{ 'mensagemIncerto.msgId': { $nin: ['', null] } }, { 'mensagemIncertoRelatorio.msgId': { $nin: ['', null] } }] },
    { mensagemIncerto: 1, mensagemIncertoRelatorio: 1 }
  ).lean();
  for (const pedido of pedidos) {
    await PontePedidoGm.updateOne({ _id: pedido._id }, { $unset: { mensagemIncerto: 1, mensagemIncertoRelatorio: 1 } });
    if (!client) continue;
    for (const { canalId, msgId } of [pedido.mensagemIncerto, pedido.mensagemIncertoRelatorio].map(m => m || {})) {
      if (!canalId || !msgId) continue;
      const canal = await client.channels.fetch(canalId).catch(() => null);
      const msg = canal?.messages ? await canal.messages.fetch(msgId).catch(() => null) : null;
      await msg?.delete().catch(() => {});
    }
  }
  return pedidos.length;
}

// Botões do Log Admin. aplicada=true: "Foi aplicada"; false: "Não foi aplicada, reenviar".
// Reenviar (sem forcar): espera a resposta atrasada (reenvioLiberadoEm) e, para ban/cadeia com ID,
// consulta a conta antes. Devolve { consultando: true } e decidirDepoisDaConsulta termina.
async function resolverIncerto({ client = null, pedidoId, guildId, staff, aplicada, forcar = false, agora = Date.now() }) {
  const resolvidoPor = { id: String(staff.id), nome: String(staff.nome || '').slice(0, 64), em: new Date(agora) };
  if (!aplicada && !forcar) {
    const atual = await PontePedidoGm.findOne({ _id: pedidoId, guildId: String(guildId), status: 'incerto' }).lean();
    if (!atual) return { erro: 'Este pedido não está mais incerto (a gamemode respondeu ou alguém já resolveu).' };
    const liberado = reenvioLiberadoEm(atual);
    if (agora < liberado) {
      return { erro: `A gamemode pode estar só lenta e a resposta ainda pode chegar. O reenvio libera às ${hora(liberado)}. Se já conferiu no jogo e a punição está lá, use "Foi aplicada".` };
    }
    if (TIPOS_COM_CONSULTA.includes(atual.tipo) && atual.conta > 0) {
      const consulta = atual.consultaPedidoId ? await PontePedidoGm.findById(atual.consultaPedidoId, { status: 1 }).lean() : null;
      if (consulta && ['aprovado', 'entregue'].includes(consulta.status)) {
        return { erro: `Já tem uma consulta da conta ${atual.conta} em andamento${atual.reenvioPedidoPor ? ` (pedida por ${atual.reenvioPedidoPor.nome})` : ''}. Espere a resposta da gamemode.` };
      }
      if (!atual.consultaPedidoId) {
        const nova = await criarConsultaDoPedido(atual, agora);
        if (!nova) return { erro: 'Alguém já está resolvendo este pedido.' };
        await PontePedidoGm.updateOne({ _id: atual._id }, { $set: { reenvioPedidoPor: resolvidoPor } });
        await PonteUso.create({
          guildId: atual.guildId, acao: 'gm_incerto_consultar', punicaoId: atual.punicaoId,
          detalhes: { pedidoId: String(atual._id), consultaId: String(nova._id), por: resolvidoPor.id, nome: resolvidoPor.nome }
        }).catch(() => {});
        log.warn(`Pedido ${atual._id}: ${resolvidoPor.nome} pediu reenvio; consultando a conta ${atual.conta} antes (consulta ${nova._id}).`);
        return { ok: true, consultando: true, pedido: atual, consulta: nova };
      }
      // A consulta já rodou e não decidiu (sem resposta): reenvia como pedido.
    }
  }
  const pedido = await PontePedidoGm.findOneAndUpdate(
    { _id: pedidoId, guildId: String(guildId), status: 'incerto' },
    { $set: { status: aplicada ? 'aplicada' : 'cancelado', resolvidoPor } },
    { returnDocument: 'after' }
  ).lean();
  if (!pedido) return { erro: 'Este pedido não está mais incerto (a gamemode respondeu ou alguém já resolveu).' };

  let novo = null;
  if (aplicada) {
    const conexao = (pedido.conexaoId && await PonteConexaoGm.findById(pedido.conexaoId, { nome: 1 }).lean()) || { nome: 'gamemode' };
    if (!['desbanir', 'soltar'].includes(pedido.tipo)) await registrarAplicada(pedido, { nome: `${conexao.nome} (confirmado por ${resolvidoPor.nome})` }, pedido.resultado || {}, agora);
    await fecharPunicaoSePronta({ client, punicaoId: pedido.punicaoId, conexao, agora });
  } else {
    // Pedido novo (rodada + 1) para o mesmo alvo, aprovado por quem confirmou.
    const servidor = await PonteServidor.findOne({ guildId: pedido.guildId }, { gm: 1 }).lean();
    const ultimo = await PontePedidoGm.findOne({ punicaoId: pedido.punicaoId, alvoId: pedido.alvoId }).sort({ rodada: -1 }).lean();
    novo = await PontePedidoGm.create({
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
      somar: pedido.somar,
      motivo: pedido.motivo,
      aprovadoPor: nomeParaGamemode(staff.nome),
      teste: (servidor?.gm?.modoTeste ?? LIMITES_GM_PADRAO.modoTeste) === true,
      confirmadoPor: [resolvidoPor],
      status: 'aprovado',
      criadoEm: new Date(agora)
    });
  }

  await PonteUso.create({
    guildId: pedido.guildId,
    acao: aplicada ? 'gm_incerto_ok' : 'gm_incerto_reenviar',
    punicaoId: pedido.punicaoId,
    detalhes: { pedidoId: String(pedido._id), por: resolvidoPor.id, nome: resolvidoPor.nome, novoPedidoId: novo ? String(novo._id) : null }
  }).catch(() => {});

  const punicao = await PontePunicao.findById(pedido.punicaoId).lean();
  await fecharAviso(client, pedido, punicao, aplicada
    ? `✅ Marcada como aplicada por **${resolvidoPor.nome}**.`
    : `🔁 Reenviada por **${resolvidoPor.nome}** (pedido novo \`${novo._id}\`).`);
  atualizarMensagemGm(client, pedido.punicaoId).catch(() => {});
  return { ok: true, pedido, novo };
}

// Botões do embed no Relatório de punições: resolve de uma vez todos os pedidos
// incertos da punição. "Foi aplicada" registra como aplicados. "Tentar novamente"
// manda de novo para a gamemode (pedido novo).
async function resolverIncertosDaPunicao({ client = null, punicaoId, guildId, staff, aplicada, agora = Date.now() }) {
  guildId = String(guildId);
  const incertos = await PontePedidoGm.find({ punicaoId, guildId, status: 'incerto' }, { _id: 1 }).lean();
  if (!incertos.length) return { erro: 'Esta punição não tem pedido esperando confirmação (a gamemode respondeu ou alguém já resolveu).' };

  let resolvidos = 0;
  let consultando = 0;
  let primeiroErro = null;
  for (const { _id } of incertos) {
    const r = await resolverIncerto({ client, pedidoId: _id, guildId, staff, aplicada, agora });
    if (r.consultando) consultando += 1;
    else if (r.ok) resolvidos += 1;
    else primeiroErro ||= r.erro;
  }
  if (!resolvidos && !consultando) return { erro: primeiroErro || 'Alguém já resolveu estes pedidos.' };
  return { ok: true, resolvidos, consultando, destino: aplicada ? null : 'gamemode' };
}

// Resposta da gamemode que chegou depois do TIMEOUT: o aviso de incerto daquele pedido fecha.
async function fecharAvisoAtrasado(client, pedido) {
  if (!pedido?.mensagemIncerto?.msgId && !pedido?.mensagemIncertoRelatorio?.msgId) return;
  const punicao = await PontePunicao.findById(pedido.punicaoId).lean().catch(() => null);
  await fecharAviso(client, pedido, punicao, `✅ A gamemode respondeu depois do prazo: **${pedido.status}** (\`${pedido.codigo}\`). Nada a fazer.`);
}

function iniciarJobGamemode(client) {
  if (agendado('incertosGm') || !ponteLigada()) return;
  agendar('incertosGm', () => verificarIncertos(client).catch(erro => log.warn('Verificação de pedidos incertos falhou: ' + erro.message)), VERIFICAR_MS);
  log.info('Verificação de pedidos incertos da gamemode ligada (a cada 30 s).');
}

module.exports = {
  BOTAO_INCERTO_OK,
  BOTAO_INCERTO_REENVIAR,
  resolverIncertosDaPunicao,
  apagarAvisosDeIncerto,
  mensagemDoIncerto,
  avisarIncertos,
  verificarIncertos,
  decidirDepoisDaConsulta,
  ESPERA_CONSULTA_MS,
  ESPERA_REENVIO_MANUAL_MS,
  reenvioLiberadoEm,
  fecharAvisoAtrasado,
  resolverIncerto,
  iniciarJobGamemode
};
