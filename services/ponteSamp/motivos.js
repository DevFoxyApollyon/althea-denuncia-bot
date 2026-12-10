// Tabela de motivos única para todos os servidores (coleção pontemotivos, banco secundário).
// Editada pelo Discord (/ponte motivos) ou pelo site (página Motivos de punição e /admin).
// Vazia: usa a tabela padrão de constantes.js.
const PonteMotivos = require('../../models/PonteMotivos');
const PonteServidor = require('../../models/PonteServidor');
const GlobalConfig = require('../../models/GlobalConfig');
const { tabelaDa, validarTabela } = require('./validacao');

const CACHE_MS = 60 * 1000;
let cache = null; // { regras, em }

async function regrasGlobais() {
  if (cache && Date.now() - cache.em < CACHE_MS) return cache.regras;
  const doc = await PonteMotivos.findOne({ chave: 'global' }).lean();
  let regras = doc?.regras || [];
  if (!doc?.definidas) {
    // Primeira vez: aproveita a tabela antiga (GlobalConfig no banco principal ou a de algum servidor).
    const global = await GlobalConfig.findOne({ key: 'global' }).lean().catch(() => null);
    const antigo = global?.ponteRegras?.length ? global.ponteRegras
      : (await PonteServidor.findOne({ 'regras.0': { $exists: true } }).sort({ updatedAt: -1 }).lean())?.regras;
    if (regras.length === 0 && antigo?.length) regras = antigo;
    await PonteMotivos.updateOne({ chave: 'global' }, { $set: { regras, definidas: true } }, { upsert: true });
  }
  cache = { regras, em: Date.now() };
  return regras;
}

// { tabela, propria }: propria = foi editada (não é a padrão).
async function obterTabela() {
  const regras = await regrasGlobais();
  return { tabela: tabelaDa({ regras }), propria: regras.length > 0 };
}

// Salva a tabela de todos os servidores. Lista vazia volta para a padrão.
// podeApagar: só o dono do bot apaga motivo (ou volta à tabela padrão). Os outros
// só mudam o que já existe e adicionam; renomear conta como apagar.
async function salvarTabela(lista, autor, { podeApagar = true } = {}) {
  const { erro, regras } = validarTabela(lista);
  if (erro) return { erro };
  if (!podeApagar) {
    const atual = await obterTabela();
    if (atual.propria && (!Array.isArray(lista) || lista.length === 0)) return { erro: 'Só o dono do bot pode voltar para a tabela padrão.' };
    const novos = new Set(regras.map(r => r.nome));
    const sumiram = atual.tabela.map(t => t.nome).filter(nome => !novos.has(nome));
    if (sumiram.length) return { erro: `Só o dono do bot pode apagar ou renomear motivos: ${sumiram.slice(0, 10).join(', ')}.` };
  }
  await PonteMotivos.updateOne(
    { chave: 'global' },
    { $set: { regras, definidas: true, atualizadoPor: String(autor || 'Sistema').slice(0, 80) } },
    { upsert: true }
  );
  cache = null;
  return obterTabela();
}

// Texto editável (Discord): uma linha por motivo, "NOME|SINONIMO = ban 5 1" (tipo, tempo, avisos).
function tabelaParaTexto(tabela) {
  return tabela.map(t => (t.cmd === 'registro'
    ? `${t.sinonimos.join('|')} = neutro ${t.texto}`
    : `${t.sinonimos.join('|')} = ${t.cmd} ${t.tempo} ${t.avisos}`)).join('\n');
}

function textoParaTabela(texto) {
  const lista = [];
  for (const [i, linha] of String(texto || '').split('\n').entries()) {
    if (!linha.trim()) continue;
    const reg = linha.match(/^(.+?)\s*=\s*(?:neutro|registro)(?:\s+(.+))?$/i);
    if (reg) {
      const [nome, ...sinonimos] = reg[1].split('|').map(s => s.trim()).filter(Boolean);
      lista.push({ nome, sinonimos, cmd: 'registro', tempo: 0, avisos: 0, texto: String(reg[2] || '').trim() });
      continue;
    }
    const m = linha.match(/^(.+?)\s*=\s*(ban|cadeia)\s+(\d+)\s+(\d+)\s*$/i);
    if (!m) return { erro: `Linha ${i + 1} fora do formato "NOME = ban 5 1" (ou "NOME = neutro Mute 120 min"): ${linha.slice(0, 60)}` };
    const [nome, ...sinonimos] = m[1].split('|').map(s => s.trim()).filter(Boolean);
    lista.push({ nome, sinonimos, cmd: m[2].toLowerCase(), tempo: Number(m[3]), avisos: Number(m[4]) });
  }
  return { lista };
}

// Um motivo novo no fim da tabela (botão "Cadastrar motivo" do Relatório de punições).
// tipo: ban, cadeia ou neutro. Nome que já existe não é trocado: muda pelo /ponte motivos.
async function cadastrarMotivo({ nome, sinonimos = [], tipo, tempo, avisos, autor }) {
  const cmd = { ban: 'ban', cadeia: 'cadeia', neutro: 'registro', registro: 'registro' }[String(tipo || '').trim().toLowerCase()];
  if (!cmd) return { erro: 'Tipo precisa ser ban, cadeia ou neutro.' };
  const { tabela } = await obterTabela();
  const lista = tabela.map(t => ({ nome: t.nome, sinonimos: t.sinonimos.slice(1), cmd: t.cmd, tempo: t.tempo, avisos: t.avisos, texto: t.texto }));
  const item = { nome, sinonimos, cmd, tempo: cmd === 'registro' ? 0 : Number(tempo), avisos: cmd === 'registro' ? 0 : Number(avisos || 0) };
  const { erro, regras } = validarTabela([item]);
  if (erro) return { erro };
  const novo = regras[0];
  const existentes = new Set(tabela.flatMap(t => t.sinonimos));
  const repetidos = [novo.nome, ...novo.sinonimos].filter(n => existentes.has(n));
  if (repetidos.length) return { erro: `${repetidos.join(', ')} já está na tabela. Para mudar a punição dele, use /ponte motivos.` };
  const salvo = await salvarTabela([...lista, { ...novo, texto: novo.texto }], autor, { podeApagar: false });
  return salvo.erro ? salvo : { ...salvo, item: salvo.tabela.find(t => t.nome === novo.nome) };
}

const limparCache = () => { cache = null; };

module.exports = { obterTabela, salvarTabela, cadastrarMotivo, tabelaParaTexto, textoParaTabela, limparCache };
