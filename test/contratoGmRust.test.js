// Contrato da API da gamemode: o mesmo roteiro contra a API em Node e contra a API em Rust
// (pelo repasse do Node, como fica em produção), comparando respostas e o que ficou no banco.
//
// Só roda com ALTHEA_API_RS apontando para o binário da althea-api (ALTHEA 2.0):
// (projeto separado, pasta irmã ../althea-rs):
//   cd ../althea-rs && cargo build -p althea-api
//   ALTHEA_API_RS=../althea-rs/target/debug/althea-api node --test test/contratoGmRust.test.js
require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const express = require('express');
const mongoose = require('mongoose');
const { iniciarMongoMemoria } = require('./helpers/mongoMemoria');

const BINARIO = process.env.ALTHEA_API_RS;
const pular = !BINARIO && 'ALTHEA_API_RS não definida (binário da althea-api)';

process.env.PONTE_SAMP_ATIVA = '1';
process.env.PONTE_CHAVE_MESTRA = crypto.randomBytes(32).toString('base64');
const REPASSE = crypto.randomBytes(16).toString('hex');

let mongo;
let rust;
let m;
const lados = {};

async function esperarRust(url) {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${url}/saude`)).ok) return;
    } catch { /* ainda subindo */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('althea-api não subiu');
}

function subir(app) {
  const http = app.listen(0);
  return { http, base: `http://127.0.0.1:${http.address().port}` };
}

test.before(async () => {
  if (pular) return;
  mongo = await iniciarMongoMemoria();
  m = {
    PonteServidor: require('../models/PonteServidor'),
    PonteConexaoGm: require('../models/PonteConexaoGm'),
    PontePedidoGm: require('../models/PontePedidoGm'),
    PontePunicao: require('../models/PontePunicao'),
    PonteUso: require('../models/PonteUso'),
    PonteEventoGm: require('../models/PonteEventoGm'),
    cifra: require('../services/ponteSamp/cifra'),
    protocolo: require('../services/ponteSamp/protocoloGm'),
    criarApiGamemode: require('../site/ponte/apiGamemode').criarApiGamemode,
    criarRepasseGm: require('../site/ponte/repasseGm').criarRepasseGm
  };
  await Promise.all(['PontePedidoGm', 'PontePunicao', 'PonteServidor'].map(nome => m[nome].init()));

  const porta = 20000 + Math.floor(Math.random() * 20000);
  rust = spawn(BINARIO, [], {
    env: {
      ...process.env, PORT: String(porta), LOG_FORMATO: 'texto', RUST_LOG: 'warn',
      SECONDARY_DB_URI: process.env.SECONDARY_DB_URI, PONTE_GM_RUST_SEGREDO: REPASSE
    },
    stdio: ['ignore', 'ignore', 'inherit']
  });
  const urlRust = `http://127.0.0.1:${porta}`;
  await esperarRust(urlRust);

  const node = express();
  node.use('/ponte/gm/v1', m.criarApiGamemode({}));
  lados.node = subir(node);

  const comRepasse = express();
  comRepasse.use('/ponte/gm/v1', m.criarRepasseGm({ env: { PONTE_GM_RUST_URL: urlRust, PONTE_GM_RUST_SEGREDO: REPASSE } }));
  // Se o repasse cair no Node, o teste percebe: esta API responde 599.
  comRepasse.use('/ponte/gm/v1', (req, res) => res.status(599).json({ caiuNoNode: true }));
  lados.rust = subir(comRepasse);
});

test.after(async () => {
  for (const lado of Object.values(lados)) lado.http.close();
  rust?.kill();
  await mongo?.parar();
});

// Guild, credencial e pedidos de um lado (cada lado tem os seus, no mesmo banco).
async function preparar(guildId) {
  const segredo = m.cifra.gerarSegredo();
  await m.PonteServidor.create({ guildId, ativo: true, ativadoPor: 'teste' });
  const conexao = await m.PonteConexaoGm.create({ guildId, nome: `GM ${guildId}`, segredoCifrado: m.cifra.cifrar(segredo), ultimos4: segredo.slice(-4) });
  const punicao = await m.PontePunicao.create({
    denunciaId: new mongoose.Types.ObjectId(), guildId, status: 'executando', origem: 'topico',
    msgDiscord: { link: `https://discord.com/channels/${guildId.replace(/\D/g, '') || '1'}/2/3` },
    alvos: [0, 1, 2, 3].map(i => ({ contaId: String(1000 + i), cmd: 'ban', tempo: 5, avisos: 1, motivo: 'DM', regra: 'x' }))
  });
  const pedidos = await m.PontePedidoGm.insertMany(punicao.alvos.map((a, i) => ({
    punicaoId: punicao._id, alvoId: a._id, guildId, tipo: i === 3 ? 'cadeia' : 'ban', conta: 1000 + i, tempo: 5, avisos: 1,
    somar: true, motivo: 'DM + RK [DC]', aprovadoPor: 'joao.staff', teste: false, status: 'aprovado', criadoEm: new Date(Date.now() - 60000 + i)
  })));
  return { conexao, segredo, pedidos };
}

