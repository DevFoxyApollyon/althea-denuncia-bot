// Arquivos temporários no disco para o AutoFinalizador: os anexos e o ZIP ficam numa pasta
// temporária, em vez de inteiros na memória (vídeo grande na memória fazia a hospedagem
// matar o bot). A pasta é apagada no fim de cada denúncia; sobras de uma queda saem ao ligar.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { finished } = require('node:stream/promises');
const { novoZip, opcoesDaEntrada } = require('./zip');

const PREFIXO = 'althea-fin-';

const criarPastaTemp = () => fsp.mkdtemp(path.join(os.tmpdir(), PREFIXO));
const apagarPasta = (pasta) => (pasta ? fsp.rm(pasta, { recursive: true, force: true }).catch(() => {}) : Promise.resolve());

// Pastas de uma execução que caiu no meio (mais de 1 hora): libera o disco.
async function limparTempAntigos(agora = Date.now()) {
  const nomes = await fsp.readdir(os.tmpdir()).catch(() => []);
  let apagadas = 0;
  for (const nome of nomes.filter(n => n.startsWith(PREFIXO))) {
    const pasta = path.join(os.tmpdir(), nome);
    const info = await fsp.stat(pasta).catch(() => null);
    if (info && agora - info.mtimeMs > 60 * 60 * 1000) { await apagarPasta(pasta); apagadas++; }
  }
  return apagadas;
}

function juntarAbort(pai, controle) {
  if (!pai) return () => {};
  if (pai.aborted) { controle.abort(); return () => {}; }
  const aoAbortar = () => controle.abort();
  pai.addEventListener('abort', aoAbortar, { once: true });
  return () => pai.removeEventListener('abort', aoAbortar);
}

// Baixa direto para o arquivo, sem passar o conteúdo inteiro pela memória.
// Devolve { ok, tooLarge, bytes }. Passou do prazo: erro "Timeout após N ms".
async function baixarParaArquivo(url, caminho, { timeout = 60000, signal = null, maxBytes = Infinity } = {}) {
  const controle = new AbortController();
  const relogio = setTimeout(() => controle.abort(), timeout);
  const soltar = juntarAbort(signal, controle);
  let saida = null;
  let completo = false;
  try {
    const res = await fetch(url, { signal: controle.signal });
    if (!res.ok) return { ok: false, tooLarge: false, bytes: 0 };
    const declarado = Number(res.headers.get('content-length') || 0);
    if (declarado && declarado > maxBytes) { controle.abort(); return { ok: false, tooLarge: true, bytes: 0 }; }

    saida = fs.createWriteStream(caminho);
    let bytes = 0;
    let grandeDemais = false;
    for await (const pedaco of res.body) {
      bytes += pedaco.length;
      if (bytes > maxBytes) { grandeDemais = true; break; }
      if (!saida.write(pedaco)) await once(saida, 'drain');
    }
    saida.end();
    await finished(saida);
    if (grandeDemais) { controle.abort(); return { ok: false, tooLarge: true, bytes: 0 }; }
    completo = true;
    return { ok: true, tooLarge: false, bytes };
  } catch (erro) {
    if (erro?.name === 'AbortError') {
      throw new Error(signal?.aborted ? 'Download abortado: timeout global do ciclo' : `Timeout após ${timeout}ms`, { cause: erro });
    }
    throw erro;
  } finally {
    clearTimeout(relogio);
    soltar();
    if (!completo) {
      saida?.destroy();
      await fsp.rm(caminho, { force: true }).catch(() => {});
    }
  }
}

// Monta o ZIP direto no arquivo. Cada item é { name, content: Buffer } ou { name, caminho }.
// Devolve o tamanho do ZIP em bytes.
async function zipParaArquivo(itens, caminhoZip, { nivel = 6 } = {}) {
  const zip = novoZip({ zlib: { level: nivel } });
  const saida = fs.createWriteStream(caminhoZip);
  const terminou = finished(saida);
  const erroDoZip = new Promise((_, rejeitar) => zip.on('error', rejeitar));
  zip.on('warning', (erro) => console.warn('[ZIP WARNING]', erro?.message || erro));
  zip.pipe(saida);
  for (const item of itens) {
    if (item.caminho) zip.append(fs.createReadStream(item.caminho), opcoesDaEntrada(item.name));
    else if (item.content) zip.append(item.content, opcoesDaEntrada(item.name));
  }
  await Promise.race([Promise.all([zip.finalize(), terminou]), erroDoZip]);
  return (await fsp.stat(caminhoZip)).size;
}

module.exports = { criarPastaTemp, apagarPasta, limparTempAntigos, baixarParaArquivo, zipParaArquivo, PREFIXO };
