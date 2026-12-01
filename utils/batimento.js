// Batimento do bot: a cada minuto grava que está vivo (com a memória e o que está fazendo).
// A hospedagem mata o processo sem deixar log (memória acima do plano); na volta, o bot vê
// que a execução anterior não marcou a saída e registra a queda: no log e na Saúde do site.
const { usoDeMemoria, atividadeAtual } = require('./memoria');

const INTERVALO_MS = 60 * 1000;
const QUEDAS_GUARDADAS = 10;
const modelo = () => require('../models/BatimentoBot');

// A execução anterior caiu? (sem saída marcada e com um batimento gravado)
function quedaDaExecucaoAnterior(doc) {
  if (!doc?.vivoEm || doc.encerradoEm) return null;
  return { em: doc.vivoEm, iniciadoEm: doc.iniciadoEm || null, rssMb: doc.rssMb ?? null, atividade: doc.atividade || '' };
}

async function bater(agora = new Date()) {
  const uso = usoDeMemoria();
  await modelo().updateOne({ _id: 'bot' }, { $set: { vivoEm: agora, rssMb: uso.rssMb, atividade: atividadeAtual() } }, { upsert: true });
}

async function iniciarBatimento({ log } = {}) {
  const Batimento = modelo();
  const anterior = await Batimento.findById('bot').lean().catch(() => null);
  const queda = quedaDaExecucaoAnterior(anterior);
  if (queda) {
    const quando = new Date(queda.em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    log?.warn?.(`[Queda] A execução anterior parou sem avisar por volta de ${quando} `
      + `(memória ${queda.rssMb ?? '?'} MB${queda.atividade ? `, fazendo: ${queda.atividade}` : ''}). `
      + 'Costuma ser a hospedagem encerrando o processo (memória acima do plano).');
  }
  const agora = new Date();
  await Batimento.updateOne({ _id: 'bot' }, {
    $set: { iniciadoEm: agora, vivoEm: agora, encerradoEm: null, motivoSaida: '', rssMb: usoDeMemoria().rssMb, atividade: '' },
    ...(queda ? { $push: { quedas: { $each: [queda], $slice: -QUEDAS_GUARDADAS } } } : {})
  }, { upsert: true }).catch(erro => log?.warn?.(`Batimento: não foi possível gravar: ${erro.message}`));
  require('./agendador').agendar('batimento', () => bater().catch(() => {}), INTERVALO_MS);
  return queda;
}

// Saída limpa (desligar, reinício pela memória, erro tratado): marca para não contar como queda.
async function registrarSaida(motivo = '') {
  await modelo().updateOne({ _id: 'bot' }, { $set: { encerradoEm: new Date(), motivoSaida: String(motivo).slice(0, 100) } }).catch(() => {});
}

async function resumoDoBatimento() {
  const doc = await modelo().findById('bot').lean().catch(() => null);
  return { iniciadoEm: doc?.iniciadoEm || null, quedas: (doc?.quedas || []).slice().reverse() };
}

module.exports = { iniciarBatimento, registrarSaida, resumoDoBatimento, quedaDaExecucaoAnterior, bater };
