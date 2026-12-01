// Memória e travamentos do processo. A hospedagem mata o bot sem aviso quando o total (RSS)
// passa do limite do plano (3000 MB) — os vídeos baixados ficam em Buffers, fora do heap —,
// e um processo travado também não escreve nada. Aqui os dois aparecem no log antes.
const { monitorEventLoopDelay } = require('node:perf_hooks');

const MB = 1024 * 1024;
const LIMITE_TRABALHO_PESADO_MB = 2000; // acima disso, o AutoFinalizador espera
const FAIXAS_MB = [1200, 1800, 2400];   // cada faixa aparece no log uma vez ao ser cruzada
const TRAVAMENTO_MS = 3000;              // processo parado mais que isso vai para o log
// Acima disto (perto dos 3000 MB do plano), o bot reinicia sozinho de forma limpa: melhor que
// a hospedagem matar o processo sem aviso e o bot ficar parado.
const REINICIAR_ACIMA_MB = 2600;
const REINICIO_SO_DEPOIS_DE_S = 5 * 60; // não reinicia em loop logo depois de ligar

// O que o bot está fazendo agora (o AutoFinalizador marca cada etapa).
let atividade = '';
const marcarAtividade = (texto = '') => { atividade = String(texto).slice(0, 200); };
const atividadeAtual = () => atividade;

function usoDeMemoria() {
  const m = process.memoryUsage();
  return {
    rssMb: Math.round(m.rss / MB),
    heapMb: Math.round(m.heapUsed / MB),
    externoMb: Math.round((m.external + (m.arrayBuffers || 0)) / MB)
  };
}

const textoDaMemoria = (u = usoDeMemoria()) => `RSS ${u.rssMb} MB · heap ${u.heapMb} MB · buffers ${u.externoMb} MB`;
const comAtividade = (texto) => (atividade ? `${texto} — fazendo: ${atividade}` : texto);

// Antes de baixar vídeos: com a memória alta, limpa e confere de novo. Devolve true se dá
// para seguir.
async function memoriaLivreParaTrabalhoPesado(limiteMb = LIMITE_TRABALHO_PESADO_MB) {
  if (usoDeMemoria().rssMb <= limiteMb) return true;
  if (global.gc) {
    global.gc();
    await new Promise(resolve => setImmediate(resolve));
  }
  return usoDeMemoria().rssMb <= limiteMb;
}

// Faixa de memória cruzada (para cima) desde a última medida: aparece uma vez por subida.
function faixaCruzada(rssMb, faixaAnterior) {
  const faixa = FAIXAS_MB.filter(f => rssMb >= f).pop() || 0;
  return { faixa, subiu: faixa > faixaAnterior };
}

// Decide o reinício pela memória: acima do limite, já ligado há mais de 5 min.
const deveReiniciar = (rssMb, ligadoHaS) => rssMb >= REINICIAR_ACIMA_MB && ligadoHaS >= REINICIO_SO_DEPOIS_DE_S;

let iniciado = false;
let reiniciando = false;
// aoPassarDoLimite: chamado uma vez quando a memória passa de REINICIAR_ACIMA_MB (o index
// encerra o bot de forma limpa e a hospedagem liga de novo).
function iniciarRegistroDeMemoria({ aoPassarDoLimite = null } = {}) {
  if (iniciado) return;
  iniciado = true;
  let faixaAnterior = 0;
  const atraso = monitorEventLoopDelay({ resolution: 50 });
  atraso.enable();

  const medir = () => {
    const uso = usoDeMemoria();
    const { faixa, subiu } = faixaCruzada(uso.rssMb, faixaAnterior);
    if (subiu) console.warn(comAtividade(`[Memória] ${textoDaMemoria(uso)} — passou de ${faixa} MB (limite do plano: 3000 MB)`));
    faixaAnterior = faixa;

    if (aoPassarDoLimite && !reiniciando && deveReiniciar(uso.rssMb, process.uptime())) {
      // Tenta liberar antes: se baixar, segue sem reiniciar.
      if (global.gc) global.gc();
      const depois = usoDeMemoria();
      if (deveReiniciar(depois.rssMb, process.uptime())) {
        reiniciando = true;
        console.warn(comAtividade(`[Memória] ${textoDaMemoria(depois)} — acima de ${REINICIAR_ACIMA_MB} MB: reiniciando o bot de forma limpa`));
        Promise.resolve().then(() => aoPassarDoLimite(depois)).catch(() => {});
      }
    }

    const maiorParadaMs = Math.round(atraso.max / 1e6);
    if (maiorParadaMs >= TRAVAMENTO_MS) console.warn(comAtividade(`[Travamento] o bot ficou parado ${(maiorParadaMs / 1000).toFixed(1)} s (${textoDaMemoria(uso)})`));
    atraso.reset();
  };
  const relogio = setInterval(medir, 15 * 1000);
  relogio.unref?.();

  // Saída do processo (inclusive process.exit): a última linha mostra a memória e o que rodava.
  process.on('exit', (codigo) => {
    try { console.warn(comAtividade(`[Saída] processo encerrando (código ${codigo}) — ${textoDaMemoria()}`)); } catch { /* nada */ }
  });
}

module.exports = {
  usoDeMemoria, textoDaMemoria, memoriaLivreParaTrabalhoPesado, iniciarRegistroDeMemoria,
  marcarAtividade, atividadeAtual, faixaCruzada, deveReiniciar, LIMITE_TRABALHO_PESADO_MB, REINICIAR_ACIMA_MB
};
