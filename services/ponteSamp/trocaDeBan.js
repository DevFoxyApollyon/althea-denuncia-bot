// Troca de motivo de um ban que já existe.
//
// Quando a conta já está banida, a gamemode soma os dias ao ban atual ("somar") e, no código
// de muitas gamemodes, mantém o motivo antigo: o jogador banido por RUSH e depois por KOS + CL
// fica com o tempo somado e o motivo RUSH. Para o motivo ficar certo, o bot faz a troca ele
// mesmo, quando a conta tem um ban DELE ainda valendo (sabe pelo histórico de pedidos):
//   1. manda desbanir a conta (sem tirar avisos);
//   2. o ban novo espera ("aguardando") até a gamemode confirmar o desban;
//   3. aí sai o ban novo, sem somar, com os dias que faltavam + os dias novos e o motivo novo.
// Se o desban não der certo, o ban sai como antes (só os dias novos, somando): a punição não
// se perde. Bans que a staff deu direto no jogo o bot não conhece: nesses, continua somando.
// O motivo do ban novo junta o anterior com o novo ("RUSH + KOS + CL [DC]"), para o jogo
// mostrar sempre os dois. Ban novo permanente em conta com ban de dias do bot também troca
// (desbane e bane permanente); conta que já tem permanente do bot não troca.
const mongoose = require('mongoose');
const PontePedidoGm = require('../../models/PontePedidoGm');
const { SUFIXO_MOTIVO } = require('./constantes');
const { motivoComSufixo } = require('./validacao');
const { motivoParaGamemode } = require('./protocoloGm');

const DIA_MS = 24 * 60 * 60 * 1000;
const MOTIVO_DESBAN = 'Troca de motivo do ban';
// Desban sem resposta (incerto, gamemode fora) por mais disto: o ban sai do jeito antigo.
const ESPERA_MAXIMA_MS = 15 * 60 * 1000;

// Partes de um motivo, sem a marca [DC]: "KOS + CL [DC]" vira ["KOS", "CL"].
function partesDoMotivo(motivo) {
  const sufixo = new RegExp(`\\s*${SUFIXO_MOTIVO.replace(/[[\]]/g, '\\$&')}\\s*$`, 'i');
  return String(motivo || '').replace(sufixo, '').split('+').map(t => t.trim()).filter(Boolean);
}

// Motivo do ban da troca: o anterior + o novo, sem repetir, no formato da gamemode (até 60,
// com [DC]). Não cabendo, saem primeiro as partes mais antigas do anterior; o novo fica inteiro.
function juntarMotivos(anterior, novo) {
  const novas = partesDoMotivo(novo);
  const vistas = new Set(novas.map(t => t.toUpperCase()));
  const antigas = partesDoMotivo(anterior).filter(t => {
    const chave = t.toUpperCase();
    if (vistas.has(chave)) return false;
    vistas.add(chave);
    return true;
  });
  const limite = 60 - SUFIXO_MOTIVO.length - 1;
  while (antigas.length && [...antigas, ...novas].join(' + ').length > limite) antigas.shift();
  return motivoParaGamemode(motivoComSufixo([...antigas, ...novas].join(' + ') || novo));
}

// Ban do bot ainda valendo na conta, pelo histórico de pedidos aplicados neste servidor.
// Devolve null (sem ban ativo do bot) ou { permanente, fim, restanteDias, motivo } (motivo do
// último ban do bot, que é o que está no jogo).
async function banAtivoDoBot({ guildId, conta, agora = Date.now() }) {
  if (!conta) return null;
  const eventos = await PontePedidoGm.find(
    { guildId: String(guildId), conta: Number(conta), status: 'aplicada', tipo: { $in: ['ban', 'desbanir'] }, teste: { $ne: true }, respondidoEm: { $ne: null } },
    { tipo: 1, tempo: 1, motivo: 1, respondidoEm: 1 }
  ).sort({ respondidoEm: 1 }).lean();
  let fim = 0;
  let permanente = false;
  let motivo = '';
  for (const e of eventos) {
    const em = new Date(e.respondidoEm).getTime();
    if (e.tipo === 'desbanir') { fim = 0; permanente = false; motivo = ''; continue; }
    motivo = e.motivo || motivo;
    if (Number(e.tempo) === 0) { permanente = true; continue; }
    // Ban com dias: soma ao que ainda valia (é o que a gamemode faz com "somar").
    fim = Math.max(fim, em) + Number(e.tempo) * DIA_MS;
  }
  if (permanente) return { permanente: true, fim: Infinity, restanteDias: Infinity, motivo };
  if (fim <= agora) return null;
  return { permanente: false, fim, restanteDias: Math.max(1, Math.round((fim - agora) / DIA_MS)), motivo };
}

