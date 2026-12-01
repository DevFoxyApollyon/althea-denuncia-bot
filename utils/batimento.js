// Batimento do bot: a cada minuto grava que está vivo (com a memória e o que está fazendo).
// A hospedagem mata o processo sem deixar log (memória acima do plano); na volta, o bot vê
// que a execução anterior não marcou a saída e registra a queda: no log e na Saúde do site.
const fs = require('node:fs');
const path = require('node:path');
const { usoDeMemoria, atividadeAtual } = require('./memoria');

// Marca de saída limpa num arquivo, gravada na hora (síncrona) ao receber o sinal de
// desligar: a hospedagem às vezes encerra o processo antes de o banco gravar a saída, e o
// reinício pelo painel parecia uma queda.
const ARQUIVO_SAIDA = path.join(process.cwd(), '.althea-saida');

function marcarSaidaLocal(motivo = '', arquivo = ARQUIVO_SAIDA) {
  try { fs.writeFileSync(arquivo, JSON.stringify({ em: Date.now(), motivo: String(motivo).slice(0, 100) })); } catch { /* sem disco: fica só o banco */ }
}

// Lê e apaga a marca. Devolve { em, motivo } ou null.
function lerSaidaLocal(arquivo = ARQUIVO_SAIDA) {
  try {
    const dados = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    fs.rmSync(arquivo, { force: true });
    return dados;
  } catch {
    return null;
  }
}

const INTERVALO_MS = 60 * 1000;
const QUEDAS_GUARDADAS = 10;
const modelo = () => require('../models/BatimentoBot');

// A execução anterior caiu? (sem saída marcada e com um batimento gravado)
// saidaLocal: a marca do arquivo; se for depois do último batimento, a execução saiu limpa.
function quedaDaExecucaoAnterior(doc, saidaLocal = null) {
  if (!doc?.vivoEm || doc.encerradoEm) return null;
  if (saidaLocal?.em && saidaLocal.em >= new Date(doc.vivoEm).getTime() - 5000) return null;
  return { em: doc.vivoEm, iniciadoEm: doc.iniciadoEm || null, rssMb: doc.rssMb ?? null, atividade: doc.atividade || '' };
}

async function bater(agora = new Date()) {
  const uso = usoDeMemoria();
  await modelo().updateOne({ _id: 'bot' }, { $set: { vivoEm: agora, rssMb: uso.rssMb, atividade: atividadeAtual() } }, { upsert: true });
}

async function iniciarBatimento({ log } = {}) {
  const Batimento = modelo();
  const anterior = await Batimento.findById('bot').lean().catch(() => null);
  const queda = quedaDaExecucaoAnterior(anterior, lerSaidaLocal());
  if (queda) {
    const quando = new Date(queda.em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    const memoriaAlta = (queda.rssMb ?? 0) >= 2000;
    log?.warn?.(`[Queda] A execução anterior parou sem avisar por volta de ${quando} `
      + `(memória ${queda.rssMb ?? '?'} MB${queda.atividade ? `, fazendo: ${queda.atividade}` : ''}). `
      + (memoriaAlta
        ? 'Memória alta: provavelmente a hospedagem encerrou o processo pelo limite do plano.'
        : 'Memória normal: se alguém reiniciou ou subiu o bot pelo painel nessa hora, foi isso; senão, o processo caiu sem erro.'));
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

module.exports = { iniciarBatimento, registrarSaida, resumoDoBatimento, quedaDaExecucaoAnterior, bater, marcarSaidaLocal, lerSaidaLocal };
