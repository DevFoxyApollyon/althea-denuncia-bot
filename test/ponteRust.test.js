// ALTHEA 2.0: repasse da API da gamemode para o Rust e worker dos eventos que o Rust grava.
require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const { iniciarMongoMemoria } = require('./helpers/mongoMemoria');

process.env.PONTE_SAMP_ATIVA = '1';
process.env.PONTE_CHAVE_MESTRA = crypto.randomBytes(32).toString('base64');

const { criarRepasseGm, configDoRepasse } = require('../site/ponte/repasseGm');

let mongo;
let m;
const clienteFalso = { channels: { fetch: async () => null }, users: { fetch: async () => null } };

test.before(async () => {
  mongo = await iniciarMongoMemoria();
  m = {
    PonteConexaoGm: require('../models/PonteConexaoGm'),
    PontePedidoGm: require('../models/PontePedidoGm'),
    PontePunicao: require('../models/PontePunicao'),
    PonteEventoGm: require('../models/PonteEventoGm'),
    eventosGm: require('../services/ponteSamp/eventosGm'),
    cifra: require('../services/ponteSamp/cifra')
  };
});

test.after(async () => {
  await mongo?.parar();
});

// ---------- repasse ----------

// App com o repasse e, atrás dele, uma "API em Node" que só diz que atendeu.
async function appComRepasse(env, fetchFalso) {
  const app = express();
  app.use('/ponte/gm/v1', criarRepasseGm({ env, fetch: fetchFalso }));
  app.use('/ponte/gm/v1', (req, res) => res.json({ atendeu: 'node', corpo: Buffer.isBuffer(req.body) ? req.body.toString() : null }));
  const http = app.listen(0);
  return { http, base: `http://127.0.0.1:${http.address().port}` };
}

const ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const OUTRO = 'bbbbbbbbbbbbbbbbbbbbbbbb';

test('repasse: só liga com URL e segredo; lista de conexões opcional', () => {
  assert.equal(configDoRepasse({}), null);
  assert.equal(configDoRepasse({ PONTE_GM_RUST_URL: 'http://rust' }), null);
  assert.deepEqual(configDoRepasse({ PONTE_GM_RUST_URL: 'http://rust/', PONTE_GM_RUST_SEGREDO: 's', PONTE_GM_RUST_CONEXOES: ` ${ID}, ,${OUTRO}` }),
    { url: 'http://rust', segredo: 's', conexoes: [ID, OUTRO] });
});

