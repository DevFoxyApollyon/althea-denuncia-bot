// Agendador único dos jobs do bot. Cada job roda de tempos em tempos, nunca dois ao mesmo
// tempo (se a rodada anterior ainda não terminou, a nova é pulada), com o erro preso e
// registrado. No desligamento, pararTodos() para tudo de uma vez.
const jobs = new Map(); // nome → { timer, inicial, rodando, ultimaEm, ultimaMs, erros, ultimoErro, pulos }

function agendar(nome, fn, intervaloMs, { atrasoInicialMs = null, segurarProcesso = false } = {}) {
  parar(nome);
  const job = { intervaloMs, rodando: false, ultimaEm: null, ultimaMs: null, erros: 0, ultimoErro: null, pulos: 0 };
  const rodar = async () => {
    if (job.rodando) { job.pulos++; return; }
    job.rodando = true;
    const inicio = Date.now();
    try {
      await fn();
    } catch (erro) {
      job.erros++;
      job.ultimoErro = erro?.message || String(erro);
      console.warn(`[Agendador] ${nome} falhou: ${job.ultimoErro}`);
    } finally {
      job.rodando = false;
      job.ultimaEm = new Date();
      job.ultimaMs = Date.now() - inicio;
    }
  };
  job.rodar = rodar;
  job.timer = setInterval(rodar, intervaloMs);
  if (!segurarProcesso) job.timer.unref?.();
  if (atrasoInicialMs !== null) {
    job.inicial = setTimeout(rodar, atrasoInicialMs);
    job.inicial.unref?.();
  }
  jobs.set(nome, job);
  return job;
}

function parar(nome) {
  const job = jobs.get(nome);
  if (!job) return;
  clearInterval(job.timer);
  clearTimeout(job.inicial);
  jobs.delete(nome);
}

function pararTodos() {
  for (const nome of [...jobs.keys()]) parar(nome);
}

// Para a tela de Saúde e para depurar: quando cada job rodou e quanto demorou.
function estadoDosJobs() {
  return [...jobs.entries()].map(([nome, j]) => ({
    nome, intervaloMs: j.intervaloMs, rodando: j.rodando, ultimaEm: j.ultimaEm, ultimaMs: j.ultimaMs,
    erros: j.erros, ultimoErro: j.ultimoErro, pulos: j.pulos
  }));
}

const agendado = (nome) => jobs.has(nome);

module.exports = { agendar, parar, pararTodos, estadoDosJobs, agendado };
