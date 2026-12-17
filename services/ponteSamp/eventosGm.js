// Worker dos eventos da API da gamemode em Rust (ALTHEA 2.0, ../althea-rs/docs/ALTHEA_2.0_FASE2_PLANO.md).
//
// Com o repasse ligado (PONTE_GM_RUST_URL), quem atende a gamemode é o Rust: ele grava o pedido
// no banco e deixa em "ponteeventosgm" o que depende do Discord e do site. Este worker faz essa
// parte, igual à API em Node faria logo depois de gravar:
//   entregues    → embed da punição com "📤 entregue";
//   resultado    → registro de aplicada, Ao vivo, fechamento, troca de ban, consulta, avisos e alertas;
//   ip_bloqueado → alerta no canal da ponte.
// Cada evento é pego por um só processo (processandoAte) e tentado até 5 vezes. Tudo aqui aguenta
// rodar de novo para o mesmo evento: um evento repetido depois de uma queda não dobra nada no banco.
const PonteEventoGm = require('../../models/PonteEventoGm');
const PontePedidoGm = require('../../models/PontePedidoGm');
const PonteConexaoGm = require('../../models/PonteConexaoGm');
const { log } = require('../../utils/logger');
const { agendar, agendado } = require('../../utils/agendador');

const INTERVALO_MS = 2000;
const POR_RODADA = 50;
const PRAZO_PROCESSANDO_MS = 60 * 1000;
const MAX_TENTATIVAS = 5;
// Evento parado há mais disto: o Node estava fora ou algo trava (vai para o log).
const ATRASO_ALERTA_MS = 5 * 60 * 1000;

const repasseLigado = () => !!String(process.env.PONTE_GM_RUST_URL || '').trim();

async function pegarProximo(agora) {
  return PonteEventoGm.findOneAndUpdate(
    {
      processadoEm: null,
      tentativas: { $lt: MAX_TENTATIVAS },
      $or: [{ processandoAte: null }, { processandoAte: { $lt: new Date(agora) } }]
    },
    { $set: { processandoAte: new Date(agora + PRAZO_PROCESSANDO_MS) }, $inc: { tentativas: 1 } },
    { sort: { criadoEm: 1 }, returnDocument: 'after' }
  ).lean();
}

async function processarResultado(client, evento, agora) {
  const pedido = await PontePedidoGm.findById(evento.pedidoId).lean();
  if (!pedido) return;
  const conexao = (await PonteConexaoGm.findById(evento.conexaoId).lean()) || { _id: evento.conexaoId, guildId: evento.guildId, nome: 'gamemode' };
  const dados = evento.dados || {};
  const pedidosGm = require('./pedidosGm');
  if (evento.novo) await pedidosGm.depoisDoResultado({ client, conexao, pedido, dados, agora });
  else await pedidosGm.garantirEfeitos({ client, pedido, conexao, dados, agora });
  // Avisos no Discord (Relatório, alertas, linhas no console) saem uma vez por evento: se o
  // evento for repetido depois de uma queda, só o embed (que se refaz igual) é atualizado.
  const primeira = (await PonteEventoGm.updateOne({ _id: evento._id, efeitosEm: null }, { $set: { efeitosEm: new Date(agora) } })).modifiedCount === 1;
  if (!primeira) {
    await require('./discordGm').atualizarMensagemGm(client, pedido.punicaoId).catch(() => {});
    return;
  }
  const r = {
    pedido,
    novo: evento.novo === true,
    alerta: evento.alerta || null,
    reenvio: evento.reenviarApos ? { reenviarApos: evento.reenviarApos } : null,
    segurado: evento.segurado === true,
    atrasada: evento.atrasada === true
  };
  require('../../site/ponte/apiGamemode').efeitosDoResultado({ client, log, conexao, r, dados, agora });
}

async function processar(client, evento, agora = Date.now()) {
  if (evento.tipo === 'entregues') {
    const { atualizarMensagemGm } = require('./discordGm');
    await Promise.all((evento.punicaoIds || []).map(id => atualizarMensagemGm(client, id).catch(() => {})));
  } else if (evento.tipo === 'resultado') {
    await processarResultado(client, evento, agora);
  } else if (evento.tipo === 'ip_bloqueado') {
    await require('./alertasGm').alertarIpBloqueado(client, { ip: evento.ip, guildId: evento.guildId, minutos: evento.minutos || 10 });
  }
}

// Uma rodada: processa até POR_RODADA eventos, do mais antigo para o mais novo.
async function processarEventos(client, agora = () => Date.now()) {
  let feitos = 0;
  for (let i = 0; i < POR_RODADA; i++) {
    const evento = await pegarProximo(agora());
    if (!evento) break;
    if (agora() - new Date(evento.criadoEm).getTime() > ATRASO_ALERTA_MS && evento.tentativas === 1) {
      log.warn(`[PonteGm] Evento ${evento.tipo} ${evento._id} da API em Rust esperou mais de 5 min para ser processado.`);
    }
    try {
      await processar(client, evento, agora());
      await PonteEventoGm.updateOne({ _id: evento._id }, { $set: { processadoEm: new Date(agora()), processandoAte: null, erro: '' } });
      feitos++;
    } catch (erro) {
      const desistiu = evento.tentativas >= MAX_TENTATIVAS;
      await PonteEventoGm.updateOne({ _id: evento._id }, {
        $set: { processandoAte: null, erro: String(erro.message || erro).slice(0, 300), ...(desistiu ? { processadoEm: new Date(agora()) } : {}) }
      }).catch(() => {});
      log.warn(`[PonteGm] Evento ${evento.tipo} ${evento._id} falhou (tentativa ${evento.tentativas}${desistiu ? ', desistiu' : ''}): ${erro.message}`);
    }
  }
  return feitos;
}

function iniciarEventosGm(client) {
  if (agendado('eventosGm') || !repasseLigado()) return;
  agendar('eventosGm', () => processarEventos(client).catch(erro => log.warn('Eventos da API em Rust falharam: ' + erro.message)), INTERVALO_MS);
  log.info('Eventos da API da gamemode em Rust ligados (a cada 2 s).');
}

module.exports = { processarEventos, processar, iniciarEventosGm, repasseLigado, MAX_TENTATIVAS };
