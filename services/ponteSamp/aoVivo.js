// Punições aplicadas pela gamemode, ao vivo no site: cada resultado vira uma linha
// ("Antho 1039 tomou banimento por SAAV · 3 dias + 1 aviso") e um aviso para a staff.
const { avisarPunicao } = require('../../utils/eventosDenuncia');

const LIMITE_LISTA = 50;
// Aplicada, simulada (modo teste) ou ban recusado porque a conta já estava banida.
const FILTRO_APLICADAS = {
  $or: [
    { status: { $in: ['aplicada', 'simulada'] }, tipo: { $in: ['ban', 'cadeia'] } },
    { status: 'recusada', codigo: 'JA_BANIDO', tipo: 'ban' }
  ]
};

function pena({ tipo, tempo, avisos }) {
  const base = tipo === 'cadeia' ? `${tempo} min` : tempo === 0 ? 'permanente' : `${tempo} dia${tempo === 1 ? '' : 's'}`;
  return avisos > 0 ? `${base} + ${avisos} aviso${avisos === 1 ? '' : 's'}` : base;
}

const motivoLimpo = (motivo) => String(motivo || '').replace(/\s*\[DC\]\s*$/i, '').trim() || 'sem motivo';

function itemAoVivo(p) {
  const conta = String(p.resultado?.conta || p.conta || '').replace(/^0$/, '');
  const nome = String(p.resultado?.nome || p.nick || '').trim();
  const quem = [nome, conta].filter(Boolean).join(' ') || 'Jogador';
  const situacao = p.status === 'simulada' ? 'simulada' : p.status === 'recusada' ? 'ja_banido' : 'aplicada';
  const acao = p.tipo === 'cadeia' ? 'cadeia' : 'banimento';
  const motivo = motivoLimpo(p.motivo);
  const texto = situacao === 'ja_banido'
    ? `${quem} já estava banido (${motivo})`
    : `${quem} tomou ${acao} por ${motivo} · ${pena(p)}${situacao === 'simulada' ? ' (simulada)' : ''}`;
  return {
    id: String(p._id), guildId: p.guildId, em: p.respondidoEm || p.criadoEm, conta, nome, tipo: p.tipo,
    tempo: Number(p.tempo) || 0, avisos: Number(p.avisos) || 0, motivo, situacao, texto,
    aprovadoPor: p.aprovadoPor || '', denunciaId: p.denunciaId ? String(p.denunciaId) : ''
  };
}

// Chamado quando a gamemode responde: avisa quem está com o site aberto.
function avisarAoVivo(pedido) {
  if (!pedido?.guildId) return;
  const aplicada = (['aplicada', 'simulada'].includes(pedido.status) && ['ban', 'cadeia'].includes(pedido.tipo))
    || (pedido.status === 'recusada' && pedido.codigo === 'JA_BANIDO' && pedido.tipo === 'ban');
  if (aplicada) avisarPunicao(pedido.guildId, itemAoVivo(pedido));
}

async function ultimasAplicadas(guildId, limite = LIMITE_LISTA) {
  // Carregado aqui: o resto deste arquivo não usa o banco (a prévia do site usa só o texto).
  const PontePedidoGm = require('../../models/PontePedidoGm');
  const pedidos = await PontePedidoGm.find({ guildId: String(guildId), respondidoEm: { $ne: null }, ...FILTRO_APLICADAS },
    { status: 1, codigo: 1, tipo: 1, conta: 1, nick: 1, tempo: 1, avisos: 1, motivo: 1, resultado: 1, respondidoEm: 1, criadoEm: 1, aprovadoPor: 1, denunciaId: 1, guildId: 1 })
    .sort({ respondidoEm: -1 }).limit(Math.min(limite, 100)).lean();
  return pedidos.map(itemAoVivo);
}

module.exports = { itemAoVivo, avisarAoVivo, ultimasAplicadas, pena };