let contadorNonce = 0;
async function chamar(lado, ctx, caminho, { metodo = 'GET', corpo = '', query = '', mexer = {} } = {}) {
  const caminhoCompleto = `/ponte/gm/v1${caminho}`;
  const ts = mexer.ts ?? Math.floor(Date.now() / 1000);
  const nonce = mexer.nonce ?? crypto.createHash('md5').update(String(++contadorNonce) + lado).digest('hex');
  const sig = mexer.sig ?? m.protocolo.assinarRequisicao(ctx.segredo, { metodo, caminho: caminhoCompleto, ts, nonce, corpo });
  const id = mexer.id ?? String(ctx.conexao._id);
  const url = `${lados[lado].base}${caminhoCompleto}?${query ? `${query}&` : ''}id=${id}&ts=${ts}&nonce=${nonce}&sig=${sig}`;
  const r = await fetch(url, { method: metodo, body: metodo === 'GET' ? undefined : corpo, headers: corpo ? { 'content-type': 'application/json' } : {} });
  const texto = await r.text();
  let json = null;
  try { json = JSON.parse(texto); } catch { /* sem JSON */ }
  return { status: r.status, json, cache: r.headers.get('cache-control') };
}

// O que precisa ser igual nos dois lados (IDs, selos e horários mudam, então saem).
function normalizar(r, ctx) {
  const json = r.json && { ...r.json };
  if (json?.pedidos) {
    json.pedidos = json.pedidos.map(p => {
      // Selo e link precisam estar certos para o segredo de cada lado.
      const { selo, seloLink, link, id, emitidoEm, ...resto } = p;
      const selado = m.protocolo.selarPedido(ctx.segredo, { id, tipo: p.tipo, conta: p.conta, nick: p.nick, tempo: p.tempo, avisos: p.avisos, somar: p.somar, motivo: p.motivo, aprovadoPor: p.aprovadoPor, emitidoEm, teste: p.teste });
      assert.equal(selo, selado.selo, 'selo confere');
      if (link) assert.equal(seloLink, m.protocolo.selarLink(ctx.segredo, { id }, link).seloLink, 'selo do link confere');
      return { ...resto, chaves: Object.keys(p).join(','), temLink: !!link };
    });
    delete json.agora;
  }
  return { status: r.status, json, cache: r.cache };
}

async function estadoDoBanco(ctx) {
  const pedidos = await m.PontePedidoGm.find({ guildId: ctx.conexao.guildId }).sort({ criadoEm: 1 }).lean();
  const conexao = await m.PonteConexaoGm.findById(ctx.conexao._id).lean();
  const usos = await m.PonteUso.find({ guildId: ctx.conexao.guildId }).lean();
  return {
    pedidos: pedidos.map(p => ({
      tipo: p.tipo, status: p.status, codigo: p.codigo, entregas: p.entregas, devolucoes: p.devolucoes, leaseS: p.leaseS,
      resultado: { nome: p.resultado?.nome, organizacao: p.resultado?.organizacao, conta: p.resultado?.conta, banido: p.resultado?.banido ?? null },
      temReenvio: !!p.reenviarApos, respondido: !!p.respondidoEm
    })),
    conexao: { pausada: conexao.pausada, versaoInclude: conexao.versaoInclude, prazoGamemodeS: conexao.prazoGamemodeS, modoTesteInformado: conexao.modoTesteInformado },
    usos: usos.map(u => `${u.acao}:${u.detalhes?.codigo || u.detalhes?.status || ''}`).sort()
  };
}