// Pedido de desbanir da troca: só tira o ban (avisos 0) e não vai para o Relatório.
function pedidoDeDesban(ban, _id) {
  return {
    _id,
    punicaoId: new mongoose.Types.ObjectId(),
    alvoId: new mongoose.Types.ObjectId(),
    rodada: 1,
    denunciaId: ban.denunciaId || null,
    guildId: ban.guildId,
    tipo: 'desbanir',
    conta: ban.conta,
    nick: ban.nick || '',
    tempo: 0,
    avisos: 0,
    somar: false,
    motivo: MOTIVO_DESBAN,
    aprovadoPor: ban.aprovadoPor,
    teste: ban.teste === true,
    confirmadoPor: ban.confirmadoPor || [],
    status: 'aprovado',
    troca: true,
    // Um milissegundo antes do ban: sai primeiro na fila.
    criadoEm: new Date(new Date(ban.criadoEm || Date.now()).getTime() - 1)
  };
}

// Recebe os pedidos de ban que vão ser criados (enviarAoJogo) e devolve a lista final: para
// cada ban em conta com ban ativo do bot, um desbanir antes e o ban esperando por ele.
// Ban novo permanente: sai permanente (sem dias), com o motivo juntado.
async function prepararTrocas(pedidos, { limites = {}, agora = Date.now() } = {}) {
  const maxDias = Number(limites.maxBanDias) || 90;
  const saida = [];
  for (const p of pedidos) {
    if (p.tipo !== 'ban' || !p.conta || p.teste === true) { saida.push(p); continue; }
    const novoPermanente = Number(p.tempo) === 0;
    const ativo = await banAtivoDoBot({ guildId: p.guildId, conta: p.conta, agora }).catch(() => null);
    // Sem ban do bot, conta já com permanente (o novo daria "já banido") ou total acima do máximo: como antes.
    if (!ativo || ativo.permanente || (!novoPermanente && ativo.restanteDias + Number(p.tempo) > maxDias)) { saida.push(p); continue; }
    const idDesban = new mongoose.Types.ObjectId();
    saida.push(pedidoDeDesban(p, idDesban));
    saida.push({
      ...p,
      tempo: novoPermanente ? 0 : ativo.restanteDias + Number(p.tempo),
      somar: false,
      motivo: juntarMotivos(ativo.motivo, p.motivo),
      motivoAnterior: ativo.motivo || '',
      status: 'aguardando',
      troca: true,
      esperaPedidoId: idDesban,
      // Desban falhou: sai o ban pedido, do jeito antigo (com o motivo só dele).
      seDesbanirFalhar: { tempo: Number(p.tempo), somar: p.somar !== false, motivo: p.motivo }
    });
  }
  return saida;
}

// Resposta do desbanir da troca: libera o ban que espera por ele. Desbanido (ou a conta já
// não estava banida): sai o ban com o total. Qualquer outra resposta: sai o ban de antes.
async function liberarDepoisDoDesban(desban) {
  if (!desban?.troca || desban.tipo !== 'desbanir') return 0;
  const final = ['aplicada', 'simulada', 'recusada', 'erro', 'cancelado'].includes(desban.status);
  if (!final) return 0;
  const deuCerto = desban.status === 'aplicada' || desban.status === 'simulada' || (desban.status === 'recusada' && desban.codigo === 'NAO_BANIDO');
  return liberar({ esperaPedidoId: desban._id }, deuCerto);
}

async function liberar(filtro, deuCerto) {
  const esperando = await PontePedidoGm.find({ ...filtro, status: 'aguardando' }).lean();
  let liberados = 0;
  for (const ban of esperando) {
    // Correção pelo painel com o desban falhando: não manda nada (o ban do jogo fica como estava).
    const $set = deuCerto
      ? { status: 'aprovado' }
      : ban.correcao
        ? { status: 'cancelado', codigo: 'DESBAN_FALHOU' }
        : {
          status: 'aprovado', tempo: ban.seDesbanirFalhar?.tempo ?? ban.tempo, somar: ban.seDesbanirFalhar?.somar ?? true, troca: false,
          motivo: ban.seDesbanirFalhar?.motivo || ban.motivo, motivoAnterior: ''
        };
    const r = await PontePedidoGm.updateOne({ _id: ban._id, status: 'aguardando' }, { $set });
    liberados += r.modifiedCount;
  }
  return liberados;
}