test('repasse: manda o corpo exato, o IP e o segredo, e devolve a resposta do Rust', async () => {
  const chamadas = [];
  const fetchFalso = async (url, opcoes) => {
    chamadas.push({ url, opcoes });
    return new Response('{"ok":true,"de":"rust"}', { status: 201, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  };
  const { http, base } = await appComRepasse({ PONTE_GM_RUST_URL: 'http://rust:8080', PONTE_GM_RUST_SEGREDO: 'segredo' }, fetchFalso);
  try {
    const corpo = '{"status":"aplicada", "codigo":"OK"}';
    const r = await fetch(`${base}/ponte/gm/v1/resultados/${ID}?id=${ID}&ts=1&nonce=x&sig=y`, { method: 'POST', body: corpo, headers: { 'content-type': 'application/json' } });
    assert.equal(r.status, 201);
    assert.deepEqual(await r.json(), { ok: true, de: 'rust' });
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal(chamadas.length, 1);
    const { url, opcoes } = chamadas[0];
    assert.equal(url, `http://rust:8080/ponte/gm/v1/resultados/${ID}?id=${ID}&ts=1&nonce=x&sig=y`);
    assert.equal(opcoes.method, 'POST');
    assert.equal(Buffer.from(opcoes.body).toString(), corpo, 'corpo sem mudar nenhum byte');
    assert.equal(opcoes.headers['x-althea-repasse'], 'segredo');
    assert.ok(opcoes.headers['x-althea-ip']);

    // GET vai sem corpo.
    await fetch(`${base}/ponte/gm/v1/pedidos?id=${ID}`);
    assert.equal(chamadas[1].opcoes.body, undefined);
  } finally {
    http.close();
  }
});

test('repasse: conexão fora da lista e Rust fora do ar ficam com o Node', async () => {
  let chamadas = 0;
  const fetchFalso = async () => {
    chamadas++;
    throw new Error('connect ECONNREFUSED');
  };
  const { http, base } = await appComRepasse({ PONTE_GM_RUST_URL: 'http://rust', PONTE_GM_RUST_SEGREDO: 's', PONTE_GM_RUST_CONEXOES: ID }, fetchFalso);
  try {
    const fora = await fetch(`${base}/ponte/gm/v1/pedidos?id=${OUTRO}`).then(r => r.json());
    assert.equal(fora.atendeu, 'node');
    assert.equal(chamadas, 0, 'conexão fora da lista nem tenta o Rust');

    const r = await fetch(`${base}/ponte/gm/v1/resultados/x?id=${ID}`, { method: 'POST', body: '{"a":1}' }).then(r => r.json());
    assert.equal(chamadas, 1);
    assert.deepEqual(r, { atendeu: 'node', corpo: '{"a":1}' }, 'o Node atende com o mesmo corpo');
  } finally {
    http.close();
  }
});

test('repasse desligado: nem lê o corpo', async () => {
  const { http, base } = await appComRepasse({}, async () => assert.fail('não devia chamar o Rust'));
  try {
    const r = await fetch(`${base}/ponte/gm/v1/pedidos?id=${ID}`).then(r => r.json());
    assert.equal(r.atendeu, 'node');
  } finally {
    http.close();
  }
});

// ---------- eventos ----------

async function pedidoAplicado(guildId, extra = {}) {
  const conexao = await m.PonteConexaoGm.create({
    guildId, nome: 'GM Rust', segredoCifrado: m.cifra.cifrar(m.cifra.gerarSegredo()), ultimos4: 'abcd'
  });
  const punicao = await m.PontePunicao.create({
    denunciaId: new mongoose.Types.ObjectId(), guildId, status: 'executando', origem: 'topico',
    alvos: [{ contaId: '472860', cmd: 'ban', tempo: 5, avisos: 1, motivo: 'DM', regra: 'x' }]
  });
  const pedido = await m.PontePedidoGm.create({
    punicaoId: punicao._id, alvoId: punicao.alvos[0]._id, guildId, conexaoId: conexao._id, tipo: 'ban', conta: 472860,
    tempo: 5, avisos: 1, motivo: 'DM [DC]', aprovadoPor: 'staff', teste: false, status: 'aplicada', codigo: 'OK',
    respondidoEm: new Date(), entregueEm: new Date(Date.now() - 5000), ...extra
  });
  return { conexao, punicao, pedido };
}

const eventoResultado = ({ conexao, punicao, pedido }, extra = {}) => m.PonteEventoGm.create({
  tipo: 'resultado', guildId: conexao.guildId, conexaoId: conexao._id, pedidoId: pedido._id, punicaoId: punicao._id,
  novo: true, dados: { status: 'aplicada', codigo: 'OK', nome: 'Fulano_Tal', organizacao: '', conta: 472860 }, ...extra
});

test('eventos: resultado do Rust registra a aplicada e fecha a punição, uma vez só mesmo repetido', async () => {
  const caso = await pedidoAplicado('guild-rust-1');
  const ev = await eventoResultado(caso);
  assert.equal(await m.eventosGm.processarEventos(clienteFalso), 1);

  const punicao = await m.PontePunicao.findById(caso.punicao._id).lean();
  assert.equal(punicao.status, 'aplicada');
  assert.equal(punicao.resultado.filter(r => r.ok).length, 1);
  assert.equal(punicao.resultado[0].pc, 'gamemode:GM Rust');
  const feito = await m.PonteEventoGm.findById(ev._id).lean();
  assert.ok(feito.processadoEm);
  assert.equal(feito.tentativas, 1);

  // O mesmo evento de novo (ex.: o Node caiu antes de marcar como processado).
  await eventoResultado(caso);
  await eventoResultado(caso, { novo: false });
  assert.equal(await m.eventosGm.processarEventos(clienteFalso), 2);
  const depois = await m.PontePunicao.findById(caso.punicao._id).lean();
  assert.equal(depois.resultado.filter(r => r.ok).length, 1, 'o registro não entra duas vezes');
});

test('eventos: avisos no Discord saem uma vez mesmo com o evento repetido', async () => {
  const caso = await pedidoAplicado('guild-rust-avisos', { status: 'recusada', codigo: 'CONTA_PROTEGIDA' });
  const ev = await eventoResultado(caso, { dados: { status: 'recusada', codigo: 'CONTA_PROTEGIDA', nome: 'Fulano_Tal', conta: 472860 } });
  const avisoOrganizacao = require('../services/ponteSamp/avisoOrganizacao');
  const original = avisoOrganizacao.avisarContaProtegida;
  let avisos = 0;
  avisoOrganizacao.avisarContaProtegida = async () => { avisos++; return true; };
  try {
    await m.eventosGm.processarEventos(clienteFalso);
    // Como se o Node tivesse caído antes de marcar o evento como processado.
    await m.PonteEventoGm.updateOne({ _id: ev._id }, { $set: { processadoEm: null, processandoAte: null } });
    await m.eventosGm.processarEventos(clienteFalso);
  } finally {
    avisoOrganizacao.avisarContaProtegida = original;
  }
  assert.equal(avisos, 1);
  assert.equal((await m.PonteEventoGm.findById(ev._id).lean()).tentativas, 2);
});

test('eventos: entregues, IP bloqueado e pedido que sumiu não travam a fila', async () => {
  await m.PonteEventoGm.create({ tipo: 'entregues', guildId: 'g', punicaoIds: [new mongoose.Types.ObjectId()] });
  await m.PonteEventoGm.create({ tipo: 'ip_bloqueado', guildId: '', ip: '203.0.113.7', minutos: 10 });
  await m.PonteEventoGm.create({ tipo: 'resultado', guildId: 'g', pedidoId: new mongoose.Types.ObjectId(), novo: true, dados: {} });
  assert.equal(await m.eventosGm.processarEventos(clienteFalso), 3);
  assert.equal(await m.PonteEventoGm.countDocuments({ processadoEm: null }), 0);
});

test('eventos: falha repetida desiste depois de 5 tentativas', async () => {
  const PontePedidoGm = m.PontePedidoGm;
  const original = PontePedidoGm.findById;
  const ev = await m.PonteEventoGm.create({ tipo: 'resultado', guildId: 'g', pedidoId: new mongoose.Types.ObjectId(), novo: true });
  PontePedidoGm.findById = () => ({ lean: async () => { throw new Error('banco piscou'); } });
  try {
    let relogio = Date.now();
    for (let i = 0; i < 6; i++) {
      await m.eventosGm.processarEventos(clienteFalso, () => relogio);
      relogio += 61 * 1000;
    }
  } finally {
    PontePedidoGm.findById = original;
  }
  const feito = await m.PonteEventoGm.findById(ev._id).lean();
  assert.equal(feito.tentativas, m.eventosGm.MAX_TENTATIVAS);
  assert.ok(feito.processadoEm, 'marcado para não tentar para sempre');
  assert.match(feito.erro, /banco piscou/);
});

test('eventos: ponteeventosgm vence em 7 dias', async () => {
  const ev = await m.PonteEventoGm.create({ tipo: 'entregues', guildId: 'g', processadoEm: new Date() });
  const dias = (ev.dataRetencaoAte - ev.criadoEm) / 86400000;
  assert.ok(Math.abs(dias - 7) < 0.01, `prazo de ${dias} dias`);
});
