// Memória do processo. A hospedagem mata o bot sem aviso quando o total (RSS) passa do
// limite do plano (3000 MB): os vídeos baixados ficam em Buffers, fora do heap.
const MB = 1024 * 1024;
const LIMITE_TRABALHO_PESADO_MB = 2000; // acima disso, o AutoFinalizador espera
const REGISTRAR_ACIMA_MB = 800;          // o registro periódico só aparece acima disso

function usoDeMemoria() {
  const m = process.memoryUsage();
  return {
    rssMb: Math.round(m.rss / MB),
    heapMb: Math.round(m.heapUsed / MB),
    externoMb: Math.round((m.external + (m.arrayBuffers || 0)) / MB)
  };
}

const textoDaMemoria = (u = usoDeMemoria()) => `RSS ${u.rssMb} MB · heap ${u.heapMb} MB · buffers ${u.externoMb} MB`;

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

// Registro a cada 10 min (só com a memória alta): se o bot cair, o log mostra a subida.
function iniciarRegistroDeMemoria() {
  require('./agendador').agendar('registroMemoria', () => {
    const uso = usoDeMemoria();
    if (uso.rssMb >= REGISTRAR_ACIMA_MB) console.warn(`[Memória] ${textoDaMemoria(uso)} (limite do plano: 3000 MB)`);
  }, 10 * 60 * 1000);
}

module.exports = { usoDeMemoria, textoDaMemoria, memoriaLivreParaTrabalhoPesado, iniciarRegistroDeMemoria, LIMITE_TRABALHO_PESADO_MB };