// Rede de segurança (a cada 30 s): ban esperando um desban que ficou incerto, foi cancelado
// ou passou de 15 min sem resposta sai do jeito antigo, para a punição não ficar presa.
async function liberarEsperasVencidas(agora = Date.now()) {
  const esperando = await PontePedidoGm.find({ status: 'aguardando' }, { esperaPedidoId: 1, criadoEm: 1 }).lean();
  let liberados = 0;
  for (const ban of esperando) {
    const desban = ban.esperaPedidoId ? await PontePedidoGm.findById(ban.esperaPedidoId, { status: 1, codigo: 1, tipo: 1, troca: 1 }).lean() : null;
    if (desban && ['aplicada', 'simulada', 'recusada', 'erro', 'cancelado'].includes(desban.status)) {
      liberados += await liberarDepoisDoDesban(desban);
      continue;
    }
    const velho = agora - new Date(ban.criadoEm).getTime() > ESPERA_MAXIMA_MS;
    if (!desban || desban.status === 'incerto' || velho) liberados += await liberar({ _id: ban._id }, false);
  }
  return liberados;
}

// Correção pelo painel de um ban que a gamemode somou mantendo o motivo antigo: desbane e
// bane de novo com os dias que ainda faltam (já com o somado) e o motivo deste ban.
async function corrigirBanSomado({ pedidoId, staffNome, agora = Date.now() }) {
  const ban = await PontePedidoGm.findById(pedidoId).lean();
  if (!ban || ban.tipo !== 'ban' || ban.status !== 'aplicada') return { erro: 'Ban não encontrado ou não aplicado.' };
  if (ban.corrigidoEm) return { erro: 'Este ban já foi corrigido.' };
  const ativo = await banAtivoDoBot({ guildId: ban.guildId, conta: ban.conta, agora });
  if (!ativo) return { erro: 'Pelo histórico do bot, este ban já acabou: não há o que corrigir.' };
  if (ativo.permanente) return { erro: 'A conta tem ban permanente: não dá para trocar o motivo pelo bot.' };
  const marcado = await PontePedidoGm.updateOne({ _id: ban._id, corrigidoEm: null }, { $set: { corrigidoEm: new Date(agora) } });
  if (!marcado.modifiedCount) return { erro: 'Este ban já foi corrigido.' };
  // Motivo que ficou no jogo: o do ban do bot anterior a este (a soma manteve o antigo).
  const anterior = await PontePedidoGm.findOne(
    { guildId: ban.guildId, conta: ban.conta, tipo: 'ban', status: 'aplicada', teste: { $ne: true }, respondidoEm: { $lt: ban.respondidoEm } },
    { motivo: 1 }
  ).sort({ respondidoEm: -1 }).lean();
  const idDesban = new mongoose.Types.ObjectId();
  const base = {
    denunciaId: ban.denunciaId, guildId: ban.guildId, conta: ban.conta, nick: ban.nick || '',
    aprovadoPor: String(staffNome || ban.aprovadoPor).slice(0, 24) || ban.aprovadoPor, teste: false, criadoEm: new Date(agora)
  };
  await PontePedidoGm.insertMany([
    pedidoDeDesban(base, idDesban),
    {
      ...base,
      punicaoId: new mongoose.Types.ObjectId(), alvoId: new mongoose.Types.ObjectId(), rodada: 1,
      tipo: 'ban', tempo: ativo.restanteDias, avisos: 0, somar: false,
      motivo: juntarMotivos(anterior?.motivo, ban.motivo), motivoAnterior: anterior?.motivo || '',
      // Se o desban falhar, o ban de correção é cancelado (ver liberar): o do jogo fica como estava.
      status: 'aguardando', troca: true, correcao: true, esperaPedidoId: idDesban
    }
  ]);
  return { ok: true, dias: ativo.restanteDias };
}

module.exports = { banAtivoDoBot, prepararTrocas, juntarMotivos, liberarDepoisDoDesban, liberarEsperasVencidas, corrigirBanSomado, MOTIVO_DESBAN, DIA_MS };