// O roteiro: tudo o que a gamemode faz, mais as recusas.
async function roteiro(lado, ctx) {
  const passos = [];
  const passo = async (nome, r) => passos.push({ nome, ...normalizar(r, ctx) });
  const [p0, p1, p2, p3] = ctx.pedidos.map(p => String(p._id));
  const res = (status, codigo, extra = {}) => JSON.stringify({ status, codigo, nome: 'Fulano_Tal', organizacao: 'Policia Militar [12] (Cabo - 6)', conta: 472860, ...extra });

  await passo('busca', await chamar(lado, ctx, '/pedidos', { query: 'limite=3&versao=1.0.3&teste=0&prazo=180' }));
  await passo('aplicada', await chamar(lado, ctx, `/resultados/${p0}`, { metodo: 'POST', corpo: res('aplicada', 'OK') }));
  await passo('repetida', await chamar(lado, ctx, `/resultados/${p0}`, { metodo: 'POST', corpo: res('aplicada', 'OK') }));
  await passo('conflito', await chamar(lado, ctx, `/resultados/${p0}`, { metodo: 'POST', corpo: res('aplicada', 'DUPLICADO') }));
  await passo('devolvida', await chamar(lado, ctx, `/resultados/${p1}`, { metodo: 'POST', corpo: res('devolvida', 'PAUSADO') }));
  await passo('timeout', await chamar(lado, ctx, `/resultados/${p2}`, { metodo: 'POST', corpo: res('erro', 'TIMEOUT_GAMEMODE') }));
  await passo('atrasada', await chamar(lado, ctx, `/resultados/${p2}`, { metodo: 'POST', corpo: res('aplicada', 'OK', { banido: 1, preso: '0', avisos: 2 }) }));
  await passo('nao-entregue', await chamar(lado, ctx, `/resultados/${p3}`, { metodo: 'POST', corpo: res('aplicada', 'OK') }));
  await passo('inexistente', await chamar(lado, ctx, `/resultados/${new mongoose.Types.ObjectId()}`, { metodo: 'POST', corpo: res('aplicada', 'OK') }));
  await passo('json-invalido', await chamar(lado, ctx, `/resultados/${p0}`, { metodo: 'POST', corpo: '{' }));
  await passo('codigo-invalido', await chamar(lado, ctx, `/resultados/${p0}`, { metodo: 'POST', corpo: '{"status":"aplicada","codigo":"X"}' }));
  await passo('corpo-grande', await chamar(lado, ctx, `/resultados/${p0}`, { metodo: 'POST', corpo: res('aplicada', 'OK', { nome: 'a'.repeat(2100) }) }));
  await passo('segunda-busca', await chamar(lado, ctx, '/pedidos', { query: 'limite=abc' }));
  await passo('rota-errada', await chamar(lado, ctx, '/outra'));
  await passo('metodo-errado', await chamar(lado, ctx, '/pedidos', { metodo: 'POST' }));
  await passo('sem-credencial', await chamar(lado, ctx, '/pedidos', { mexer: { id: 'x' } }));
  await passo('credencial-inexistente', await chamar(lado, ctx, '/pedidos', { mexer: { id: String(new mongoose.Types.ObjectId()) } }));
  await passo('relogio', await chamar(lado, ctx, '/pedidos', { mexer: { ts: Math.floor(Date.now() / 1000) - 120 } }));
  await passo('assinatura', await chamar(lado, ctx, '/pedidos', { mexer: { sig: '0'.repeat(64) } }));
  const nonce = 'e'.repeat(32);
  await passo('nonce-1', await chamar(lado, ctx, '/pedidos', { mexer: { nonce } }));
  await passo('nonce-repetido', await chamar(lado, ctx, '/pedidos', { mexer: { nonce } }));
  await passo('selo-invalido', await chamar(lado, ctx, `/resultados/${p1}`, { metodo: 'POST', corpo: res('recusada', 'SELO_INVALIDO') }));
  await passo('busca-pausada', await chamar(lado, ctx, '/pedidos'));
  return passos;
}

test('contrato: Node e Rust respondem igual e deixam o banco igual', { skip: pular }, async () => {
  const ctxNode = await preparar('111111111111111111');
  const ctxRust = await preparar('222222222222222222');
  const node = await roteiro('node', ctxNode);
  const rustPassos = await roteiro('rust', ctxRust);

  for (let i = 0; i < node.length; i++) {
    assert.deepEqual(rustPassos[i], node[i], `passo "${node[i].nome}"`);
  }
  assert.deepEqual(await estadoDoBanco(ctxRust), await estadoDoBanco(ctxNode), 'banco igual nos dois lados');

  // Só o Rust grava eventos para o Node fazer a parte do Discord.
  const eventos = await m.PonteEventoGm.find({ guildId: ctxRust.conexao.guildId }).lean();
  assert.ok(eventos.some(e => e.tipo === 'entregues'));
  assert.ok(eventos.filter(e => e.tipo === 'resultado').length >= 5);
  assert.equal(await m.PonteEventoGm.countDocuments({ guildId: ctxNode.conexao.guildId }), 0);
});
