require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const { iniciarMongoMemoria } = require('./helpers/mongoMemoria');

process.env.PONTE_SAMP_ATIVA = '1';
process.env.PONTE_CHAVE_MESTRA = crypto.randomBytes(32).toString('base64');

// Cópia de gamemode/teste/vetores_protocolo.json (o include fica fora do bot, em althea-gamemode).
const vetores = require('./fixtures/vetores_protocolo_gm.json');
const protocolo = require('../services/ponteSamp/protocoloGm');
const cifra = require('../services/ponteSamp/cifra');
const { PRAZOS_EM_DIAS, CAMPO_RETENCAO, COLECOES_PERMANENTES } = require('../utils/retencaoDados');

let mongo;
let http;
let base;
let m; // models e serviços, carregados depois do Mongo subir
// Relógio da API: null usa o relógio de verdade.
let relogioMs = null;
const agora = () => relogioMs ?? Date.now();

test.before(async () => {
  mongo = await iniciarMongoMemoria();
  m = {
    PonteServidor: require('../models/PonteServidor'),
    PonteConexaoGm: require('../models/PonteConexaoGm'),
    PontePedidoGm: require('../models/PontePedidoGm'),
    PontePunicao: require('../models/PontePunicao'),
    PonteUso: require('../models/PonteUso'),
    pedidosGm: require('../services/ponteSamp/pedidosGm'),
    criarApiGamemode: require('../site/ponte/apiGamemode').criarApiGamemode
  };
  await Promise.all(['PontePedidoGm', 'PontePunicao', 'PonteServidor'].map(nome => m[nome].init()));

  const app = express();
  app.use('/ponte/gm/v1', m.criarApiGamemode({ agora, limites: { buscas: 10000, resultados: 10000, falhas: 10000 } }));
  http = app.listen(0);
  base = `http://127.0.0.1:${http.address().port}`;
});

test.after(async () => {
  http?.close();
  await mongo?.parar();
});

// ---------- ajudantes ----------

async function guildGm(guildId, { segredo = cifra.gerarSegredo(), ips = [] } = {}) {
  await m.PonteServidor.updateOne({ guildId }, { $set: { ativo: true } }, { upsert: true });
  const conexao = await m.PonteConexaoGm.create({
    guildId, nome: `GM ${guildId}`, segredoCifrado: cifra.cifrar(segredo), ultimos4: segredo.slice(-4), ipsPermitidos: ips
  });
  return { conexao, segredo };
}

// Punição em execução pela gamemode, com um pedido aprovado por alvo.
async function punicaoComPedidos(guildId, qtd = 1, extra = {}) {
  const alvos = Array.from({ length: qtd }, (_, i) => ({ contaId: String(1000 + i), cmd: 'ban', tempo: 5, avisos: 1, motivo: 'DM', regra: 'x' }));
  const punicao = await m.PontePunicao.create({
    denunciaId: new mongoose.Types.ObjectId(), guildId, origem: 'canal_staff', status: 'executando', alvos
  });
  const pedidos = await m.PontePedidoGm.insertMany(punicao.alvos.map((a, i) => ({
    punicaoId: punicao._id, alvoId: a._id, guildId, tipo: 'ban', conta: Number(a.contaId), tempo: 5, avisos: 1,
    somar: true, motivo: 'DM [DC]', aprovadoPor: 'joao.staff', teste: false, criadoEm: new Date(Date.now() + i), ...extra
  })));
  return { punicao, pedidos };
}

// Requisição assinada como o include faz. "mexer" altera um pedaço depois de assinar.
async function chamar(conexao, segredo, caminho, { metodo = 'GET', corpo = '', query = '', ts, nonce, mexer = {} } = {}) {
  const caminhoCompleto = `/ponte/gm/v1${caminho}`;
  const dados = {
    metodo, caminho: caminhoCompleto, ts: ts ?? Math.floor(agora() / 1000),
    nonce: nonce ?? crypto.randomBytes(16).toString('hex'), corpo
  };
  const sig = protocolo.assinarRequisicao(segredo, dados);
  const params = new URLSearchParams({ id: String(conexao._id), ts: String(dados.ts), nonce: dados.nonce, sig, ...mexer.query });
  for (const [k, v] of Object.entries(mexer.query || {})) if (v === undefined) params.delete(k);
  const resposta = await fetch(`${base}${caminhoCompleto}?${query ? `${query}&` : ''}${params}`, {
    method: metodo, body: metodo === 'GET' ? undefined : (mexer.corpo ?? corpo)
  });
  return { status: resposta.status, corpo: await resposta.json() };
}

const resultado = (status, codigo, extra = {}) => JSON.stringify({ status, codigo, nome: 'Fulano_Tal', organizacao: '', conta: 0, ...extra });

// ---------- 1. Vetores do protocolo (conferidos dentro do Pawn) ----------

test('vetores de requisição: canônico e assinatura batem com o protocoloGm', () => {
  assert.equal(vetores.protocolo, 'gm/v1');
  for (const v of vetores.requisicoes) {
    const dados = { metodo: v.metodo, caminho: v.caminho, ts: v.ts, nonce: v.nonce, corpo: v.corpo };
    assert.equal(protocolo.canonicoRequisicao(dados), v.canonico);
    assert.equal(protocolo.assinarRequisicao(vetores.segredo, dados), v.assinatura);
    // O corpo chega como Buffer na rota: o resultado precisa ser o mesmo.
    assert.equal(protocolo.assinaturaConfere(vetores.segredo, { ...dados, corpo: Buffer.from(v.corpo, 'utf8') }, v.assinatura), true);
    assert.equal(protocolo.assinaturaConfere(vetores.segredo, { ...dados, corpo: v.corpo + ' ' }, v.assinatura), false);
  }
});

test('vetores de pedido: canônico e selo batem com o protocoloGm', () => {
  for (const v of vetores.pedidos) {
    assert.equal(protocolo.canonicoPedido(v.pedido), v.canonico);
    assert.equal(protocolo.selarPedido(vetores.segredo, v.pedido).selo, v.selo);
  }
});

test('assinatura com formato inválido é recusada sem lançar erro', () => {
  const dados = { metodo: 'GET', caminho: '/ponte/gm/v1/pedidos', ts: 1, nonce: '0'.repeat(32), corpo: '' };
  for (const sig of [undefined, '', 'xyz', 'A'.repeat(64), '0'.repeat(63)]) {
    assert.equal(protocolo.assinaturaConfere(vetores.segredo, dados, sig), false);
  }
});

// --- Cifra do segredo ---

test('cifra: ida e volta devolve o segredo original, com IV diferente a cada vez', () => {
  const segredo = cifra.gerarSegredo();
  assert.match(segredo, /^[0-9a-f]{64}$/);
  const a = cifra.cifrar(segredo);
  const b = cifra.cifrar(segredo);
  assert.notEqual(a.iv, b.iv);
  assert.equal(Buffer.from(a.iv, 'base64').length, 12);
  assert.equal(cifra.decifrar(a), segredo);
  assert.equal(cifra.decifrar(b), segredo);
});

// O mesmo vetor é conferido em ../althea-rs/crates/althea-cifra/tests/vetores.rs (ALTHEA 2.0, projeto separado; cópia do vetor em ../althea-rs/fixtures).
test('cifra: abre o que o Rust cifrou e o que o Node cifrou (vetor compartilhado)', () => {
  const v = require('./fixtures/vetores_cifra.json');
  const chave = Buffer.from(v.chave, 'base64');
  assert.equal(cifra.decifrar(v.cifradoRust, chave), v.segredo);
  assert.equal(cifra.decifrar(v.cifradoNode, chave), v.segredo);
});

test('cifra: dados, tag ou IV adulterados fazem o decifrar falhar', () => {
  const obj = cifra.cifrar(cifra.gerarSegredo());
  const virar = (b64) => {
    const buf = Buffer.from(b64, 'base64');
    buf[0] ^= 1;
    return buf.toString('base64');
  };
  assert.throws(() => cifra.decifrar({ ...obj, dados: virar(obj.dados) }));
  assert.throws(() => cifra.decifrar({ ...obj, tag: virar(obj.tag) }));
  assert.throws(() => cifra.decifrar({ ...obj, iv: virar(obj.iv) }));
});

test('cifra: outra chave mestra não decifra', () => {
  const obj = cifra.cifrar('abc');
  const original = process.env.PONTE_CHAVE_MESTRA;
  try {
    process.env.PONTE_CHAVE_MESTRA = crypto.randomBytes(32).toString('base64');
    assert.throws(() => cifra.decifrar(obj));
  } finally {
    process.env.PONTE_CHAVE_MESTRA = original;
  }
});

test('cifra: sem chave mestra (ou com tamanho errado) não cifra', () => {
  const original = process.env.PONTE_CHAVE_MESTRA;
  try {
    for (const valor of ['', crypto.randomBytes(16).toString('base64')]) {
      process.env.PONTE_CHAVE_MESTRA = valor;
      assert.equal(cifra.chaveMestraConfigurada(), false);
      assert.throws(() => cifra.cifrar('abc'), /PONTE_CHAVE_MESTRA/);
    }
  } finally {
    process.env.PONTE_CHAVE_MESTRA = original;
  }
  assert.equal(cifra.chaveMestraConfigurada(), true);
});

// --- Models ---

test('models da gamemode registram com a retenção certa', () => {
  const PonteConexaoGm = require('../models/PonteConexaoGm');
  const PontePedidoGm = require('../models/PontePedidoGm');
  assert.equal(PonteConexaoGm.collection.name, 'ponteconexoesgm');
  assert.equal(PontePedidoGm.collection.name, 'pontepedidosgm');
  assert.ok(COLECOES_PERMANENTES.includes('ponteconexoesgm'));
  assert.equal(PonteConexaoGm.schema.path(CAMPO_RETENCAO), undefined);
  assert.ok(PontePedidoGm.schema.path(CAMPO_RETENCAO));
  assert.equal(PRAZOS_EM_DIAS.pontepedidosgm, 90);
  // Como o resto da ponte, as duas ficam no banco secundário.
  const { secondaryConnection } = require('../utils/persistencia');
  assert.equal(PonteConexaoGm.db, secondaryConnection);
  assert.equal(PontePedidoGm.db, secondaryConnection);
});

test('pedido da gamemode: índice único por punição, alvo e rodada', () => {
  const PontePedidoGm = require('../models/PontePedidoGm');
  const indices = PontePedidoGm.schema.indexes();
  const unico = indices.find(([campos]) => campos.punicaoId === 1 && campos.alvoId === 1 && campos.rodada === 1);
  assert.ok(unico);
  assert.equal(unico[1].unique, true);
  assert.ok(indices.some(([campos]) => campos.guildId === 1 && campos.status === 1 && campos.criadoEm === 1));
  assert.ok(indices.some(([campos]) => campos.status === 1 && campos.leaseAte === 1));
});

test('pedido da gamemode valida tipo e status, e nasce em modo teste', () => {
  const PontePedidoGm = require('../models/PontePedidoGm');
  const erro = new PontePedidoGm({ tipo: 'kick', status: 'outro' }).validateSync();
  for (const campo of ['punicaoId', 'alvoId', 'guildId', 'tipo', 'status', 'motivo', 'aprovadoPor']) {
    assert.ok(erro.errors[campo], campo);
  }
  const doc = new PontePedidoGm({});
  assert.equal(doc.status, 'aprovado');
  assert.equal(doc.rodada, 1);
  assert.equal(doc.teste, true);
});

test('guild nova usa os limites padrão da gamemode', () => {
  const PonteServidor = require('../models/PonteServidor');
  const doc = new PonteServidor({ guildId: '1' });
  assert.deepEqual(doc.toObject().gm, {
    pausado: false, maxBanDias: 90, permitirPermanente: true, maxCadeiaMin: 300,
    maxAvisos: 3, modoTeste: true
  });
});

test('auditoria aceita as ações da gamemode', () => {
  const PonteUso = require('../models/PonteUso');
  for (const acao of ['gm_busca', 'gm_resultado', 'gm_auth_falhou', 'gm_selo_invalido', 'gm_enviar',
    'gm_cancelar', 'gm_incerto_ok', 'gm_incerto_reenviar', 'gm_credencial']) {
    assert.equal(new PonteUso({ acao }).validateSync(), undefined, acao);
  }
});

test('conexão da gamemode nasce ativa, sem pausa e exige o segredo cifrado', () => {
  const PonteConexaoGm = require('../models/PonteConexaoGm');
  const erro = new PonteConexaoGm({}).validateSync();
  assert.ok(erro.errors.guildId);
  assert.ok(erro.errors.nome);
  assert.ok(erro.errors['segredoCifrado.dados']);
  const doc = new PonteConexaoGm({ guildId: '1', nome: 'Brasil RP', segredoCifrado: cifra.cifrar('x') });
  assert.equal(doc.validateSync(), undefined);
  assert.equal(doc.status, 'ativa');
  assert.equal(doc.pausada, false);
  assert.deepEqual(doc.ipsPermitidos, []);
});

// ---------- 1. Vetores pela rota real ----------

test('rota real aceita as requisições dos vetores, com o relógio no horário deles', async () => {
  const [vGet, vPost] = vetores.requisicoes;
  const { conexao } = await guildGm('800', { segredo: vetores.segredo });
  const pedidoId = vPost.caminho.split('/').pop();
  const { punicao } = await punicaoComPedidos('800', 1, { _id: new mongoose.Types.ObjectId(pedidoId), status: 'entregue' });
  await m.PontePedidoGm.updateOne({ _id: pedidoId }, { $set: { conexaoId: conexao._id } });

  const pedirCru = (v) => fetch(`${base}${v.caminho}?${new URLSearchParams({ id: String(conexao._id), ts: String(v.ts), nonce: v.nonce, sig: v.assinatura })}`, {
    method: v.metodo, body: v.metodo === 'GET' ? undefined : v.corpo
  }).then(async r => ({ status: r.status, corpo: await r.json() }));

  try {
    relogioMs = vGet.ts * 1000;
    const busca = await pedirCru(vGet);
    assert.equal(busca.status, 200, JSON.stringify(busca.corpo));
    assert.equal(busca.corpo.agora, vGet.ts);
    relogioMs = vPost.ts * 1000;
    const envio = await pedirCru(vPost);
    assert.equal(envio.status, 200, JSON.stringify(envio.corpo));
  } finally {
    relogioMs = null;
  }
  const pedido = await m.PontePedidoGm.findById(pedidoId).lean();
  assert.equal(pedido.status, 'aplicada');
  assert.equal(pedido.resultado.organizacao, 'Policia Militar · ID 6', 'o número entre colchetes é o ID da organização');
  const fechada = await m.PontePunicao.findById(punicao._id).lean();
  assert.equal(fechada.status, 'aplicada');
  assert.equal(fechada.resultado[0].pc, 'gamemode:GM 800');
  assert.equal(fechada.resultado[0].comando, 'gamemode: ban 5d +1 aviso');
  assert.equal(fechada.resultado[0].contaId, '472860');
});

test('pedido entregue sai com o selo que a gamemode confere', async () => {
  const { conexao, segredo } = await guildGm('801');
  await punicaoComPedidos('801', 2);
  const r = await chamar(conexao, segredo, '/pedidos', { query: 'limite=10&versao=1.0.0&teste=1' });
  assert.equal(r.status, 200);
  assert.equal(r.corpo.pedidos.length, 2);
  for (const p of r.corpo.pedidos) {
    const { selo, ...semSelo } = p;
    assert.equal(protocolo.selarPedido(segredo, semSelo).selo, selo);
    assert.equal(p.motivo, 'DM [DC]');
    assert.equal(p.somar, true);
  }
  const salvo = await m.PonteConexaoGm.findById(conexao._id).lean();
  assert.equal(salvo.versaoInclude, '1.0.0');
  assert.equal(salvo.modoTesteInformado, true);
  assert.ok(salvo.ultimoContatoEm);
  // Já entregues: a próxima busca vem vazia.
  assert.equal((await chamar(conexao, segredo, '/pedidos')).corpo.pedidos.length, 0);
});

// ---------- 2. Autenticação ----------

test('autenticação: sig ausente, relógio, nonce repetido e corpo alterado', async () => {
  const { conexao, segredo } = await guildGm('810');
  const semSig = await chamar(conexao, segredo, '/pedidos', { mexer: { query: { sig: undefined } } });
  assert.equal(semSig.status, 401);
  assert.equal(semSig.corpo.codigo, 'ASSINATURA');

  // 65 s (não 61): se o segundo virar entre o teste e o servidor, 61 vira 60 e passa.
  for (const desvio of [65, -65]) {
    const r = await chamar(conexao, segredo, '/pedidos', { ts: Math.floor(Date.now() / 1000) + desvio });
    assert.equal(r.status, 401);
    assert.equal(r.corpo.codigo, 'RELOGIO');
  }

  const nonce = crypto.randomBytes(16).toString('hex');
  assert.equal((await chamar(conexao, segredo, '/pedidos', { nonce })).status, 200);
  const repetido = await chamar(conexao, segredo, '/pedidos', { nonce });
  assert.equal(repetido.status, 401);
  assert.equal(repetido.corpo.codigo, 'NONCE');

  const { pedidos } = await punicaoComPedidos('810', 1, { status: 'entregue', conexaoId: conexao._id });
  const corpo = resultado('aplicada', 'OK');
  const alterado = await chamar(conexao, segredo, `/resultados/${pedidos[0]._id}`, { metodo: 'POST', corpo, mexer: { corpo: corpo.replace('Fulano', 'Fulanp') } });
  assert.equal(alterado.status, 401);
  assert.equal(alterado.corpo.codigo, 'ASSINATURA');

  const outroSegredo = await chamar(conexao, cifra.gerarSegredo(), '/pedidos');
  assert.equal(outroSegredo.corpo.codigo, 'ASSINATURA');
  assert.ok(await m.PonteUso.exists({ acao: 'gm_auth_falhou', guildId: '810' }));
});

test('autenticação: IP fora da lista e conexão revogada dão 403', async () => {
  const fora = await guildGm('811', { ips: ['203.0.113.9'] });
  const ip = await chamar(fora.conexao, fora.segredo, '/pedidos');
  assert.deepEqual([ip.status, ip.corpo.codigo], [403, 'IP']);

  const liberado = await guildGm('812', { ips: ['127.0.0.1'] });
  assert.equal((await chamar(liberado.conexao, liberado.segredo, '/pedidos')).status, 200);

  const revogada = await guildGm('813');
  await m.PonteConexaoGm.updateOne({ _id: revogada.conexao._id }, { $set: { status: 'revogada' } });
  const r = await chamar(revogada.conexao, revogada.segredo, '/pedidos');
  assert.deepEqual([r.status, r.corpo.codigo], [403, 'REVOGADA']);

  // Servidor com o campo antigo "executor: pc" no banco: vale como gamemode.
  const antigo = await guildGm('814');
  await m.PonteServidor.collection.updateOne({ guildId: '814' }, { $set: { executor: 'pc' } });
  assert.equal((await chamar(antigo.conexao, antigo.segredo, '/pedidos')).status, 200);

  const inexistente = await chamar({ _id: new mongoose.Types.ObjectId() }, cifra.gerarSegredo(), '/pedidos');
  assert.deepEqual([inexistente.status, inexistente.corpo.codigo], [401, 'CREDENCIAL']);
});

test('autenticação: sem chave mestra a API responde 503', async () => {
  const { conexao, segredo } = await guildGm('816');
  const original = process.env.PONTE_CHAVE_MESTRA;
  try {
    process.env.PONTE_CHAVE_MESTRA = '';
    assert.equal((await chamar(conexao, segredo, '/pedidos')).status, 503);
  } finally {
    process.env.PONTE_CHAVE_MESTRA = original;
  }
});

test('autenticação: falhas demais no minuto bloqueiam o IP', async () => {
  const app = express();
  app.use('/ponte/gm/v1', m.criarApiGamemode({ limites: { falhas: 3 } }));
  const servidor = app.listen(0);
  try {
    const url = `http://127.0.0.1:${servidor.address().port}/ponte/gm/v1/pedidos?id=x`;
    const codigos = [];
    for (let i = 0; i < 5; i++) codigos.push((await fetch(url)).status);
    assert.deepEqual(codigos, [401, 401, 401, 401, 429]);
  } finally {
    servidor.close();
  }
});

test('pausa pelo Discord ou na conexão: busca vem vazia e nada é entregue', async () => {
  const { conexao, segredo } = await guildGm('817');
  await punicaoComPedidos('817', 1);
  await m.PonteServidor.updateOne({ guildId: '817' }, { $set: { 'gm.pausado': true } });
  const r = await chamar(conexao, segredo, '/pedidos');
  assert.equal(r.corpo.pausado, true);
  assert.deepEqual(r.corpo.pedidos, []);
  assert.equal(await m.PontePedidoGm.countDocuments({ guildId: '817', status: 'aprovado' }), 1);
});

// ---------- 3. Isolamento ----------

test('isolamento: a conexão da guild A não recebe nem responde pedido da guild B', async () => {
  const a = await guildGm('820');
  const b = await guildGm('821');
  const { pedidos } = await punicaoComPedidos('821', 2);
  assert.equal((await chamar(a.conexao, a.segredo, '/pedidos')).corpo.pedidos.length, 0);

  const entregues = (await chamar(b.conexao, b.segredo, '/pedidos')).corpo.pedidos;
  assert.equal(entregues.length, 2);
  const r = await chamar(a.conexao, a.segredo, `/resultados/${pedidos[0]._id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK') });
  assert.equal(r.status, 404);
  assert.equal((await m.PontePedidoGm.findById(pedidos[0]._id).lean()).status, 'entregue');
});

// ---------- 4. Entrega atômica ----------

test('entrega atômica: duas buscas ao mesmo tempo recebem conjuntos disjuntos', async () => {
  const { conexao, segredo } = await guildGm('830');
  await punicaoComPedidos('830', 15);
  const [x, y] = await Promise.all([
    chamar(conexao, segredo, '/pedidos', { query: 'limite=20' }),
    chamar(conexao, segredo, '/pedidos', { query: 'limite=20' })
  ]);
  const ids = [...x.corpo.pedidos, ...y.corpo.pedidos].map(p => p.id);
  assert.equal(ids.length, 15);
  assert.equal(new Set(ids).size, 15);
  assert.equal(await m.PontePedidoGm.countDocuments({ guildId: '830', status: 'entregue', entregas: 1 }), 15);
});

test('limite da busca vai de 1 a 20', async () => {
  const { conexao, segredo } = await guildGm('831');
  await punicaoComPedidos('831', 25);
  assert.equal((await chamar(conexao, segredo, '/pedidos', { query: 'limite=99' })).corpo.pedidos.length, 20);
  assert.equal((await chamar(conexao, segredo, '/pedidos', { query: 'limite=1' })).corpo.pedidos.length, 1);
  assert.equal((await chamar(conexao, segredo, '/pedidos', { query: 'limite=0' })).corpo.pedidos.length, 4);
});

// ---------- 5. Idempotência ----------

test('resultado: repetição idêntica dá 200, resultado diferente dá 409', async () => {
  const { conexao, segredo } = await guildGm('840');
  const { punicao, pedidos } = await punicaoComPedidos('840', 1);
  await chamar(conexao, segredo, '/pedidos');
  const caminho = `/resultados/${pedidos[0]._id}`;
  assert.equal((await chamar(conexao, segredo, caminho, { metodo: 'POST', corpo: resultado('aplicada', 'OK') })).status, 200);
  assert.equal((await chamar(conexao, segredo, caminho, { metodo: 'POST', corpo: resultado('aplicada', 'OK') })).status, 200);
  assert.equal((await chamar(conexao, segredo, caminho, { metodo: 'POST', corpo: resultado('recusada', 'JA_BANIDO') })).status, 409);
  const p = await m.PontePunicao.findById(punicao._id).lean();
  assert.equal(p.resultado.length, 1);
  assert.equal(p.status, 'aplicada');
  assert.equal(await m.PonteUso.countDocuments({ acao: 'gm_resultado', punicaoId: punicao._id }), 1);

  const invalido = await chamar(conexao, segredo, caminho, { metodo: 'POST', corpo: resultado('aplicada', 'JA_BANIDO') });
  assert.equal(invalido.status, 400);
  const inexistente = await chamar(conexao, segredo, `/resultados/${new mongoose.Types.ObjectId()}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK') });
  assert.equal(inexistente.status, 404);
});

test('nenhum alvo aplicado (só recusadas): a punição volta para aceita; simulada fecha como aplicada (simulada)', async () => {
  const { conexao, segredo } = await guildGm('841');
  const { punicao, pedidos } = await punicaoComPedidos('841', 2);
  await chamar(conexao, segredo, '/pedidos');
  await chamar(conexao, segredo, `/resultados/${pedidos[0]._id}`, { metodo: 'POST', corpo: resultado('recusada', 'CONTA_PROTEGIDA') });
  assert.equal((await m.PontePunicao.findById(punicao._id).lean()).status, 'executando');
  await chamar(conexao, segredo, `/resultados/${pedidos[1]._id}`, { metodo: 'POST', corpo: resultado('recusada', 'RECUSADO') });
  const p = await m.PontePunicao.findById(punicao._id).lean();
  assert.equal(p.status, 'aceita');
  assert.equal(p.resultado.length, 0);

  // Modo teste: simulada fecha como aplicada, com o resultado marcado como simulado.
  const outra = await punicaoComPedidos('841', 1);
  await chamar(conexao, segredo, '/pedidos');
  await chamar(conexao, segredo, `/resultados/${outra.pedidos[0]._id}`, { metodo: 'POST', corpo: resultado('simulada', 'SIMULADA') });
  const simulada = await m.PontePunicao.findById(outra.punicao._id).lean();
  assert.equal(simulada.status, 'aplicada');
  assert.equal(simulada.resultado[0].resposta, 'SIMULADA');
});

test('selo inválido pausa a conexão no Althea e fica auditado', async () => {
  const { conexao, segredo } = await guildGm('842');
  const { pedidos } = await punicaoComPedidos('842', 1);
  await chamar(conexao, segredo, '/pedidos');
  assert.equal((await chamar(conexao, segredo, `/resultados/${pedidos[0]._id}`, { metodo: 'POST', corpo: resultado('recusada', 'SELO_INVALIDO') })).status, 200);
  assert.equal((await m.PonteConexaoGm.findById(conexao._id).lean()).pausada, true);
  assert.ok(await m.PonteUso.exists({ acao: 'gm_selo_invalido', guildId: '842' }));
  assert.equal((await chamar(conexao, segredo, '/pedidos')).corpo.pausado, true);
});

// ---------- 6. Devolvida, erro e lease ----------

test('devolvida volta para aprovado até 5 vezes; na 6ª vira erro; LIMITE_HORA não conta', async () => {
  const { conexao, segredo } = await guildGm('850');
  const { punicao, pedidos } = await punicaoComPedidos('850', 1);
  const caminho = `/resultados/${pedidos[0]._id}`;
  for (let i = 1; i <= 5; i++) {
    assert.equal((await chamar(conexao, segredo, '/pedidos')).corpo.pedidos.length, 1, `entrega ${i}`);
    assert.equal((await chamar(conexao, segredo, caminho, { metodo: 'POST', corpo: resultado('devolvida', 'PAUSADO') })).status, 200);
    const p = await m.PontePedidoGm.findById(pedidos[0]._id).lean();
    assert.deepEqual([p.status, p.devolucoes], ['aprovado', i]);
  }
  // Repetição da mesma devolução não conta de novo.
  assert.equal((await chamar(conexao, segredo, caminho, { metodo: 'POST', corpo: resultado('devolvida', 'PAUSADO') })).status, 200);
  assert.equal((await m.PontePedidoGm.findById(pedidos[0]._id).lean()).devolucoes, 5);

  // LIMITE_HORA (a gamemode pausa 5 minutos e volta): não conta, volta para a fila.
  await chamar(conexao, segredo, '/pedidos');
  await chamar(conexao, segredo, caminho, { metodo: 'POST', corpo: resultado('devolvida', 'LIMITE_HORA') });
  let p = await m.PontePedidoGm.findById(pedidos[0]._id).lean();
  assert.deepEqual([p.status, p.devolucoes], ['aprovado', 5]);

  await chamar(conexao, segredo, '/pedidos');
  await chamar(conexao, segredo, caminho, { metodo: 'POST', corpo: resultado('devolvida', 'PAUSADO') });
  p = await m.PontePedidoGm.findById(pedidos[0]._id).lean();
  assert.deepEqual([p.status, p.devolucoes, p.entregas], ['erro', 6, 7]);
  assert.equal((await m.PontePunicao.findById(punicao._id).lean()).status, 'aceita');
});

test('segunda tentativa: TIMEOUT_GAMEMODE e lease vencido viram incerto e não voltam sozinhos; resposta atrasada resolve', async () => {
  const { conexao, segredo } = await guildGm('851');
  const { pedidos } = await punicaoComPedidos('851', 2);
  await chamar(conexao, segredo, '/pedidos');
  // Já é a segunda tentativa: não volta sozinho (a primeira é testada à parte).
  await m.PontePedidoGm.updateMany({ guildId: '851' }, { $set: { reenvioAutomatico: true } });

  await chamar(conexao, segredo, `/resultados/${pedidos[0]._id}`, { metodo: 'POST', corpo: resultado('erro', 'TIMEOUT_GAMEMODE') });
  assert.equal((await m.PontePedidoGm.findById(pedidos[0]._id).lean()).status, 'incerto');

  // Antes do lease vencer nada muda; depois, o entregue sem resposta vira incerto.
  // (o job é global: outros testes deixam entregues em outras guilds)
  const daGuild = (lista) => lista.filter(p => p.guildId === '851').map(p => String(p._id));
  assert.deepEqual(daGuild(await m.pedidosGm.marcarIncertos(Date.now())), []);
  const marcados = await m.pedidosGm.marcarIncertos(Date.now() + (m.pedidosGm.LEASE_S + 1) * 1000);
  assert.deepEqual(daGuild(marcados), [String(pedidos[1]._id)]);

  // Incerto não é entregue de novo.
  assert.equal((await chamar(conexao, segredo, '/pedidos')).corpo.pedidos.length, 0);
  assert.equal(await m.PontePedidoGm.countDocuments({ guildId: '851', status: 'incerto' }), 2);

  // A resposta atrasada da gamemode resolve o incerto.
  assert.equal((await chamar(conexao, segredo, `/resultados/${pedidos[1]._id}`, { metodo: 'POST', corpo: resultado('aplicada', 'DUPLICADO') })).status, 200);
  assert.equal((await m.PontePedidoGm.findById(pedidos[1]._id).lean()).status, 'aplicada');
});

// ---------- Etapa 3: Discord (enviar, editar, cancelar) ----------

const discordGm = () => require('../services/ponteSamp/discordGm');
const staffA = { id: '300000000000000001', nome: 'João Staff' };
// Tudo o que o embed mostra: título, descrição e os campos de cada alvo.
const textoDoEmbed = (msg) => {
  const e = msg.embeds[0].toJSON();
  return [e.title, e.description, ...(e.fields || []).flatMap(f => [f.name, f.value])].join('\n');
};

// Punição recém-aceita (como o registrarAceite deixa), sem pedidos.
async function punicaoAceita(guildId, alvos = [{ contaId: '472860', cmd: 'ban', tempo: 5, avisos: 1, motivo: 'DM + RK', regra: 'DM' }]) {
  return m.PontePunicao.create({ denunciaId: new mongoose.Types.ObjectId(), guildId, origem: 'canal_staff', status: 'aceita', alvos });
}

// Mensagens que o "Discord" recebeu e editou.
function clienteDiscord() {
  const enviadas = [];
  const editadas = [];
  const canal = {
    id: '400000000000000001',
    send: async (msg) => { enviadas.push(msg); return { id: '500000000000000001' }; },
    messages: { fetch: async () => ({ content: '', edit: async (msg) => editadas.push(msg) }) }
  };
  return { enviadas, editadas, client: { channels: { fetch: async () => canal } } };
}

test('Editar do Relatório de punições: o modal monta sem erro do Discord (rótulo até 45 letras)', () => {
  const { modalDoAlvo } = require('../Handlers/ponteGamemode');
  const punicao = { _id: new mongoose.Types.ObjectId(), versao: 3 };
  for (const alvo of [
    { _id: new mongoose.Types.ObjectId(), contaId: '1964972', cmd: 'ban', tempo: 3, avisos: 1, motivo: 'saav' },
    { _id: new mongoose.Types.ObjectId(), nick: 'Fulano_de_Tal', cmd: 'cadeia', tempo: 120, avisos: 0, motivo: 'x'.repeat(80) }
  ]) {
    const json = modalDoAlvo(punicao, alvo).toJSON();
    const campos = json.components.map(linha => linha.components[0]);
    assert.ok(campos.every(c => c.label.length <= 45 && String(c.value).length <= c.max_length));
    assert.deepEqual(campos.map(c => c.custom_id), ['tipo', 'tempo', 'avisos', 'motivo']);
  }
});

test('aceite na Cadeia Staff já envia ao jogo; sem ponte ativa, não', async () => {
  const { enviarAoJogoNoAceite } = require('../Handlers/statusDenuncia/acoesStatus');
  const interacao = (guildId) => ({ client: null, guild: { id: guildId }, user: { id: staffA.id, username: 'joao' }, member: { displayName: staffA.nome } });

  await guildGm('100000000000000870');
  const punicao = await punicaoAceita('100000000000000870');
  const r = await enviarAoJogoNoAceite(interacao('100000000000000870'), { _id: punicao.denunciaId });
  assert.equal(r.ok, true);
  assert.equal(r.pedidos, 1);
  assert.equal((await m.PontePunicao.findById(punicao._id).lean()).status, 'executando');
  assert.equal(await m.PontePedidoGm.countDocuments({ punicaoId: punicao._id, status: 'aprovado' }), 1);
  // Segundo aceite (já enviada): não manda de novo.
  assert.equal(await enviarAoJogoNoAceite(interacao('100000000000000870'), { _id: punicao.denunciaId }), null);

  await guildGm('100000000000000871');
  const outra = await punicaoAceita('100000000000000871');
  await m.PonteServidor.updateOne({ guildId: '100000000000000871' }, { $set: { ativo: false } });
  assert.equal(await enviarAoJogoNoAceite(interacao('100000000000000871'), { _id: outra.denunciaId }), null);
  assert.equal((await m.PontePunicao.findById(outra._id).lean()).status, 'aceita');
});

test('9. motivoParaGamemode(motivoComSufixo(...)) sempre passa na regra do Alt_MotivoValido', () => {
  const { motivoComSufixo } = require('../services/ponteSamp/validacao');
  const { motivoGmValido, RE_MOTIVO_GM } = discordGm();
  const entradas = ['DM + RK', 'assédio à staff', '/kick todo mundo', '  espaço antes', 'ação em safezone 😡💥', 'x'.repeat(200),
    'MG|PG', '50% de "bug"', 'C-BUG', 'mal uso /eu', '{FF0000}cor', 'ÁÉÍÓÚ ç ñ', 'a\r\nb', '#1 @staff & cia', '[DC]', 'ok [DC]'];
  for (const texto of entradas) {
    const motivo = protocolo.motivoParaGamemode(motivoComSufixo(texto));
    assert.ok(RE_MOTIVO_GM.test(motivo), `${JSON.stringify(texto)} → ${JSON.stringify(motivo)}`);
    if (texto.trim() !== '[DC]') assert.ok(motivoGmValido(motivo), `termina com " [DC]": ${motivo}`);
    assert.ok(!motivo.includes('|'));
  }
  // Sem motivo nenhum sobra só "[DC]": o envio é bloqueado até editar.
  assert.equal(motivoGmValido(protocolo.motivoParaGamemode(motivoComSufixo(''))), false);
});

test('pedido do alvo respeita os limites gm.* da guild', () => {
  const { pedidoDoAlvo } = discordGm();
  const servidor = { gm: { maxBanDias: 30, permitirPermanente: true, maxCadeiaMin: 300, maxAvisos: 3 } };
  const alvo = (extra) => ({ _id: new mongoose.Types.ObjectId(), contaId: '472860', nick: '', cmd: 'ban', tempo: 5, avisos: 1, motivo: 'DM', regra: 'DM', ...extra });

  const ok = pedidoDoAlvo(alvo(), servidor).pedido;
  assert.deepEqual([ok.tipo, ok.conta, ok.nick, ok.tempo, ok.avisos, ok.somar, ok.motivo], ['ban', 472860, '', 5, 1, true, 'DM [DC]']);
  assert.ok(pedidoDoAlvo(alvo({ tempo: 0 }), servidor).pedido, 'permanente liberado');
  assert.equal(pedidoDoAlvo(alvo({ tempo: 0, avisos: 5 }), servidor).pedido.avisos, 0, 'permanente não leva aviso nem passa do limite');
  assert.match(pedidoDoAlvo(alvo({ tempo: 0 }), { gm: { ...servidor.gm, permitirPermanente: false } }).erro, /permanente/);
  assert.match(pedidoDoAlvo(alvo({ tempo: 31 }), servidor).erro, /máximo/);
  assert.equal(pedidoDoAlvo(alvo({ avisos: 5 }), servidor).pedido.avisos, 3, 'acima do máximo vai o máximo');
  assert.match(pedidoDoAlvo(alvo({ regra: '' }), servidor).erro, /fora da tabela/);
  assert.match(pedidoDoAlvo(alvo({ cmd: 'cadeia', tempo: 301 }), servidor).erro, /cadeia/);
  const cadeia = pedidoDoAlvo(alvo({ cmd: 'cadeia', tempo: 120, avisos: 0 }), servidor).pedido;
  assert.deepEqual([cadeia.tipo, cadeia.somar], ['cadeia', false], 'cadeia nunca soma (a gamemode recusa)');
  const soNick = pedidoDoAlvo(alvo({ contaId: '', nick: 'Fulano_Tal' }), servidor).pedido;
  assert.deepEqual([soNick.conta, soNick.nick], [0, 'Fulano_Tal']);
});

test('aceite em guild gamemode posta o embed com os botões no Relatório de punições', async () => {
  await guildGm('860');
  const Config = require('../models/Config');
  await Config.create({ guildId: '860', channels: { relatorioPunicoes: '400000000000000001' } });
  const { client, enviadas } = clienteDiscord();
  const punicao = await punicaoAceita('860');
  await discordGm().postarPunicaoGm(client, punicao.toObject(), await m.PonteServidor.findOne({ guildId: '860' }).lean());
  assert.equal(enviadas.length, 1);
  const embed = enviadas[0].embeds[0].toJSON();
  assert.equal(embed.title, '🎮 Punição esperando envio ao jogo');
  assert.match(textoDoEmbed(enviadas[0]), /⚖️ Ban 5 dias \+ 1 aviso\n📝 DM \+ RK \[DC\]/);
  const ids = enviadas[0].components[0].toJSON().components.map(b => b.custom_id);
  assert.deepEqual(ids, [`ponte_gm_enviar:${punicao._id}`, `ponte_gm_editar:${punicao._id}`, `ponte_gm_cancelar:${punicao._id}`, `ponte_gm_semjogo:${punicao._id}`]);
  assert.deepEqual((await m.PontePunicao.findById(punicao._id).lean()).mensagemGm, { canalId: '400000000000000001', msgId: '500000000000000001' });

  // Sem servidor da ponte: não posta.
  assert.equal(await discordGm().postarPunicaoGm(client, (await punicaoAceita('861')).toObject(), null), null);
  assert.equal(enviadas.length, 1);
});

test('enviar ao jogo cria um pedido por alvo e só funciona uma vez', async () => {
  await guildGm('862');
  const punicao = await punicaoAceita('862', [
    { contaId: '472860', cmd: 'ban', tempo: 5, avisos: 1, motivo: 'DM', regra: 'DM' },
    { contaId: '', nick: 'Fulano_Tal', cmd: 'cadeia', tempo: 120, avisos: 0, motivo: 'MIX', regra: 'MIX' },
    { contaId: '9', cmd: 'ban', tempo: 1, motivo: 'x', regra: 'x', removido: true }
  ]);
  const [a, b] = await Promise.all([
    discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '862', staff: staffA }),
    discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '862', staff: staffA })
  ]);
  assert.equal([a, b].filter(r => r.ok).length, 1, 'dois cliques: só um envia');
  assert.equal([a, b].filter(r => r.erro).length, 1);

  const pedidos = await m.PontePedidoGm.find({ punicaoId: punicao._id }).sort({ criadoEm: 1 }).lean();
  assert.equal(pedidos.length, 2, 'alvo removido não vai');
  assert.deepEqual(pedidos.map(p => [p.tipo, p.conta, p.nick, p.status, p.rodada, p.aprovadoPor, p.teste]), [
    ['ban', 472860, '', 'aprovado', 1, 'Joao_Staff', true],
    ['cadeia', 0, 'Fulano_Tal', 'aprovado', 1, 'Joao_Staff', true]
  ]);
  assert.equal(pedidos[0].confirmadoPor[0].id, staffA.id);
  const atual = await m.PontePunicao.findById(punicao._id).lean();
  assert.deepEqual([atual.status, atual.executor, atual.executandoDesde], ['executando', 'gamemode', null]);
  assert.ok(await m.PonteUso.exists({ acao: 'gm_enviar', punicaoId: punicao._id }));
});

test('enviar: motivo fora da tabela bloqueia até editar', async () => {
  await guildGm('863');
  const semRegra = await punicaoAceita('863', [{ contaId: '1', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'coisa estranha', regra: '' }]);
  assert.match((await discordGm().enviarAoJogo({ punicaoId: semRegra._id, guildId: '863', staff: staffA })).erro, /fora da tabela/);
  assert.equal((await m.PontePunicao.findById(semRegra._id).lean()).status, 'aceita');

  const editado = await discordGm().editarAlvoGm({
    punicaoId: semRegra._id, guildId: '863', alvoId: semRegra.alvos[0]._id, versao: 0,
    campos: { tipo: 'Cadeia', tempo: '60', avisos: '', motivo: 'Anúncio indevido' }, staff: staffA
  });
  assert.equal(editado.ok, true);
  assert.deepEqual([editado.punicao.alvos[0].cmd, editado.punicao.alvos[0].tempo, editado.punicao.versao], ['cadeia', 60, 1]);
  assert.match(editado.punicao.alvos[0].regra, /editado por/);
  // Versão velha (outra pessoa editou antes) é recusada.
  assert.match((await discordGm().editarAlvoGm({
    punicaoId: semRegra._id, guildId: '863', alvoId: semRegra.alvos[0]._id, versao: 0, campos: { tipo: 'ban', tempo: '1', motivo: 'x' }, staff: staffA
  })).erro, /mudou/);
  assert.match((await discordGm().editarAlvoGm({
    punicaoId: semRegra._id, guildId: '863', alvoId: semRegra.alvos[0]._id, versao: 1, campos: { tipo: 'kick', tempo: '1', motivo: 'x' }, staff: staffA
  })).erro, /tipo/);
  assert.equal((await discordGm().enviarAoJogo({ punicaoId: semRegra._id, guildId: '863', staff: staffA })).ok, true);

});

test('cancelar: antes do envio cancela a punição; depois, cancela o que a gamemode não buscou', async () => {
  const { conexao, segredo } = await guildGm('865');
  const antes = await punicaoAceita('865');
  assert.equal((await discordGm().cancelarGm({ punicaoId: antes._id, guildId: '865', staff: staffA })).status, 'cancelada');
  assert.equal((await m.PontePunicao.findById(antes._id).lean()).status, 'cancelada');

  const depois = await punicaoAceita('865', [
    { contaId: '1', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' },
    { contaId: '2', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' }
  ]);
  await discordGm().enviarAoJogo({ punicaoId: depois._id, guildId: '865', staff: staffA });
  // A gamemode busca um dos dois; o outro ainda está na fila.
  await chamar(conexao, segredo, '/pedidos', { query: 'limite=1' });
  const r = await discordGm().cancelarGm({ punicaoId: depois._id, guildId: '865', staff: staffA });
  assert.deepEqual([r.cancelados, r.emAndamento], [1, 1]);
  assert.equal((await m.PontePunicao.findById(depois._id).lean()).status, 'executando', 'espera a resposta do entregue');
  assert.equal((await chamar(conexao, segredo, '/pedidos')).corpo.pedidos.length, 0, 'cancelado não é entregue');

  const entregue = await m.PontePedidoGm.findOne({ punicaoId: depois._id, status: 'entregue' }).lean();
  await chamar(conexao, segredo, `/resultados/${entregue._id}`, { metodo: 'POST', corpo: resultado('recusada', 'RECUSADO') });
  const fechada = await m.PontePunicao.findById(depois._id).lean();
  assert.deepEqual([fechada.status, fechada.executor], ['aceita', ''], 'nenhum aplicado: volta a esperar envio');
});

test('cancelar envio: a denúncia volta para a Cadeia Staff com Aceitar e Recusar; aceitar de novo reenvia', async () => {
  const Denuncia = require('../models/Denuncia');
  const { registrarAceite } = require('../services/ponteSamp/aceite');
  const guildId = '100000000000000869';
  const { conexao, segredo } = await guildGm(guildId);
  const denunciaId = new mongoose.Types.ObjectId();
  await Denuncia.collection.insertOne({ _id: denunciaId, guildId, status: 'aceita', messageId: '600000000000000021', threadId: '600000000000000022', acusadoId: '472860', motivoAceite: 'DM' });
  // Mensagem da Cadeia Staff depois do aceite: confirmação no fim e só o "Entrar no tópico".
  const original = '➱ Denúncia aceita Acusado (472860) tomará punição por (DM) Data 08/11 Link:|| https://discord.com/x ||';
  const msg = {
    content: `${original} ||08/11/2026 16:25|| por <@300000000000000001>`,
    components: [{ components: [{ customId: 'entrar_topico:600000000000000022' }] }],
    edit: async ({ content, components }) => { msg.content = content; msg.components = components.map(l => l.toJSON()).map(l => ({ components: l.components.map(b => ({ customId: b.custom_id })) })); return msg; }
  };
  const client = { channels: { fetch: async (id) => (id === '400000000000000069' ? { messages: { fetch: async () => msg } } : null) } };
  const { punicao } = await registrarAceite({ client: null, denuncia: { _id: denunciaId, guildId, acusadoId: '472860', motivoAceite: 'DM', messageId: '600000000000000021', threadId: '600000000000000022' },
    origem: 'canal_staff', staff: staffA, canalMensagem: { channelId: '400000000000000069', id: '500000000000000069' } });
  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId, staff: staffA });

  const r = await discordGm().cancelarGm({ client, punicaoId: punicao._id, guildId, staff: staffA });
  assert.equal(r.voltouParaCadeia, true);
  assert.equal(msg.content, original, 'sem o "por @fulano"');
  assert.deepEqual(msg.components[0].components.map(b => b.customId), ['log_aceitar_600000000000000021', 'log_recusar_600000000000000021', 'entrar_topico:600000000000000022']);
  assert.equal((await m.PontePunicao.findById(punicao._id).lean()).status, 'cancelada');
  assert.equal((await chamar(conexao, segredo, '/pedidos')).corpo.pedidos.length, 0, 'nada vai para a gamemode');

  // Aceitar de novo na Cadeia Staff: a punição reabre e o envio sai normal.
  const denovo = await registrarAceite({ client: null, denuncia: { _id: denunciaId, guildId, acusadoId: '472860', motivoAceite: 'DM' }, origem: 'canal_staff', staff: staffA });
  assert.equal(denovo.reaberta, true);
  assert.equal((await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId, staff: staffA })).ok, true);
  assert.equal((await chamar(conexao, segredo, '/pedidos')).corpo.pedidos.length, 1);
});

test('reenvio depois de recusada cria a rodada 2; embed mostra o estado de cada alvo', async () => {
  const { conexao, segredo } = await guildGm('866');
  const punicao = await punicaoAceita('866');
  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '866', staff: staffA });
  const [entregue] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  await chamar(conexao, segredo, `/resultados/${entregue.id}`, { metodo: 'POST', corpo: resultado('recusada', 'RECUSADO') });
  assert.equal((await m.PontePunicao.findById(punicao._id).lean()).status, 'aceita');

  const servidor = await m.PonteServidor.findOne({ guildId: '866' }).lean();
  let msg = discordGm().montarMensagemGm(await m.PontePunicao.findById(punicao._id).lean(), await m.PontePedidoGm.find({ punicaoId: punicao._id }).lean(), servidor);
  assert.match(textoDoEmbed(msg), /Última tentativa: ❌ recusada/);
  assert.equal(msg.components[0].toJSON().components.length, 4, 'pode enviar de novo');

  assert.equal((await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '866', staff: staffA })).ok, true);
  const rodadas = (await m.PontePedidoGm.find({ punicaoId: punicao._id }).lean()).map(p => p.rodada).sort();
  assert.deepEqual(rodadas, [1, 2]);

  const [segundo] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  await chamar(conexao, segredo, `/resultados/${segundo.id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK') });
  msg = discordGm().montarMensagemGm(await m.PontePunicao.findById(punicao._id).lean(), await m.PontePedidoGm.find({ punicaoId: punicao._id }).lean(), servidor);
  const texto = textoDoEmbed(msg);
  assert.match(texto, /✅ aplicada/);
  assert.match(texto, /Aplicada pela gamemode/);
  assert.deepEqual(msg.components, [], 'aplicada: sem botões');
});

test('resultado da gamemode edita o embed da punição', async () => {
  const { conexao, segredo } = await guildGm('868');
  const { client, editadas } = clienteDiscord();
  const app = express();
  app.use('/ponte/gm/v1', m.criarApiGamemode({ client, limites: { buscas: 10000, resultados: 10000, falhas: 10000 } }));
  const servidor = app.listen(0);
  const baseOriginal = base;
  base = `http://127.0.0.1:${servidor.address().port}`;
  try {
    const punicao = await punicaoAceita('868');
    await m.PontePunicao.updateOne({ _id: punicao._id }, { $set: { mensagemGm: { canalId: '400000000000000001', msgId: '500000000000000001' } } });
    await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '868', staff: staffA });
    const [p] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
    await chamar(conexao, segredo, `/resultados/${p.id}`, { metodo: 'POST', corpo: resultado('recusada', 'CONTA_PROTEGIDA') });
    // As edições são em segundo plano.
    for (let i = 0; i < 50 && !editadas.some(e => /CONTA_PROTEGIDA/.test(textoDoEmbed(e))); i++) await new Promise(r => setTimeout(r, 20));
    assert.ok(editadas.some(e => /❌ recusada \(CONTA_PROTEGIDA\)/.test(textoDoEmbed(e))));
  } finally {
    base = baseOriginal;
    servidor.close();
  }
});

// ---------- Etapa 4: incertos e alertas ----------

const incertosGm = () => require('../services/ponteSamp/incertosGm');
const pedidosGm = () => require('../services/ponteSamp/pedidosGm');

// Discord falso com canal (envia/edita) e DM do dono.
function discordComDm() {
  const enviadas = [];
  const editadas = [];
  const dms = [];
  const canal = {
    id: '400000000000000009',
    send: async (msg) => { enviadas.push(msg); return { id: `6000000000000000${enviadas.length}` }; },
    messages: { fetch: async () => ({ content: '', edit: async (msg) => editadas.push(msg) }) }
  };
  return {
    enviadas, editadas, dms,
    client: { channels: { fetch: async () => canal }, users: { fetch: async () => ({ send: async (msg) => dms.push(msg) }) } }
  };
}

async function comLogAdmin(guildId) {
  const Config = require('../models/Config');
  await Config.create({ guildId, channels: { log: '400000000000000009' }, roles: { responsavel_admin: '200000000000000003' } });
}

test('job de incerto: lease vencido e TIMEOUT vão uma vez só para o Log Admin, com os dois botões', async () => {
  const { conexao, segredo } = await guildGm('870');
  await comLogAdmin('870');
  const { client, enviadas } = discordComDm();
  const punicao = await punicaoAceita('870', [
    { contaId: '1', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' },
    { contaId: '2', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' }
  ]);
  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '870', staff: staffA });
  // Já é a segunda tentativa: o TIMEOUT não é reenviado sozinho.
  await m.PontePedidoGm.updateMany({ guildId: '870' }, { $set: { reenvioAutomatico: true } });
  const [primeiro] = (await chamar(conexao, segredo, '/pedidos', { query: 'limite=2' })).corpo.pedidos;
  await chamar(conexao, segredo, `/resultados/${primeiro.id}`, { metodo: 'POST', corpo: resultado('erro', 'TIMEOUT_GAMEMODE') });

  const depoisDoLease = Date.now() + (require('../services/ponteSamp/pedidosGm').LEASE_S + 1) * 1000;
  // O job avisa até 20 por ciclo, e os outros testes deixaram entregues em outras guilds.
  for (let i = 0; i < 10; i++) {
    await incertosGm().verificarIncertos(client, depoisDoLease);
    if (!(await m.PontePedidoGm.exists({ status: 'incerto', alertaIncertoEm: null }))) break;
  }
  const daGuild = enviadas.filter(e => /Pedido/.test(e.embeds[0].toJSON().footer.text));
  assert.equal(daGuild.length >= 2, true);
  const ids = await m.PontePedidoGm.find({ punicaoId: punicao._id }).lean();
  assert.ok(ids.every(p => p.status === 'incerto' && p.alertaIncertoEm && (p.mensagemIncerto.msgId || p.mensagemIncertoRelatorio.msgId)), 'sem Relatório de punições, vai uma vez só para o Log Admin');
  const botoes = daGuild[0].components[0].toJSON().components.map(b => b.custom_id.split(':')[0] + ':');
  assert.deepEqual(botoes, ['ponte_gm_incerto_ok:', 'ponte_gm_incerto_reenviar:']);
  assert.equal(daGuild[0].content, '<@&200000000000000003>');

  const total = enviadas.length;
  await incertosGm().verificarIncertos(client, depoisDoLease + 30e3);
  assert.equal(enviadas.length, total, 'não avisa de novo');
});

test('incerto: "foi aplicada" fecha a punição; "reenviar" cria a rodada seguinte; cada um só uma vez', async () => {
  const { conexao, segredo } = await guildGm('871');
  const { client, editadas } = discordComDm();
  const punicao = await punicaoAceita('871', [
    { contaId: '1', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' },
    { contaId: '2', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' }
  ]);
  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '871', staff: staffA });
  const [a, b] = (await chamar(conexao, segredo, '/pedidos', { query: 'limite=2' })).corpo.pedidos;
  for (const p of [a, b]) await chamar(conexao, segredo, `/resultados/${p.id}`, { metodo: 'POST', corpo: resultado('erro', 'ERRO_GAMEMODE') });
  await m.PontePedidoGm.updateMany({ punicaoId: punicao._id }, { $set: { mensagemIncerto: { canalId: 'c', msgId: 'm' } } });

  const ok = await incertosGm().resolverIncerto({ client, pedidoId: a.id, guildId: '871', staff: staffA, aplicada: true });
  assert.equal(ok.ok, true);
  assert.match((await incertosGm().resolverIncerto({ client, pedidoId: a.id, guildId: '871', staff: staffA, aplicada: true })).erro, /não está mais incerto/);
  assert.match((await incertosGm().resolverIncerto({ client, pedidoId: b.id, guildId: '999', staff: staffA, aplicada: true })).erro, /não está mais incerto/, 'outra guild não resolve');
  assert.equal((await m.PontePunicao.findById(punicao._id).lean()).status, 'executando', 'o outro alvo segue incerto');

  // Reenviar logo depois do erro: trava (a gamemode lenta ainda pode responder).
  assert.match((await incertosGm().resolverIncerto({ client, pedidoId: b.id, guildId: '871', staff: staffA, aplicada: false })).erro, /libera às/);
  // Depois da espera: consulta a conta antes; sem a punição na conta, reenvia como a staff pediu.
  const depois = Date.now() + incertosGm().ESPERA_REENVIO_MANUAL_MS + 60 * 1000;
  const pedindo = await incertosGm().resolverIncerto({ client, pedidoId: b.id, guildId: '871', staff: staffA, aplicada: false, agora: depois });
  assert.equal(pedindo.consultando, true);
  assert.equal(pedindo.consulta.conta, 2);
  assert.match((await incertosGm().resolverIncerto({ client, pedidoId: b.id, guildId: '871', staff: staffA, aplicada: false, agora: depois })).erro, /consulta da conta 2 em andamento/);
  const [consultaB] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  assert.equal(consultaB.tipo, 'consultar');
  await chamar(conexao, segredo, `/resultados/${consultaB.id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK', { banido: 0, preso: 0, avisos: 0 }) });
  const reenvio = { novo: await m.PontePedidoGm.findOne({ punicaoId: punicao._id, rodada: 2 }).lean() };
  assert.equal(reenvio.novo.rodada, 2);
  assert.equal(reenvio.novo.status, 'aprovado');
  assert.equal(reenvio.novo.confirmadoPor[0].id, staffA.id);
  assert.equal((await m.PontePedidoGm.findById(b.id).lean()).status, 'cancelado');
  // A resposta atrasada do pedido antigo não vale mais.
  assert.equal((await chamar(conexao, segredo, `/resultados/${b.id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK') })).status, 409);

  const [novo] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  assert.equal(novo.id, String(reenvio.novo._id));
  await chamar(conexao, segredo, `/resultados/${novo.id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK') });
  const fechada = await m.PontePunicao.findById(punicao._id).lean();
  assert.equal(fechada.status, 'aplicada');
  assert.equal(fechada.resultado.length, 2);
  assert.match(fechada.resultado.find(r => String(r.alvoId) === String(punicao.alvos[0]._id)).pc, /confirmado por João Staff/);
  assert.ok(await m.PonteUso.exists({ acao: 'gm_incerto_ok', punicaoId: punicao._id }));
  assert.ok(await m.PonteUso.exists({ acao: 'gm_incerto_reenviar', punicaoId: punicao._id }));
  assert.ok(editadas.some(e => /Marcada como aplicada/.test(e.embeds[0].toJSON().description)));
  assert.ok(editadas.every(e => e.components.length === 0), 'aviso resolvido perde os botões');
});

test('alertas: selo inválido avisa o dono por DM e o canal; devolução demais avisa o canal', async () => {
  process.env.OWNER_DISCORD_ID = '900000000000000001';
  const { conexao, segredo } = await guildGm('872');
  await comLogAdmin('872');
  const alvo = discordComDm();
  const app = express();
  app.use('/ponte/gm/v1', m.criarApiGamemode({ client: alvo.client, limites: { buscas: 10000, resultados: 10000, falhas: 10000 } }));
  const servidor = app.listen(0);
  const baseOriginal = base;
  base = `http://127.0.0.1:${servidor.address().port}`;
  const esperar = async (cond) => { for (let i = 0; i < 50 && !cond(); i++) await new Promise(r => setTimeout(r, 20)); };
  try {
    const { pedidos } = await punicaoComPedidos('872', 2);
    await chamar(conexao, segredo, '/pedidos', { query: 'limite=1' });
    await chamar(conexao, segredo, `/resultados/${pedidos[0]._id}`, { metodo: 'POST', corpo: resultado('recusada', 'SELO_INVALIDO') });
    await esperar(() => alvo.dms.length && alvo.enviadas.some(e => /Selo inválido/.test(e.embeds?.[0]?.toJSON().title)));
    assert.match(alvo.dms[0].content, /recusou o selo/);
    assert.ok(alvo.enviadas.some(e => /Selo inválido/.test(e.embeds?.[0]?.toJSON().title)));
    assert.equal(alvo.dms[0].content.includes(segredo), false, 'o segredo nunca aparece');

    await m.PonteConexaoGm.updateOne({ _id: conexao._id }, { $set: { pausada: false } });
    await m.PontePedidoGm.updateOne({ _id: pedidos[1]._id }, { $set: { devolucoes: 5 } });
    await chamar(conexao, segredo, '/pedidos');
    await chamar(conexao, segredo, `/resultados/${pedidos[1]._id}`, { metodo: 'POST', corpo: resultado('devolvida', 'PAUSADO') });
    await esperar(() => alvo.enviadas.some(e => /devolvido demais/.test(e.embeds?.[0]?.toJSON().title)));
    assert.ok(alvo.enviadas.some(e => /devolvido demais/.test(e.embeds?.[0]?.toJSON().title)));
  } finally {
    base = baseOriginal;
    servidor.close();
  }
});

test('alertas: IP bloqueado por falhas avisa uma vez por bloqueio', async () => {
  const alvo = discordComDm();
  const app = express();
  app.use('/ponte/gm/v1', m.criarApiGamemode({ client: alvo.client, limites: { falhas: 2 } }));
  const servidor = app.listen(0);
  try {
    const url = `http://127.0.0.1:${servidor.address().port}/ponte/gm/v1/pedidos?id=x`;
    for (let i = 0; i < 6; i++) await fetch(url).then(r => r.arrayBuffer());
    for (let i = 0; i < 50 && !alvo.dms.length; i++) await new Promise(r => setTimeout(r, 20));
    // Credencial inexistente: não dá para saber a guild, então o aviso vai só para o dono.
    assert.equal(alvo.dms.length, 1);
    assert.match(alvo.dms[0].content, /bloqueado por 10 minutos/);
  } finally {
    servidor.close();
  }
});

// ---------- Etapa 5: /ponte gamemode ----------

const conexoesGm = () => require('../services/ponteSamp/conexoesGm');
const DONO = '900000000000000001';

// Interação falsa de /ponte gamemode <sub>, com o que o handler responde.
function interacaoGm(sub, { usuario = DONO, opcoes = {}, guildId = '880', gerencia = false, cargos = [] } = {}) {
  const respostas = [];
  return {
    respostas,
    user: { id: usuario, tag: 'teste#0001' },
    guild: { id: guildId, name: 'Teste' },
    memberPermissions: { has: () => gerencia },
    member: { roles: { cache: new Map(cargos.map(id => [id, {}])) } },
    options: {
      getSubcommandGroup: () => 'gamemode',
      getSubcommand: () => sub,
      getString: (nome) => opcoes[nome] ?? null
    },
    reply: async (msg) => respostas.push(msg),
    deferReply: async () => {},
    editReply: async (msg) => respostas.push(msg),
    showModal: async (modal) => respostas.push({ modal })
  };
}

const textoDe = (resposta) => (typeof resposta === 'string' ? resposta : resposta?.content || '');

test('credencial: IPs validados, segredo só no retorno e cifrado no banco', async () => {
  const { lerIps } = conexoesGm();
  assert.deepEqual(lerIps(' 1.2.3.4, 1.2.3.4;2001:db8::1 ').ips, ['1.2.3.4', '2001:db8::1']);
  assert.deepEqual(lerIps('').ips, []);
  assert.match(lerIps('1.2.3.4, 999.1.1.1').erro, /IP inválido/);
  assert.match(lerIps(Array.from({ length: 11 }, (_, i) => `10.0.0.${i}`).join(',')).erro, /Até 10/);

  await guildGm('880');
  const { segredo, conexao } = await conexoesGm().criarConexao({ guildId: '880', nome: 'Brasil RP <script>', ips: '203.0.113.7', criadoPor: DONO });
  assert.match(segredo, /^[0-9a-f]{64}$/);
  assert.equal(conexao.nome, 'Brasil RP script');
  const salvo = await m.PonteConexaoGm.findById(conexao._id).lean();
  assert.equal(JSON.stringify(salvo).includes(segredo), false, 'o segredo não fica em texto no banco');
  assert.equal(cifra.decifrar(salvo.segredoCifrado), segredo);
  assert.equal(salvo.ultimos4, segredo.slice(-4));
  assert.deepEqual(salvo.ipsPermitidos, ['203.0.113.7']);
  assert.equal(conexoesGm().arquivoCredenciais(conexao, segredo), `id=${conexao._id}\nsegredo=${segredo}\n`);
  assert.equal((await conexoesGm().listarConexoes('880')).some(c => c.segredoCifrado), false, 'listar não traz o segredo');

  assert.match((await conexoesGm().criarConexao({ guildId: '889', nome: 'x', criadoPor: DONO })).erro, /não está ativa/);
  const original = process.env.PONTE_CHAVE_MESTRA;
  try {
    process.env.PONTE_CHAVE_MESTRA = '';
    assert.match((await conexoesGm().criarConexao({ guildId: '880', nome: 'x', criadoPor: DONO })).erro, /PONTE_CHAVE_MESTRA/);
  } finally {
    process.env.PONTE_CHAVE_MESTRA = original;
  }
});

test('renovar: o segredo antigo para de valer na hora; revogar só uma vez', async () => {
  await guildGm('881');
  const { segredo, conexao } = await conexoesGm().criarConexao({ guildId: '881', nome: 'GM', criadoPor: DONO });
  assert.equal((await chamar(conexao, segredo, '/pedidos')).status, 200);

  const renovada = await conexoesGm().renovarConexao({ guildId: '881', id: String(conexao._id) });
  assert.notEqual(renovada.segredo, segredo);
  assert.equal((await chamar(conexao, segredo, '/pedidos')).corpo.codigo, 'ASSINATURA');
  assert.equal((await chamar(conexao, renovada.segredo, '/pedidos')).status, 200);
  assert.match((await conexoesGm().renovarConexao({ guildId: '999', id: String(conexao._id) })).erro, /não encontrada/, 'outra guild não renova');

  assert.ok(await conexoesGm().revogarConexao({ guildId: '881', id: String(conexao._id), por: DONO }));
  assert.equal(await conexoesGm().revogarConexao({ guildId: '881', id: String(conexao._id), por: DONO }), null);
  assert.match((await conexoesGm().renovarConexao({ guildId: '881', id: String(conexao._id) })).erro, /não encontrada/);
});

test('/ponte gamemode criar: só o dono; a credencial vem num anexo efêmero', async () => {
  process.env.OWNER_DISCORD_ID = DONO;
  const { handlePonteGamemode } = require('../commands/ponteGamemode');
  await guildGm('882');

  const intruso = interacaoGm('criar', { usuario: '123', guildId: '882', opcoes: { nome: 'GM' }, gerencia: true });
  await handlePonteGamemode(intruso);
  assert.match(textoDe(intruso.respostas[0]), /Só o dono/);
  assert.ok(await m.PonteUso.exists({ guildId: '882', acao: 'gm_credencial', 'detalhes.negado': true }));
  assert.equal(await m.PonteConexaoGm.countDocuments({ guildId: '882', nome: 'GM' }), 0);

  const dono = interacaoGm('criar', { guildId: '882', opcoes: { nome: 'GM' } });
  await handlePonteGamemode(dono);
  const resposta = dono.respostas[0];
  assert.deepEqual(resposta.flags, [64]);
  assert.equal(resposta.files[0].name, 'althea_credenciais.txt');
  const arquivo = resposta.files[0].attachment.toString('utf8');
  assert.match(arquivo, /^id=[0-9a-f]{24}\nsegredo=[0-9a-f]{64}\n$/);
  assert.equal(resposta.content.includes(arquivo.split('segredo=')[1].trim()), false, 'o segredo só vai no anexo');
  assert.match(resposta.content, /qualquer IP/);

  const listar = interacaoGm('listar', { guildId: '882' });
  await handlePonteGamemode(listar);
  assert.match(textoDe(listar.respostas[0]), /GM.*⚠️ qualquer IP/);
});

test('/ponte gamemode pausar e retomar: só o responsável', async () => {
  const { handlePonteGamemode } = require('../commands/ponteGamemode');
  const { conexao } = await guildGm('883');
  await m.PonteConexaoGm.updateOne({ _id: conexao._id }, { $set: { pausada: true } });

  const semCargo = interacaoGm('pausar', { usuario: '123', guildId: '883' });
  await handlePonteGamemode(semCargo);
  assert.match(textoDe(semCargo.respostas[0]), /Só o responsável/);

  await handlePonteGamemode(interacaoGm('pausar', { usuario: '123', guildId: '883', gerencia: true }));
  assert.equal((await m.PonteServidor.findOne({ guildId: '883' }).lean()).gm.pausado, true);
  const retomar = interacaoGm('retomar', { usuario: '123', guildId: '883', gerencia: true });
  await handlePonteGamemode(retomar);
  assert.equal((await m.PonteServidor.findOne({ guildId: '883' }).lean()).gm.pausado, false);
  assert.equal((await m.PonteConexaoGm.findById(conexao._id).lean()).pausada, false, 'retomar solta a credencial pausada por selo');
  assert.match(textoDe(retomar.respostas[0]), /1 credencial/);

  const limites = interacaoGm('limites', { usuario: '123', guildId: '883', gerencia: true });
  await handlePonteGamemode(limites);
  assert.equal(limites.respostas[0].modal.toJSON().custom_id, 'ponte_gm_limites_modal');
});

test('modal de limites: lê números e sim/não, recusa fora da faixa', () => {
  const { lerLimites } = require('../commands/ponteGamemode');
  const base = { maxBanDias: '30', maxCadeiaMin: '300', maxAvisos: '3', permitirPermanente: 'Sim', modoTeste: 'não' };
  assert.deepEqual(lerLimites(base).gm, { maxBanDias: 30, maxCadeiaMin: 300, maxAvisos: 3, permitirPermanente: true, modoTeste: false });
  assert.match(lerLimites({ ...base, maxAvisos: '11' }).erro, /Avisos/);
  assert.match(lerLimites({ ...base, maxBanDias: '0' }).erro, /Ban máximo/);
  assert.match(lerLimites({ ...base, maxCadeiaMin: '1.5' }).erro, /Cadeia/);
  assert.match(lerLimites({ ...base, modoTeste: 'talvez' }).erro, /Modo teste/);
});

// ---------- Etapa 6: painel do dono (/admin → Gamemode) ----------

// /admin com o usuário logado escolhido pelo cabeçalho X-Usuario (só no teste).
async function comAdmin(fn) {
  const { criarAdmin } = require('../site/ponte/admin');
  const app = express();
  app.use((req, res, next) => {
    const id = req.get('X-Usuario');
    req.usuario = id ? { id, nome: 'Dono' } : null;
    req.sid = id ? `sid-${id}` : null;
    next();
  });
  app.use('/admin', criarAdmin({ client: null, config: { segredo: 'z'.repeat(40) }, log: null }));
  const servidor = app.listen(0);
  const url = `http://127.0.0.1:${servidor.address().port}/admin/api`;
  const pedir = async (caminho, { usuario = DONO, metodo = 'GET', corpo, csrf } = {}) => {
    const r = await fetch(`${url}${caminho}`, {
      method: metodo,
      headers: { 'X-Usuario': usuario, 'Content-Type': 'application/json', ...(csrf ? { 'X-CSRF': csrf } : {}) },
      body: corpo ? JSON.stringify(corpo) : undefined
    });
    return { status: r.status, corpo: await r.json() };
  };
  try {
    await fn(pedir);
  } finally {
    servidor.close();
  }
}

test('/admin gamemode: só o dono vê; conexões sem segredo, online e sem IP', async () => {
  process.env.OWNER_DISCORD_ID = DONO;
  const { conexao } = await guildGm('890');
  await m.PonteConexaoGm.updateOne({ _id: conexao._id }, { $set: { ultimoContatoEm: new Date(), versaoInclude: '1.0.0', modoTesteInformado: true } });
  await comAdmin(async (pedir) => {
    assert.equal((await pedir('/gamemode/conexoes', { usuario: '123' })).status, 404, 'outra pessoa não descobre a rota');

    const { status, corpo } = await pedir('/gamemode/conexoes');
    assert.equal(status, 200);
    const item = corpo.find(c => c.id === String(conexao._id));
    assert.deepEqual([item.online, item.versaoInclude, item.modoTesteInformado, item.ipsPermitidos, item.executor], [true, '1.0.0', true, [], undefined]);
    assert.equal(JSON.stringify(corpo).includes('segredoCifrado'), false);
    assert.equal(JSON.stringify(corpo).includes('"dados"'), false);
  });
});

test('/admin gamemode: pausar e revogar exigem CSRF e ficam auditados', async () => {
  const { conexao } = await guildGm('891');
  await comAdmin(async (pedir) => {
    assert.equal((await pedir(`/gamemode/conexoes/${conexao._id}/pausar`, { metodo: 'POST', corpo: {} })).status, 403, 'sem CSRF');
    const { csrf } = (await pedir('/csrf')).corpo;

    assert.equal((await pedir(`/gamemode/conexoes/${conexao._id}/pausar`, { metodo: 'POST', corpo: { pausada: true }, csrf })).corpo.ok, true);
    assert.equal((await m.PonteConexaoGm.findById(conexao._id).lean()).pausada, true);
    await pedir(`/gamemode/conexoes/${conexao._id}/pausar`, { metodo: 'POST', corpo: { pausada: false }, csrf });
    assert.equal((await m.PonteConexaoGm.findById(conexao._id).lean()).pausada, false);

    assert.equal((await pedir(`/gamemode/conexoes/${conexao._id}/revogar`, { metodo: 'POST', csrf })).corpo.ok, true);
    assert.equal((await pedir(`/gamemode/conexoes/${conexao._id}/revogar`, { metodo: 'POST', csrf })).corpo.ok, false, 'já revogada');
    assert.equal((await m.PonteConexaoGm.findById(conexao._id).lean()).status, 'revogada');
    assert.ok(await m.PonteUso.exists({ guildId: '891', acao: 'gm_credencial', 'detalhes.via': 'admin' }));
    assert.equal((await pedir('/gamemode/conexoes/xyz/revogar', { metodo: 'POST', csrf })).status, 400);
  });
});

test('/admin gamemode: pedidos recentes com filtro por status e auditoria gm_*', async () => {
  await guildGm('100000000000000892');
  const { pedidos } = await punicaoComPedidos('100000000000000892', 2);
  await m.PontePedidoGm.updateOne({ _id: pedidos[0]._id }, { $set: { status: 'incerto', codigo: 'TIMEOUT_GAMEMODE' } });
  await m.PonteUso.create({ guildId: '100000000000000892', acao: 'gm_enviar' });
  await m.PonteUso.create({ guildId: '100000000000000892', acao: 'editar' });
  await comAdmin(async (pedir) => {
    const incertos = (await pedir('/gamemode/pedidos?status=incerto&guildId=100000000000000892')).corpo;
    assert.deepEqual(incertos.map(p => [p.id, p.codigo]), [[String(pedidos[0]._id), 'TIMEOUT_GAMEMODE']]);
    assert.equal((await pedir('/gamemode/pedidos?guildId=100000000000000892')).corpo.length, 2);
    assert.equal((await pedir('/gamemode/pedidos?status=qualquer&guildId=100000000000000892')).corpo.length, 2, 'status desconhecido não filtra');

    const uso = (await pedir('/uso?acao=gm&guildId=100000000000000892')).corpo;
    assert.ok(uso.length >= 1);
    assert.ok(uso.every(u => u.acao.startsWith('gm_')));
  });
});

test('/admin guia da gamemode: só o dono; situação de cada servidor sem segredo', async () => {
  const { conexao } = await guildGm('100000000000000893');
  await m.PonteConexaoGm.updateOne({ _id: conexao._id }, { $set: { ultimoContatoEm: new Date(), versaoInclude: '1.0.0', modoTesteInformado: true } });
  await punicaoComPedidos('100000000000000893', 2, { status: 'simulada' });
  await m.PonteServidor.updateOne({ guildId: '100000000000000894' }, { $set: { ativo: true } }, { upsert: true });
  await comAdmin(async (pedir) => {
    assert.equal((await pedir('/gamemode/guia', { usuario: '123' })).status, 404);
    const { status, corpo } = await pedir('/gamemode/guia');
    assert.equal(status, 200);
    assert.equal(corpo.chaveMestra, true);
    assert.equal(corpo.versaoInclude, require('../services/ponteSamp/constantes').VERSAO_INCLUDE_GM);
    const pronto = corpo.servidores.find(s => s.guildId === '100000000000000893');
    assert.deepEqual(
      [pronto.credenciais, pronto.semIp, pronto.online, pronto.modoTesteBot, pronto.modoTesteJogo, pronto.simuladas, pronto.versaoInclude],
      [1, true, true, true, true, 2, '1.0.0']
    );
    const semGm = corpo.servidores.find(s => s.guildId === '100000000000000894');
    assert.deepEqual([semGm.executor, semGm.credenciais, semGm.online, semGm.modoTesteJogo], [undefined, 0, false, null]);
    assert.equal(JSON.stringify(corpo).includes('segredo'), false);
  });
});

test('/admin controle da gamemode: modo teste e pausa pelo painel, auditados', async () => {
  const { conexao } = await guildGm('100000000000000897');
  await m.PonteConexaoGm.updateOne({ _id: conexao._id }, { $set: { pausada: true } });
  const caminho = '/servidores/100000000000000897/gamemode';
  await comAdmin(async (pedir) => {
    assert.equal((await pedir(caminho, { usuario: '123', metodo: 'POST', corpo: { pausado: true } })).status, 404, 'outra pessoa não descobre a rota');
    assert.equal((await pedir(caminho, { metodo: 'POST', corpo: { pausado: true } })).status, 403, 'sem CSRF');
    const { csrf } = (await pedir('/csrf')).corpo;

    assert.equal((await pedir(caminho, { metodo: 'POST', corpo: { executor: 'pc' }, csrf })).status, 400, 'executor não existe mais');
    assert.equal((await pedir(caminho, { metodo: 'POST', corpo: {}, csrf })).status, 400, 'nada para mudar');
    assert.equal((await pedir('/servidores/100000000000000899/gamemode', { metodo: 'POST', corpo: { pausado: true }, csrf })).status, 404, 'ponte inativa');

    await pedir(caminho, { metodo: 'POST', corpo: { modoTeste: false }, csrf });
    await pedir(caminho, { metodo: 'POST', corpo: { pausado: true }, csrf });
    let s = await m.PonteServidor.findOne({ guildId: '100000000000000897' }).lean();
    assert.deepEqual([s.executor, s.gm.modoTeste, s.gm.pausado], [undefined, false, true]);

    // Retomar também solta a credencial pausada por selo inválido.
    const { corpo } = await pedir(caminho, { metodo: 'POST', corpo: { pausado: false }, csrf });
    assert.equal(corpo.conexoesRetomadas, 1);
    s = await m.PonteServidor.findOne({ guildId: '100000000000000897' }).lean();
    assert.equal(s.gm.pausado, false);
    assert.equal((await m.PonteConexaoGm.findById(conexao._id).lean()).pausada, false);
    assert.ok(await m.PonteUso.exists({ guildId: '100000000000000897', acao: 'gm_config', 'detalhes.via': 'admin', 'detalhes.sub': 'pausar' }));
  });
});

test('/admin trava por IP: o dono edita os IPs da credencial e a API passa a recusar outro IP', async () => {
  const { conexao, segredo } = await guildGm('100000000000000898');
  const caminho = `/gamemode/conexoes/${conexao._id}/ips`;
  await comAdmin(async (pedir) => {
    assert.equal((await pedir(caminho, { usuario: '123', metodo: 'POST', corpo: { ips: '1.2.3.4' } })).status, 404, 'outra pessoa não descobre a rota');
    assert.equal((await pedir(caminho, { metodo: 'POST', corpo: { ips: '1.2.3.4' } })).status, 403, 'sem CSRF');
    const { csrf } = (await pedir('/csrf')).corpo;

    assert.equal((await pedir(caminho, { metodo: 'POST', corpo: { ips: '1.2.3.999' }, csrf })).status, 400, 'IP inválido');
    assert.equal((await pedir('/gamemode/conexoes/xyz/ips', { metodo: 'POST', corpo: { ips: '' }, csrf })).status, 400);

    const { corpo } = await pedir(caminho, { metodo: 'POST', corpo: { ips: ['203.0.113.7', '2804:d41:bf29:f600::1', '203.0.113.7'] }, csrf });
    assert.deepEqual(corpo.ips, ['203.0.113.7', '2804:d41:bf29:f600::1']);
    assert.deepEqual((await m.PonteConexaoGm.findById(conexao._id).lean()).ipsPermitidos, ['203.0.113.7', '2804:d41:bf29:f600::1']);
    assert.ok(await m.PonteUso.exists({ guildId: '100000000000000898', acao: 'gm_credencial', 'detalhes.sub': 'ips', 'detalhes.via': 'admin' }));

    const guia = (await pedir('/gamemode/guia')).corpo.servidores.find(s => s.guildId === '100000000000000898');
    assert.deepEqual(guia.conexoes.map(c => c.ipsPermitidos), [['203.0.113.7', '2804:d41:bf29:f600::1']]);
  });
  // O teste chama a API de 127.0.0.1: fora da lista, recusa.
  const r = await chamar(conexao, segredo, '/pedidos');
  assert.equal(r.status, 403);
  assert.equal(r.corpo.codigo, 'IP');

  await comAdmin(async (pedir) => {
    const { csrf } = (await pedir('/csrf')).corpo;
    assert.deepEqual((await pedir(caminho, { metodo: 'POST', corpo: { ips: '' }, csrf })).corpo.ips, [], 'vazio tira a trava');
  });
  assert.equal((await chamar(conexao, segredo, '/pedidos')).status, 200);
});

// ---------- Chave mestra pelo /admin ----------

test('chave mestra: a linha do .env é trocada ou criada sem mexer no resto', () => {
  const { comChave } = require('../services/ponteSamp/chaveMestra');
  assert.equal(comChave('A=1\nPONTE_CHAVE_MESTRA=velha\nB=2\n', 'nova'), 'A=1\nPONTE_CHAVE_MESTRA=nova\nB=2\n');
  assert.equal(comChave('A=1\n', 'nova'), 'A=1\nPONTE_CHAVE_MESTRA=nova\n');
  assert.equal(comChave('', 'nova'), 'PONTE_CHAVE_MESTRA=nova\n');
});

test('/admin troca a chave mestra: credenciais continuam valendo e a chave só sai uma vez', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const arquivoEnv = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'althea-')), '.env');
  fs.writeFileSync(arquivoEnv, 'DISCORD_TOKEN=x\nPONTE_CHAVE_MESTRA=antiga\n');
  const anterior = process.env.PONTE_CHAVE_MESTRA;

  const { conexao, segredo } = await guildGm('895');
  assert.equal((await chamar(conexao, segredo, '/pedidos')).status, 200);

  const { criarAdmin } = require('../site/ponte/admin');
  const app = express();
  app.use((req, res, next) => { req.usuario = { id: req.get('X-Usuario'), nome: 'Dono' }; req.sid = 's'; next(); });
  app.use('/admin', criarAdmin({ client: null, config: { segredo: 'z'.repeat(40) }, log: null, arquivoEnv }));
  const servidor = app.listen(0);
  const url = `http://127.0.0.1:${servidor.address().port}/admin/api`;
  const pedir = (caminho, opcoes = {}) => fetch(`${url}${caminho}`, {
    method: opcoes.metodo || 'GET',
    headers: { 'X-Usuario': opcoes.usuario || DONO, 'Content-Type': 'application/json', ...(opcoes.csrf ? { 'X-CSRF': opcoes.csrf } : {}) },
    body: opcoes.corpo ? JSON.stringify(opcoes.corpo) : undefined
  }).then(async r => ({ status: r.status, corpo: await r.json() }));
  try {
    const antes = (await pedir('/chave')).corpo;
    assert.equal(antes.configurada, true);
    assert.equal(antes.impressao, cifra.impressaoDaChave(anterior));
    assert.equal(JSON.stringify(antes).includes(anterior), false, 'a chave em si nunca sai no GET');
    assert.equal((await pedir('/chave', { usuario: '123' })).status, 404);

    const { csrf } = (await pedir('/csrf')).corpo;
    assert.equal((await pedir('/chave/trocar', { metodo: 'POST', corpo: {}, csrf })).status, 400, 'sem TROCAR');
    const r = await pedir('/chave/trocar', { metodo: 'POST', corpo: { confirmar: 'TROCAR' }, csrf });
    assert.equal(r.status, 200);
    assert.notEqual(r.corpo.chave, anterior);
    assert.equal(Buffer.from(r.corpo.chave, 'base64').length, 32);
    assert.equal(r.corpo.envGravado, true);
    assert.ok(r.corpo.recifradas >= 1);
    assert.equal(process.env.PONTE_CHAVE_MESTRA, r.corpo.chave, 'vale na hora');
    assert.equal(fs.readFileSync(arquivoEnv, 'utf8'), `DISCORD_TOKEN=x\nPONTE_CHAVE_MESTRA=${r.corpo.chave}\n`);
    assert.equal((await pedir('/chave')).corpo.impressao, r.corpo.impressao);
    assert.ok(!(await m.PonteUso.find({ acao: 'gm_credencial', 'detalhes.sub': 'chave_mestra' }).lean()).some(u => JSON.stringify(u).includes(r.corpo.chave)), 'auditoria sem a chave');
  } finally {
    servidor.close();
  }

  // A mesma credencial (mesmo segredo no servidor do jogo) continua autenticando.
  assert.equal((await chamar(conexao, segredo, '/pedidos')).status, 200);
  assert.equal(cifra.decifrar((await m.PonteConexaoGm.findById(conexao._id).lean()).segredoCifrado), segredo);
});

// ---------- Acessos ao /admin ----------

test('/admin acessos: o dono libera alguém pelo ID; a pessoa entra, mas não faz o que é só do dono', async () => {
  process.env.OWNER_DISCORD_ID = DONO;
  const AMIGO = '300000000000000777';
  const { podeAbrirPainel } = require('../services/ponteSamp/acessoAdmin');
  await comAdmin(async (pedir) => {
    assert.equal((await pedir('/servidores', { usuario: AMIGO })).status, 404, 'antes de liberar: nem sabe que existe');
    assert.equal(await podeAbrirPainel(AMIGO), false);
    assert.equal(await podeAbrirPainel(DONO), true);

    const { csrf } = (await pedir('/csrf')).corpo;
    assert.equal((await pedir('/csrf')).corpo.dono, true);
    assert.equal((await pedir('/acessos', { metodo: 'POST', corpo: { userId: 'abc' }, csrf })).status, 400);
    assert.match((await pedir('/acessos', { metodo: 'POST', corpo: { userId: DONO }, csrf })).corpo.erro, /dono/);
    assert.equal((await pedir('/acessos', { metodo: 'POST', corpo: { userId: AMIGO }, csrf })).corpo.ok, true);
    assert.match((await pedir('/acessos', { metodo: 'POST', corpo: { userId: AMIGO }, csrf })).corpo.erro, /já tem acesso/);
    assert.deepEqual((await pedir('/acessos')).corpo.map(a => a.userId), [AMIGO]);
    assert.equal(await podeAbrirPainel(AMIGO), true);

    // A pessoa liberada usa o painel...
    assert.equal((await pedir('/servidores', { usuario: AMIGO })).status, 200);
    assert.equal((await pedir('/gamemode/conexoes', { usuario: AMIGO })).status, 200);
    const doAmigo = (await pedir('/csrf', { usuario: AMIGO })).corpo;
    assert.equal(doAmigo.dono, false);
    // ...mas não o que é só do dono.
    for (const [caminho, corpo] of [['/acessos', { userId: '300000000000000778' }], ['/codigos', {}], ['/chave/trocar', { confirmar: 'TROCAR' }], ['/servidores/100000000000000001/desativar', {}]]) {
      assert.equal((await pedir(caminho, { usuario: AMIGO, metodo: 'POST', corpo, csrf: doAmigo.csrf })).status, 403, caminho);
    }
    assert.equal((await pedir('/acessos', { usuario: AMIGO })).status, 403);

    assert.equal((await pedir(`/acessos/${AMIGO}/remover`, { metodo: 'POST', csrf })).corpo.ok, true);
    assert.equal((await pedir('/servidores', { usuario: AMIGO })).status, 404, 'removido: perde o acesso na hora');
    assert.ok(await m.PonteUso.exists({ acao: 'gm_config', 'detalhes.sub': 'acesso_admin_adicionar', 'detalhes.userId': AMIGO }));
  });
});

// ---------- /admin: quem ativou e último uso ----------

test('/admin servidores: mostra quem ativou e o último uso (sem contar a rotina)', async () => {
  const GUILD = '100000000000000896';
  await m.PonteServidor.updateOne({ guildId: GUILD }, { $set: { ativo: true, ativadoEm: new Date(), ativadoPor: DONO } }, { upsert: true });
  const { conexao } = await guildGm(GUILD);
  // Datas à frente: a atividade mostra os 25 mais recentes e os outros testes acabaram de registrar.
  await m.PonteUso.create([
    { guildId: GUILD, acao: 'ativar', em: new Date(Date.now() + 10e3), detalhes: { por: DONO, nome: 'Foxy' } },
    { guildId: GUILD, acao: 'gm_enviar', em: new Date(Date.now() + 20e3), detalhes: { por: '300000000000000001', nome: 'João Staff' } },
    { guildId: GUILD, acao: 'gm_resultado', em: new Date(Date.now() + 30e3), detalhes: { conexaoId: String(conexao._id) } },
    // Rotina: não conta como último uso.
    { guildId: GUILD, acao: 'gm_busca', em: new Date(Date.now() + 40e3), detalhes: { conexaoId: String(conexao._id) } }
  ]);
  await comAdmin(async (pedir) => {
    const servidor = (await pedir('/servidores')).corpo.find(s => s.guildId === GUILD);
    assert.equal(servidor.ativadoPor.id, DONO);
    assert.equal(servidor.ultimoUso.acao, 'gm_resultado');
    assert.deepEqual(servidor.ultimoUso.quem, { tipo: 'gamemode', nome: `GM ${GUILD}` });
    assert.equal(servidor.executor, undefined);

    const atividade = (await pedir('/atividade')).corpo.filter(a => a.guildId === GUILD);
    assert.deepEqual(atividade.map(a => a.acao), ['gm_resultado', 'gm_enviar', 'ativar']);
    assert.deepEqual(atividade[1].quem, { tipo: 'pessoa', nome: 'João Staff', id: '300000000000000001' });
    assert.equal((await pedir('/atividade', { usuario: '123' })).status, 404);
  });
});

// ---------- /admin: apagar código ----------

test('/admin apaga código de vez (só o dono) e registra na auditoria; rota de PC não existe', async () => {
  const gestao = require('../services/ponteSamp/gestao');
  const PonteCodigo = require('../models/PonteCodigo');
  const AMIGO = '300000000000000779';
  await guildGm('897');
  const { doc: codigo } = await gestao.criarCodigo({ criadoPor: DONO });
  await comAdmin(async (pedir) => {
    const { csrf } = (await pedir('/csrf')).corpo;
    await pedir('/acessos', { metodo: 'POST', corpo: { userId: AMIGO }, csrf });
    const doAmigo = (await pedir('/csrf', { usuario: AMIGO })).corpo.csrf;
    assert.equal((await pedir(`/codigos/${codigo._id}/apagar`, { usuario: AMIGO, metodo: 'POST', csrf: doAmigo })).status, 403, 'liberado não apaga');
    assert.equal((await pedir('/instalacoes')).status, 404, 'PCs saíram do painel');

    assert.equal((await pedir(`/codigos/${codigo._id}/apagar`, { metodo: 'POST', csrf })).corpo.ok, true);
    assert.equal((await pedir(`/codigos/${codigo._id}/apagar`, { metodo: 'POST', csrf })).corpo.ok, false, 'já apagado');
    assert.equal(await PonteCodigo.exists({ _id: codigo._id }), null);
    assert.equal((await pedir('/codigos/xyz/apagar', { metodo: 'POST', csrf })).status, 400);

    const registro = await m.PonteUso.findOne({ acao: 'apagar', 'detalhes.sub': 'apagar_codigo', 'detalhes.id': String(codigo._id) }).lean();
    assert.equal(registro.detalhes.por, DONO);
    await pedir(`/acessos/${AMIGO}/remover`, { metodo: 'POST', csrf });
  });
});

test('resultado da gamemode: console e Relatório de punições explicam o código', async () => {
  const { explicarCodigo, CODIGOS } = require('../services/ponteSamp/pedidosGm');
  for (const codigo of Object.values(CODIGOS).flat()) assert.notEqual(explicarCodigo(codigo), 'código sem explicação cadastrada.', codigo);
  assert.match(explicarCodigo('RECUSADO'), /log da gamemode/);

  const { montarMensagemGm } = require('../services/ponteSamp/discordGm');
  const alvoId = new mongoose.Types.ObjectId();
  const punicao = { _id: 'p', status: 'aceita', alvos: [{ _id: alvoId, contaId: '1964972', cmd: 'ban', tempo: 3, avisos: 1, motivo: 'saav', regra: 'SAAV' }], msgDiscord: {}, mensagens: {} };
  const pedidos = [{ alvoId, rodada: 1, status: 'recusada', codigo: 'RECUSADO' }];
  const texto = textoDoEmbed(montarMensagemGm(punicao, pedidos, {}));
  assert.match(texto, /Por que não foi aplicada\n\*\*RECUSADO\*\*: a gamemode recusou/);
  assert.equal(montarMensagemGm(punicao, pedidos, {}).components.length, 1, 'recusa comum: os botões continuam');

  // Ban permanente e a conta já banida: some Enviar, Editar e Cancelar.
  const permanente = { ...punicao, alvos: [{ ...punicao.alvos[0], tempo: 0, avisos: 0 }] };
  const jaBanido = [{ alvoId, rodada: 1, status: 'recusada', codigo: 'JA_BANIDO' }];
  const msg = montarMensagemGm(permanente, jaBanido, {});
  assert.deepEqual(msg.components, []);
  // Só informa que já está banindo: sem "Última tentativa" nem "Por que não foi aplicada".
  assert.equal(msg.embeds[0].data.title, '🔨 Conta já banida');
  assert.match(textoDoEmbed(msg), /já está sendo banida/);
  assert.doesNotMatch(textoDoEmbed(msg), /Última tentativa|Por que não foi aplicada|recusada/);
  // Ban com tempo e JA_BANIDO: também só informa (a conta já está banida).
  assert.deepEqual(montarMensagemGm(punicao, jaBanido, {}).components, []);
});

test('enviar ao jogo: pedido pela conta leva o nick conhecido (confirmado pela gamemode ou do Discord)', async () => {
  const Usuario = require('../models/Usuario');
  await guildGm('100000000000000873');
  // Nome já confirmado pela gamemode numa punição anterior.
  const antiga = await punicaoAceita('100000000000000873');
  await m.PontePedidoGm.create({ punicaoId: antiga._id, alvoId: antiga.alvos[0]._id, denunciaId: antiga.denunciaId, guildId: '100000000000000873', conexaoId: new mongoose.Types.ObjectId(),
    tipo: 'ban', conta: 472860, tempo: 5, avisos: 1, motivo: 'DM [DC]', aprovadoPor: 'x', status: 'recusada', codigo: 'RECUSADO', resultado: { nome: 'Couto', organizacao: '', conta: 472860 } });
  // Sem confirmação: vem do nick do Discord "nome_no_jogo 1234"; nick com enfeite não serve.
  await Usuario.create([
    { guildId: '100000000000000873', userId: '600000000000000001', conta: '1039', nickname: 'foxy_apollyon 1039' },
    { guildId: '100000000000000873', userId: '600000000000000002', conta: '2471', nickname: '『Deus』Corvo 2471' }
  ]);
  const punicao = await punicaoAceita('100000000000000873', ['472860', '1039', '2471'].map(contaId => ({ contaId, cmd: 'ban', tempo: 5, avisos: 1, motivo: 'DM', regra: 'DM' })));
  assert.equal((await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '100000000000000873', staff: staffA })).ok, true);
  const pedidos = await m.PontePedidoGm.find({ punicaoId: punicao._id }).sort({ criadoEm: 1 }).lean();
  assert.deepEqual(pedidos.map(p => [p.conta, p.nick]), [[472860, 'Couto'], [1039, 'foxy_apollyon'], [2471, '']]);
});

test('limpeza do PC da staff: apaga os dados do PC e passa o que ficou para a gamemode', async () => {
  const { limparDadosDoPc } = require('../services/ponteSamp/limpezaPc');
  const { secondaryConnection } = require('../utils/persistencia');
  const guildId = '100000000000000874';
  await guildGm(guildId);
  await comLogAdmin(guildId);
  // Como o banco ficou do tempo do PC: campos no servidor, a coleção dos PCs, auditoria e
  // uma punição presa no "PC executando", sem o embed da gamemode.
  await m.PonteServidor.collection.updateOne({ guildId }, { $set: { executor: 'pc', limitePcs: 3, templates: { ban: '/tempban {id}' } } });
  await secondaryConnection.db.collection('ponteinstalacoes').insertOne({ guildId, nome: 'PC velho', tokenHash: 'x' });
  await m.PonteUso.collection.insertMany([
    { guildId, acao: 'ping', em: new Date() },
    { guildId, acao: 'aplicar', em: new Date(), instalacaoId: new mongoose.Types.ObjectId() },
    { guildId, acao: 'gm_enviar', em: new Date() }
  ]);
  const presa = await punicaoAceita(guildId);
  await m.PontePunicao.collection.updateOne({ _id: presa._id }, { $set: { status: 'executando', executor: 'pc', executandoPor: new mongoose.Types.ObjectId(), executandoDesde: new Date() } });

  const enviadas = [];
  const client = { channels: { fetch: async () => ({ id: '400000000000000009', send: async (msg) => { enviadas.push(msg); return { id: '500000000000000009' }; } }) } };
  const feito = await limparDadosDoPc(client);
  assert.equal(feito.instalacoes, true);
  assert.ok(feito.devolvidas >= 1);
  assert.equal((await secondaryConnection.db.listCollections({ name: 'ponteinstalacoes' }).toArray()).length, 0);
  assert.deepEqual((await m.PonteUso.find({ guildId }).lean()).map(u => u.acao), ['gm_enviar']);
  const servidor = await m.PonteServidor.collection.findOne({ guildId });
  assert.deepEqual([servidor.executor, servidor.limitePcs, servidor.templates], [undefined, undefined, undefined]);
  const punicao = await m.PontePunicao.collection.findOne({ _id: presa._id });
  assert.deepEqual([punicao.status, punicao.executor, punicao.executandoPor], ['aceita', '', undefined]);
  // A punição que era do PC ganha o embed "Enviar ao jogo".
  assert.ok(enviadas.some(msg => JSON.stringify(msg.components).includes('Enviar ao jogo')));
  assert.ok((await m.PontePunicao.findById(presa._id).lean()).mensagemGm.msgId);

  // Rodar de novo não muda nada.
  assert.deepEqual(await limparDadosDoPc(null), {});
});

test('/admin renomear credencial: só o dono, nome limpo e auditado', async () => {
  const { conexao } = await guildGm('100000000000000875');
  const caminho = `/gamemode/conexoes/${conexao._id}/nome`;
  await comAdmin(async (pedir) => {
    assert.equal((await pedir(caminho, { usuario: '123', metodo: 'POST', corpo: { nome: 'x' } })).status, 404);
    const { csrf } = (await pedir('/csrf')).corpo;
    assert.equal((await pedir(caminho, { metodo: 'POST', corpo: { nome: '<<>>' }, csrf })).status, 400);
    assert.equal((await pedir(caminho, { metodo: 'POST', corpo: { nome: 'BRP <Principal> 1' }, csrf })).corpo.nome, 'BRP Principal 1');
  });
  assert.equal((await m.PonteConexaoGm.findById(conexao._id).lean()).nome, 'BRP Principal 1');
  assert.ok(await m.PonteUso.exists({ guildId: '100000000000000875', acao: 'gm_credencial', 'detalhes.sub': 'renomear' }));
});

test('/admin limites da gamemode: o dono edita pelo painel, com validação', async () => {
  await guildGm('100000000000000876');
  const caminho = '/servidores/100000000000000876/gamemode';
  await comAdmin(async (pedir) => {
    const { csrf } = (await pedir('/csrf')).corpo;
    assert.equal((await pedir(caminho, { metodo: 'POST', corpo: { limites: { maxBanDias: 0, maxCadeiaMin: 300, maxAvisos: 3 } }, csrf })).status, 400);
    assert.equal((await pedir(caminho, { metodo: 'POST', corpo: { limites: { maxBanDias: 30, maxCadeiaMin: 300, maxAvisos: 11 } }, csrf })).status, 400);
    assert.equal((await pedir(caminho, { metodo: 'POST', corpo: { limites: { maxBanDias: 900, maxCadeiaMin: 120, maxAvisos: 2, permitirPermanente: false } }, csrf })).corpo.ok, true);
    const guia = (await pedir('/gamemode/guia')).corpo.servidores.find(s => s.guildId === '100000000000000876');
    assert.deepEqual(guia.limites, { maxBanDias: 900, maxCadeiaMin: 120, maxAvisos: 2, permitirPermanente: false });
  });
  assert.ok(await m.PonteUso.exists({ guildId: '100000000000000876', acao: 'gm_config', 'detalhes.sub': 'limites', 'detalhes.maxBanDias': 900 }));
});

test('aviso de gamemode offline: avisa uma vez com o motivo e avisa quando volta', async () => {
  const { conferirGamemodes, OFFLINE_MS, definirInicioDoBot } = require('../jobs/alertaGamemode');
  definirInicioDoBot(0); // bot ligado há muito tempo
  const guildId = '100000000000000877';
  const { conexao } = await guildGm(guildId);
  await comLogAdmin(guildId);
  const agora = Date.now();
  await m.PonteConexaoGm.updateOne({ _id: conexao._id }, { $set: { ultimoContatoEm: new Date(agora - OFFLINE_MS - 60e3), ultimoIp: '151.242.227.140' } });
  await m.PonteUso.create({ guildId, acao: 'gm_auth_falhou', ip: '151.242.227.140', em: new Date(agora - 30e3), detalhes: { codigo: 'IP', conexaoId: String(conexao._id) } });

  const enviadas = [];
  const client = { guilds: { cache: new Map() }, channels: { fetch: async () => ({ send: async (msg) => { enviadas.push(msg); return {}; } }) } };
  const desta = () => enviadas.filter(e => JSON.stringify(e).includes(conexao.nome));

  assert.ok((await conferirGamemodes(client, agora)).offline >= 1);
  assert.equal(desta().length, 1);
  const texto = JSON.stringify(desta()[0].embeds[0].toJSON());
  assert.match(texto, /Gamemode sem conectar/);
  assert.match(texto, /151\.242\.227\.140 não está na trava por IP/);
  await conferirGamemodes(client, agora + 60e3);
  assert.equal(desta().length, 1, 'não repete o aviso');

  await m.PonteConexaoGm.updateOne({ _id: conexao._id }, { $set: { ultimoContatoEm: new Date(agora + 120e3) } });
  await conferirGamemodes(client, agora + 130e3);
  assert.equal(desta().length, 2);
  assert.match(JSON.stringify(desta()[1].embeds[0].toJSON()), /conectada de novo/);
  assert.equal((await m.PonteConexaoGm.findById(conexao._id).lean()).alertaOfflineEm, null);
});

test('histórico no jogo: punições aplicadas nas mesmas contas, com nick, organização e cargo', async () => {
  const { historicoNoJogo } = require('../site/rotas/comum');
  const guildId = '100000000000000878';
  const alvoId = new mongoose.Types.ObjectId();
  const outraDenuncia = new mongoose.Types.ObjectId();
  await m.PontePunicao.create({
    denunciaId: outraDenuncia, guildId, origem: 'canal_staff', status: 'aplicada', aplicadaEm: new Date(),
    aplicadaPor: { nomePc: 'gamemode:BRP 3' },
    alvos: [{ _id: alvoId, contaId: '1964972', cmd: 'ban', tempo: 3, avisos: 1, motivo: 'saav', regra: 'SAAV' }],
    resultado: [{ alvoId, ok: true, nome: 'Couto', organizacao: 'U$ BEN$A (Gerente - 10)', pc: 'gamemode:BRP 3' }]
  });
  // Aceita, mas ainda não aplicada: não entra.
  await m.PontePunicao.create({ denunciaId: new mongoose.Types.ObjectId(), guildId, origem: 'canal_staff', status: 'aceita',
    alvos: [{ contaId: '1964972', cmd: 'ban', tempo: 1, avisos: 0, motivo: 'x' }] });

  const h = await historicoNoJogo({ _id: new mongoose.Types.ObjectId(), guildId, acusado: '1964972+999' });
  assert.equal(h.total, 1);
  assert.deepEqual(
    [h.itens[0].nick, h.itens[0].punicao, h.itens[0].organizacao, h.itens[0].cargo, h.itens[0].aplicadaPor, h.itens[0].denunciaId],
    ['Couto', 'Ban de 3 dias + 1 aviso', 'U$ BEN$A', 'Gerente (10)', 'gamemode (BRP 3)', String(outraDenuncia)]
  );
  assert.equal(await historicoNoJogo({ _id: new mongoose.Types.ObjectId(), guildId, acusado: 'Fulano_Tal' }), null, 'acusado só por nick');
});

test('embed travado com incerto: "Foi aplicada" e "Tentar novamente" (gamemode ou de volta ao PC)', async () => {
  // Gamemode: os dois incertos viram aplicados de uma vez.
  const g1 = await guildGm('872');
  const { client } = discordComDm();
  const p1 = await punicaoAceita('872', [
    { contaId: '1', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' },
    { contaId: '2', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' }
  ]);
  await discordGm().enviarAoJogo({ punicaoId: p1._id, guildId: '872', staff: staffA });
  // Já é a segunda tentativa: o TIMEOUT não é reenviado sozinho.
  await m.PontePedidoGm.updateMany({ guildId: '872' }, { $set: { reenvioAutomatico: true } });
  for (const p of (await chamar(g1.conexao, g1.segredo, '/pedidos', { query: 'limite=2' })).corpo.pedidos) {
    await chamar(g1.conexao, g1.segredo, `/resultados/${p.id}`, { metodo: 'POST', corpo: resultado('erro', 'TIMEOUT_GAMEMODE') });
  }
  const punicao1 = await m.PontePunicao.findById(p1._id).lean();
  const embed = discordGm().montarMensagemGm(punicao1, await m.PontePedidoGm.find({ punicaoId: p1._id }).lean(), await m.PonteServidor.findOne({ guildId: '872' }).lean());
  const botoes = embed.components[0].toJSON().components.map(b => b.custom_id.split(':')[0] + ':');
  assert.deepEqual(botoes, ['ponte_gm_aplicada:', 'ponte_gm_reaplicar:', 'ponte_gm_cancelar:']);

  const ok = await incertosGm().resolverIncertosDaPunicao({ client, punicaoId: p1._id, guildId: '872', staff: staffA, aplicada: true });
  assert.equal(ok.resolvidos, 2);
  assert.equal((await m.PontePunicao.findById(p1._id).lean()).status, 'aplicada');
  assert.match((await incertosGm().resolverIncertosDaPunicao({ client, punicaoId: p1._id, guildId: '872', staff: staffA, aplicada: true })).erro, /não tem pedido/);

  // "Tentar novamente": manda de novo para a gamemode (pedido novo).
  const g2 = await guildGm('873');
  const p2 = await punicaoAceita('873', [{ contaId: '1', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' }]);
  await discordGm().enviarAoJogo({ punicaoId: p2._id, guildId: '873', staff: staffA });
  // Já é a segunda tentativa: o TIMEOUT não é reenviado sozinho.
  await m.PontePedidoGm.updateMany({ guildId: '873' }, { $set: { reenvioAutomatico: true } });
  const [pedido] = (await chamar(g2.conexao, g2.segredo, '/pedidos')).corpo.pedidos;
  await chamar(g2.conexao, g2.segredo, `/resultados/${pedido.id}`, { metodo: 'POST', corpo: resultado('erro', 'TIMEOUT_GAMEMODE') });

  assert.match((await incertosGm().resolverIncertosDaPunicao({ client, punicaoId: p2._id, guildId: '873', staff: staffA, aplicada: false })).erro, /libera às/);
  const depois = Date.now() + incertosGm().ESPERA_REENVIO_MANUAL_MS + 60 * 1000;
  const denovo = await incertosGm().resolverIncertosDaPunicao({ client, punicaoId: p2._id, guildId: '873', staff: staffA, aplicada: false, agora: depois });
  assert.equal(denovo.destino, 'gamemode');
  assert.equal(denovo.consultando, 1, 'consulta a conta antes de reenviar');
  assert.equal((await m.PontePunicao.findById(p2._id).lean()).status, 'executando');
  const [consulta] = (await chamar(g2.conexao, g2.segredo, '/pedidos')).corpo.pedidos;
  assert.equal(consulta.tipo, 'consultar');
  // Conta já banida: a gamemode aplicou e só não respondeu. Fica aplicada, sem pedido novo.
  await chamar(g2.conexao, g2.segredo, `/resultados/${consulta.id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK', { banido: 1, preso: 0, avisos: 1 }) });
  assert.equal(await m.PontePedidoGm.countDocuments({ punicaoId: p2._id, status: 'aprovado' }), 0, 'nada reenviado');
  assert.equal((await m.PontePunicao.findById(p2._id).lean()).status, 'aplicada');
});

test('/admin status ao vivo: gamemode online, fila, incertos e última aplicada por servidor', async () => {
  process.env.OWNER_DISCORD_ID = DONO;
  const { conexao, segredo } = await guildGm('893');
  const punicao = await punicaoAceita('893', [
    { contaId: '1', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' },
    { contaId: '2', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' }
  ]);
  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '893', staff: staffA });
  // Já é a segunda tentativa: o TIMEOUT não é reenviado sozinho.
  await m.PontePedidoGm.updateMany({ guildId: '893' }, { $set: { reenvioAutomatico: true } });
  const [a] = (await chamar(conexao, segredo, '/pedidos', { query: 'limite=1' })).corpo.pedidos;
  await chamar(conexao, segredo, `/resultados/${a.id}`, { metodo: 'POST', corpo: resultado('erro', 'TIMEOUT_GAMEMODE') });
  await comAdmin(async (pedir) => {
    const { status, corpo } = await pedir('/status');
    assert.equal(status, 200);
    const s = corpo.servidores.find(x => x.guildId === '893');
    assert.equal(s.executor, undefined);
    assert.equal(s.gamemode.online, true, 'acabou de falar com o bot');
    assert.equal(s.fila.executando, 1);
    assert.equal(s.fila.incertos, 1);
    assert.equal(s.fila.paraGamemode, 1, 'o segundo alvo espera a gamemode buscar');
    assert.equal((await pedir('/status', { usuario: '123' })).status, 404, 'outra pessoa não vê');
  });
});

test('aviso de incerto vai só para o Relatório de punições e fecha quando resolvido', async () => {
  const { conexao, segredo } = await guildGm('894');
  const Config = require('../models/Config');
  await Config.create({ guildId: '894', channels: { log: '400000000000000011', relatorioPunicoes: '400000000000000012' }, roles: { responsavel_admin: '200000000000000003' } });
  const enviadas = [];
  const editadas = [];
  const canais = new Map();
  const canal = (id) => {
    if (!canais.has(id)) {
      canais.set(id, {
        id,
        send: async (msg) => { enviadas.push({ id, msg }); return { id: `70000000000000${enviadas.length}${id.slice(-2)}` }; },
        messages: { fetch: async () => ({ edit: async (msg) => editadas.push({ id, msg }) }) }
      });
    }
    return canais.get(id);
  };
  const client = { channels: { fetch: async (id) => canal(String(id)) } };
  const punicao = await punicaoAceita('894', [{ contaId: '1', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' }]);
  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '894', staff: staffA });
  // Já é a segunda tentativa: o TIMEOUT não é reenviado sozinho.
  await m.PontePedidoGm.updateMany({ guildId: '894' }, { $set: { reenvioAutomatico: true } });
  const [p] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  await chamar(conexao, segredo, `/resultados/${p.id}`, { metodo: 'POST', corpo: resultado('erro', 'TIMEOUT_GAMEMODE') });
  for (let i = 0; i < 10; i++) {
    await incertosGm().verificarIncertos(client);
    if (!(await m.PontePedidoGm.exists({ status: 'incerto', alertaIncertoEm: null }))) break;
  }
  const daGuild = enviadas.filter(e => e.msg.embeds?.[0]?.toJSON().footer?.text === `Pedido ${p.id}`);
  assert.deepEqual(daGuild.map(e => e.id), ['400000000000000012'], 'não vai para o Log Admin');
  assert.match(daGuild[0].msg.embeds[0].toJSON().description, /Althea_Concluir/);

  await incertosGm().resolverIncerto({ client, pedidoId: p.id, guildId: '894', staff: staffA, aplicada: true });
  const fechadas = editadas.filter(e => /Marcada como aplicada/.test(e.msg.embeds[0].toJSON().description)).map(e => e.id).sort();
  assert.deepEqual(fechadas, ['400000000000000012']);
});

test('organização da gamemode: o número entre colchetes é o ID da organização, não o cargo', () => {
  const { lerResultado } = require('../services/ponteSamp/pedidosGm');
  const { cargoLegivel, nomeDaOrganizacao, temOrganizacao } = require('../services/ponteSamp/avisoOrganizacao');
  const org = (texto) => lerResultado({ status: 'aplicada', codigo: 'OK', organizacao: texto }).organizacao;
  assert.equal(org('4 GTO [35]'), '4 GTO · ID 35');
  assert.equal(cargoLegivel(org('4 GTO [35]')), 'Não informado', 'o 35 não vira cargo');
  assert.equal(nomeDaOrganizacao(org('4 GTO [35]')), '4 GTO · ID 35');
  assert.equal(org('Policia Militar [12] (Cabo - 6)'), 'Policia Militar · ID 12 (Cabo - 6)');
  assert.equal(cargoLegivel(org('Policia Militar [12] (Cabo - 6)')), 'Cabo (6)');
  assert.equal(org('Org (Cargo:[ lider - 12])'), 'Org (Cargo:[ lider - 12])', 'colchete dentro do parêntese não muda');
  assert.equal(org('Nenhuma [0]'), 'Nenhuma');
  assert.equal(temOrganizacao(org('Nenhuma [0]')), false);
  assert.equal(org(''), '');
});

test('punição aplicada: o embed do Relatório de punições é apagado (o aviso da aplicação já mostra tudo)', async () => {
  await guildGm('895');
  const punicao = await punicaoAceita('895', [{ contaId: '1', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' }]);
  await m.PontePunicao.updateOne({ _id: punicao._id }, { $set: { status: 'aplicada', mensagemGm: { canalId: 'c', msgId: 'm' } } });
  let apagada = false;
  let editada = false;
  const client = { channels: { fetch: async () => ({ messages: { fetch: async () => ({ delete: async () => { apagada = true; }, edit: async () => { editada = true; } }) } }) } };
  await discordGm().atualizarMensagemGm(client, punicao._id);
  assert.equal(apagada, true);
  assert.equal(editada, false);
  assert.equal((await m.PontePunicao.findById(punicao._id).lean()).mensagemGm?.msgId, undefined);
});

test('/admin incertos: lista por punição e resolve pelo painel; tempo de resposta no status', async () => {
  process.env.OWNER_DISCORD_ID = DONO;
  const { conexao, segredo } = await guildGm('896');
  const punicao = await punicaoAceita('896', [{ contaId: '7', cmd: 'ban', tempo: 2, avisos: 1, motivo: 'MG', regra: 'MG' }]);
  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '896', staff: staffA });
  // Já é a segunda tentativa: o TIMEOUT não é reenviado sozinho.
  await m.PontePedidoGm.updateMany({ guildId: '896' }, { $set: { reenvioAutomatico: true } });
  const [p] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  await chamar(conexao, segredo, `/resultados/${p.id}`, { metodo: 'POST', corpo: resultado('erro', 'TIMEOUT_GAMEMODE') });
  const gravado = await m.PontePedidoGm.findById(p.id).lean();
  assert.ok(gravado.respondidoEm, 'grava quando respondeu');
  assert.equal(typeof gravado.segundosResposta, 'number');

  await comAdmin(async (pedir) => {
    const lista = (await pedir('/gamemode/incertos')).corpo;
    const g = lista.find(x => x.punicaoId === String(punicao._id));
    assert.equal(g.alvos.length, 1);
    assert.equal(g.alvos[0].codigo, 'TIMEOUT_GAMEMODE');

    const s = (await pedir('/status')).corpo.servidores.find(x => x.guildId === '896');
    assert.equal(s.resposta.timeouts, 1);

    const { corpo: csrf } = await pedir('/csrf');
    const r = await pedir(`/gamemode/incertos/${punicao._id}`, { metodo: 'POST', corpo: { aplicada: true }, csrf: csrf.csrf });
    assert.equal(r.status, 200);
    assert.equal((await m.PontePunicao.findById(punicao._id).lean()).status, 'aplicada');
    assert.equal((await pedir(`/gamemode/incertos/${punicao._id}`, { metodo: 'POST', corpo: { aplicada: true }, csrf: csrf.csrf })).status, 409, 'só uma vez');
  });
});

test('incerto avisado antes da versão com o Relatório de punições: resolver não quebra', async () => {
  const { conexao, segredo } = await guildGm('897');
  const punicao = await punicaoAceita('897', [{ contaId: '1', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' }]);
  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '897', staff: staffA });
  // Já é a segunda tentativa: o TIMEOUT não é reenviado sozinho.
  await m.PontePedidoGm.updateMany({ guildId: '897' }, { $set: { reenvioAutomatico: true } });
  const [p] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  await chamar(conexao, segredo, `/resultados/${p.id}`, { metodo: 'POST', corpo: resultado('erro', 'TIMEOUT_GAMEMODE') });
  // Pedido antigo: só o aviso do Log Admin, sem o campo do Relatório de punições.
  await m.PontePedidoGm.collection.updateOne({ _id: new mongoose.Types.ObjectId(p.id) }, { $set: { mensagemIncerto: { canalId: 'c', msgId: 'm' } }, $unset: { mensagemIncertoRelatorio: '' } });
  const { client } = discordComDm();
  const r = await incertosGm().resolverIncerto({ client, pedidoId: p.id, guildId: '897', staff: staffA, aplicada: true });
  assert.equal(r.ok, true);
  assert.equal(await incertosGm().apagarAvisosDeIncerto(client, punicao._id), 0, 'já apagado ao aplicar');
});


test('TIMEOUT na primeira tentativa: espera 2 min, consulta a conta e reenvia uma vez (mesmo somar) se não está banida', async () => {
  const { conexao, segredo } = await guildGm('898');
  const punicao = await punicaoAceita('898', [{ contaId: '5', cmd: 'ban', tempo: 2, avisos: 1, motivo: 'MG', regra: 'MG' }]);
  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '898', staff: staffA });
  const [primeiro] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  assert.equal(primeiro.somar, true, 'ban soma no ban que a conta já tem');
  await chamar(conexao, segredo, `/resultados/${primeiro.id}`, { metodo: 'POST', corpo: resultado('erro', 'TIMEOUT_GAMEMODE') });
  const esperando = await m.PontePedidoGm.findById(primeiro.id).lean();
  assert.equal(esperando.status, 'incerto');
  assert.ok(esperando.reenviarApos, 'espera a resposta atrasada');
  assert.equal((await chamar(conexao, segredo, '/pedidos')).corpo.pedidos.length, 0, 'não reenvia na hora');

  // Depois da espera o job consulta a conta (não reenvia às cegas).
  const { client } = discordComDm();
  await incertosGm().verificarIncertos(client, Date.now() + m.pedidosGm.ESPERA_REENVIO_MS + 1000);
  const [consulta] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  assert.deepEqual([consulta.tipo, consulta.conta, consulta.link], ['consultar', 5, undefined]);
  assert.equal((await m.PontePedidoGm.findById(primeiro.id).lean()).status, 'incerto', 'esperando a consulta');
  // Conta não banida: reenvia, com o mesmo somar.
  await chamar(conexao, segredo, `/resultados/${consulta.id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK', { banido: 0, preso: 0, avisos: 0 }) });
  assert.equal((await m.PontePedidoGm.findById(primeiro.id).lean()).status, 'cancelado');
  const [segundo] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  assert.equal(segundo.somar, true);
  const salvo = await m.PontePedidoGm.findById(segundo.id).lean();
  assert.deepEqual([salvo.rodada, salvo.reenvioAutomatico], [2, true]);
  // JA_BANIDO não vira "aplicada" (a conta podia estar banida por outra punição).
  await chamar(conexao, segredo, `/resultados/${segundo.id}`, { metodo: 'POST', corpo: resultado('recusada', 'JA_BANIDO') });
  assert.equal((await m.PontePedidoGm.findById(segundo.id).lean()).status, 'recusada');

  // Resposta atrasada dentro da espera: aplicada, sem reenvio.
  const outra = await punicaoAceita('898', [{ contaId: '6', cmd: 'ban', tempo: 1, avisos: 0, motivo: 'MG', regra: 'MG' }]);
  await discordGm().enviarAoJogo({ punicaoId: outra._id, guildId: '898', staff: staffA });
  const [c1] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  await chamar(conexao, segredo, `/resultados/${c1.id}`, { metodo: 'POST', corpo: resultado('erro', 'TIMEOUT_GAMEMODE') });
  await chamar(conexao, segredo, `/resultados/${c1.id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK') });
  await incertosGm().verificarIncertos(client, Date.now() + m.pedidosGm.ESPERA_REENVIO_MS + 1000);
  assert.equal((await m.PontePedidoGm.findById(c1.id).lean()).status, 'aplicada');
  assert.equal(await m.PontePedidoGm.countDocuments({ punicaoId: outra._id }), 1, 'sem segunda tentativa');
});
test('consulta depois do TIMEOUT: conta banida fica como aplicada sem reenviar; consulta sem resposta não reenvia', async () => {
  const { conexao, segredo } = await guildGm('905');
  const { client } = discordComDm();
  const timeout = async (contaId) => {
    const punicao = await punicaoAceita('905', [{ contaId, cmd: 'ban', tempo: 3, avisos: 1, motivo: 'MG', regra: 'MG' }]);
    await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '905', staff: staffA });
    const [p] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
    await chamar(conexao, segredo, `/resultados/${p.id}`, { metodo: 'POST', corpo: resultado('erro', 'TIMEOUT_GAMEMODE') });
    await incertosGm().verificarIncertos(client, Date.now() + m.pedidosGm.ESPERA_REENVIO_MS + 1000);
    const [consulta] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
    return { punicao, p, consulta };
  };
  // Banida: a gamemode aplicou e não respondeu. Fica aplicada, sem segunda tentativa.
  const a = await timeout('51');
  await chamar(conexao, segredo, `/resultados/${a.consulta.id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK', { banido: 1, preso: 0, avisos: 1 }) });
  const pa = await m.PontePedidoGm.findById(a.p.id).lean();
  assert.deepEqual([pa.status, pa.resolvidoPor.id], ['aplicada', 'althea']);
  assert.equal(await m.PontePedidoGm.countDocuments({ punicaoId: a.punicao._id }), 1, 'sem reenvio');
  assert.equal((await m.PontePunicao.findById(a.punicao._id).lean()).status, 'aplicada');

  // Consulta recusada (gamemode sem Althea_Consultar): não reenvia, vai para o aviso de incerto.
  const b = await timeout('52');
  await chamar(conexao, segredo, `/resultados/${b.consulta.id}`, { metodo: 'POST', corpo: resultado('recusada', 'RECUSADO') });
  const pb = await m.PontePedidoGm.findById(b.p.id).lean();
  assert.deepEqual([pb.status, pb.reenviarApos], ['incerto', null]);
  assert.equal(await m.PontePedidoGm.countDocuments({ punicaoId: b.punicao._id }), 1);

  // Consulta que nunca volta: no fim do prazo, não reenvia.
  const c = await timeout('53');
  await incertosGm().verificarIncertos(client, Date.now() + m.pedidosGm.ESPERA_REENVIO_MS + incertosGm().ESPERA_CONSULTA_MS + 5000);
  const pc = await m.PontePedidoGm.findById(c.p.id).lean();
  assert.deepEqual([pc.status, pc.reenviarApos], ['incerto', null]);
  assert.equal(await m.PontePedidoGm.countDocuments({ punicaoId: c.punicao._id }), 1);
});

test('link da denúncia: vai no pedido com selo próprio, fora do selo do pedido', async () => {
  const proto = require('../services/ponteSamp/protocoloGm');
  for (const v of vetores.links) {
    assert.equal(proto.canonicoLink(v.id, v.link), v.canonico);
    assert.equal(proto.hmac(vetores.segredo, v.canonico), v.seloLink);
  }
  assert.equal(proto.selarLink('s', { id: 'x' }, 'https://evil.example/x').link, undefined, 'só link do Discord');
  const { conexao, segredo } = await guildGm('906');
  const punicao = await punicaoAceita('906', [{ contaId: '61', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'MG', regra: 'MG' }]);
  await m.PontePunicao.updateOne({ _id: punicao._id }, { $set: { 'msgDiscord.link': 'https://discord.com/channels/906/700/800' } });
  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '906', staff: staffA });
  const [p] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  assert.equal(p.link, 'https://discord.com/channels/906/700/800');
  assert.equal(p.seloLink, proto.hmac(segredo, proto.canonicoLink(p.id, p.link)));
  const { link, seloLink, selo, ...campos } = p;
  assert.equal(selo, proto.selarPedido(segredo, campos).selo, 'o selo do pedido não muda');
  assert.ok(!p.motivo.includes('discord'), 'o link não vai no motivo');
  void link; void seloLink;
});

test('perfil do jogador: avisos do bot no jogo separados das punições', async () => {
  const { noJogo } = require('../site/rotas/jogadores');
  const base = { guildId: '907', alvoId: new mongoose.Types.ObjectId(), motivo: 'MG [DC]', aprovadoPor: 'x', status: 'aplicada', respondidoEm: new Date() };
  await m.PontePedidoGm.insertMany([
    { ...base, punicaoId: new mongoose.Types.ObjectId(), tipo: 'ban', conta: 77, tempo: 3, avisos: 1 },
    { ...base, punicaoId: new mongoose.Types.ObjectId(), tipo: 'ban', conta: 77, tempo: 0, avisos: 2 },
    { ...base, punicaoId: new mongoose.Types.ObjectId(), tipo: 'cadeia', conta: 77, tempo: 60, avisos: 1 },
    { ...base, punicaoId: new mongoose.Types.ObjectId(), tipo: 'desbanir', conta: 77, tempo: 0, avisos: 1 },
    { ...base, punicaoId: new mongoose.Types.ObjectId(), tipo: 'ban', conta: 77, tempo: 5, avisos: 1, status: 'recusada' },
    { ...base, punicaoId: new mongoose.Types.ObjectId(), tipo: 'consultar', conta: 77, tempo: 0, avisos: 0, resultado: { banido: true, preso: false, avisos: 2 } }
  ]);
  const jogo = await noJogo('907', '77');
  assert.deepEqual([jogo.avisos, jogo.tirados, jogo.bans, jogo.permanentes, jogo.cadeias], [2, 1, 2, 1, 1], 'permanente não conta aviso');
  assert.deepEqual([jogo.situacao.banido, jogo.situacao.avisos], [true, 2]);
  assert.equal(jogo.itens.length, 4);
  assert.equal(await noJogo('907', 'Fulano_Tal'), null, 'nick não tem histórico no jogo');
});

test('TIMEOUTs seguidos na mesma gamemode: reenvio automático segurado (vira incerto); volta quando ela responde', async () => {
  const { conexao, segredo } = await guildGm('904');
  const { client } = discordComDm();
  const N = m.pedidosGm.TIMEOUTS_SEGUIDOS_PARA_SEGURAR;
  let t = Date.now();
  const timeout = async (contaId) => {
    const punicao = await punicaoAceita('904', [{ contaId, cmd: 'ban', tempo: 3, avisos: 1, motivo: 'MG', regra: 'MG' }]);
    await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '904', staff: staffA });
    const [p] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
    await m.pedidosGm.registrarResultado({ conexao, pedidoId: p.id, dados: { status: 'erro', codigo: 'TIMEOUT_GAMEMODE', nome: '', organizacao: '', conta: 0 }, agora: (t += 1000) });
    return m.PontePedidoGm.findById(p.id).lean();
  };
  // Os primeiros esperam a resposta atrasada (reenvio normal).
  const esperando = [];
  for (let i = 1; i < N; i++) esperando.push(await timeout(String(10 + i)));
  assert.ok(esperando.every(p => p.reenviarApos), 'antes do limite, reenvio agendado');
  // O N-ésimo TIMEOUT seguido: não agenda reenvio.
  const segurado = await timeout('20');
  assert.deepEqual([segurado.status, segurado.reenviarApos], ['incerto', null]);
  // Os que já esperavam também não são reenviados: viram aviso de incerto.
  await incertosGm().verificarIncertos(client, t + m.pedidosGm.ESPERA_REENVIO_MS + 1000);
  for (const p of esperando) {
    const salvo = await m.PontePedidoGm.findById(p._id).lean();
    assert.deepEqual([salvo.status, salvo.reenviarApos], ['incerto', null]);
  }
  assert.equal(await m.PontePedidoGm.countDocuments({ guildId: '904', reenvioAutomatico: true }), 0, 'nenhum reenvio automático');

  // A gamemode volta a responder: o próximo TIMEOUT tem reenvio de novo.
  const punicao = await punicaoAceita('904', [{ contaId: '30', cmd: 'ban', tempo: 1, avisos: 0, motivo: 'MG', regra: 'MG' }]);
  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '904', staff: staffA });
  const [ok] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  await m.pedidosGm.registrarResultado({ conexao, pedidoId: ok.id, dados: { status: 'aplicada', codigo: 'OK', nome: '', organizacao: '', conta: 0 }, agora: (t += 1000) });
  assert.ok((await timeout('31')).reenviarApos, 'voltou a reenviar');
});
test('/desbanir: só denúncia aplicada pelo bot; pedido "desbanir" para cada banido; resultado não entra no histórico', async () => {
  const { conexao, segredo } = await guildGm('899');
  const Denuncia = require('../models/Denuncia');
  const { prepararDesbanimento, desbanir } = require('../services/ponteSamp/desbanirGm');
  const denunciaId = new mongoose.Types.ObjectId();
  await Denuncia.collection.insertOne({ _id: denunciaId, guildId: '899', threadId: '700000000000000899', acusado: '4242', motivo: 'DM', status: 'aceita', dataCriacao: new Date() });
  const link = { guildId: '899', canalId: '700000000000000899', mensagemId: null };

  const punicao = await m.PontePunicao.create({ denunciaId, guildId: '899', origem: 'canal_staff', status: 'aceita', alvos: [{ contaId: '4242', cmd: 'ban', tempo: 3, avisos: 1, motivo: 'DM', regra: 'DM' }] });
  assert.match((await prepararDesbanimento('899', link)).erro, /ainda não aplicou/);

  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '899', staff: staffA });
  const [ban] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  await chamar(conexao, segredo, `/resultados/${ban.id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK', { conta: 4242 }) });
  const antes = (await m.PontePunicao.findById(punicao._id).lean()).resultado.length;

  const tela = await prepararDesbanimento('899', link);
  assert.deepEqual(tela.alvos.map(a => [a.conta, a.estado]), [[4242, 'pode']]);

  const r = await desbanir({ punicaoId: punicao._id, guildId: '899', staff: staffA });
  assert.deepEqual(r.contas, [4242]);
  assert.match((await desbanir({ punicaoId: punicao._id, guildId: '899', staff: staffA })).erro, /já foram desbanidos ou soltos/);

  const [pedido] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  assert.deepEqual([pedido.tipo, pedido.conta, pedido.tempo, pedido.avisos, pedido.somar], ['desbanir', 4242, 0, 0, false]);
  await chamar(conexao, segredo, `/resultados/${pedido.id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK') });
  const depois = await m.PontePunicao.findById(punicao._id).lean();
  assert.equal(depois.resultado.length, antes, 'desbanimento não vira punição aplicada');
  assert.equal(depois.status, 'aplicada');
  assert.deepEqual((await prepararDesbanimento('899', link)).alvos.map(a => a.estado), ['desbanido']);
});

test('desbanimento no Relatório de punições: mesmo formato do embed de punição aplicada', async () => {
  const { avisarDesbanimento } = require('../services/ponteSamp/desbanirGm');
  const Config = require('../models/Config');
  await Config.create({ guildId: '900', channels: { relatorioPunicoes: '400000000000000090' }, roles: {} });
  const alvoId = new mongoose.Types.ObjectId();
  const punicao = await m.PontePunicao.create({
    denunciaId: new mongoose.Types.ObjectId(), guildId: '900', origem: 'canal_staff', status: 'aplicada', aplicadaEm: new Date(),
    msgDiscord: { link: 'https://discord.com/channels/900/1' },
    alvos: [{ _id: alvoId, contaId: '1067694', cmd: 'ban', tempo: 3, avisos: 1, motivo: 'SAAV', regra: 'SAAV' }],
    resultado: [{ alvoId, ok: true, nome: 'ivila_laivi', organizacao: '4 GTO · ID 35', contaId: '1067694' }]
  });
  const enviados = [];
  const client = { channels: { fetch: async () => ({ send: async (msg) => enviados.push(msg) }) } };
  const pedido = { tipo: 'desbanir', status: 'aplicada', codigo: 'OK', guildId: '900', punicaoId: punicao._id, alvoId, conta: 1067694, confirmadoPor: [{ id: '300000000000000001', nome: 'Foxy' }] };
  await avisarDesbanimento(client, pedido, { conta: 1067694, nome: '' }, 'BRASIL ROLEPLAY 3');
  const e = enviados[0].embeds[0].toJSON();
  assert.match(e.title, /Desbanimento aplicado/);
  assert.match(e.description, /Player:\*\* ivila_laivi \(`1067694`\)/);
  assert.match(e.description, /Ban retirado:\*\* Ban de 3 dias \+ 1 aviso/);
  const campo = (nome) => e.fields.find(f => f.name.includes(nome))?.value;
  assert.equal(campo('Motivo'), 'SAAV');
  assert.equal(campo('Organização'), '4 GTO · ID 35');
  assert.equal(campo('a pedido de'), '<@300000000000000001>');
  assert.match(e.footer.text, /Aplicado por Gamemode · BRASIL ROLEPLAY 3/);
});

test('/desbanir: cadeia vira "soltar" e os avisos vão junto (include 1.0.1); com a 1.0.0 os avisos ficam', async () => {
  const { conexao, segredo } = await guildGm('901');
  const Denuncia = require('../models/Denuncia');
  const { desbanir, situacaoDoDesbanimento } = require('../services/ponteSamp/desbanirGm');
  const denunciaId = new mongoose.Types.ObjectId();
  await Denuncia.collection.insertOne({ _id: denunciaId, guildId: '901', threadId: '700000000000000901', acusado: '5151', status: 'aceita', dataCriacao: new Date() });
  const punicao = await m.PontePunicao.create({ denunciaId, guildId: '901', origem: 'canal_staff', status: 'aceita', alvos: [{ contaId: '5151', cmd: 'cadeia', tempo: 60, avisos: 2, motivo: 'MG', regra: 'MG' }] });
  await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId: '901', staff: staffA });
  const [cadeia] = (await chamar(conexao, segredo, '/pedidos', { query: 'versao=1.0.1' })).corpo.pedidos;
  await chamar(conexao, segredo, `/resultados/${cadeia.id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK', { conta: 5151 }) });

  const [alvo] = await situacaoDoDesbanimento(await m.PontePunicao.findById(punicao._id).lean());
  assert.deepEqual([alvo.tipo, alvo.estado], ['soltar', 'pode']);
  const r = await desbanir({ punicaoId: punicao._id, guildId: '901', staff: staffA });
  assert.equal(r.avisosFicam, false);
  const [soltar] = (await chamar(conexao, segredo, '/pedidos', { query: 'versao=1.0.1' })).corpo.pedidos;
  assert.deepEqual([soltar.tipo, soltar.tempo, soltar.avisos], ['soltar', 0, 2]);

  // Include 1.0.0: a 1.0.0 recusa avisos em soltar/desbanir, então vão 0.
  await m.PonteConexaoGm.updateOne({ _id: conexao._id }, { $set: { versaoInclude: '1.0.0' } });
  await chamar(conexao, segredo, `/resultados/${soltar.id}`, { metodo: 'POST', corpo: resultado('recusada', 'NAO_PRESO') });
  const de10 = await desbanir({ punicaoId: punicao._id, guildId: '901', staff: staffA });
  assert.equal(de10.avisosFicam, true);
  const ultimo = await m.PontePedidoGm.findOne({ punicaoId: punicao._id, tipo: 'soltar' }).sort({ rodada: -1 }).lean();
  assert.equal(ultimo.avisos, 0);
});

test('senha da Cadeia Staff: cria com confirmação, libera 30 min, erra 5 vezes e bloqueia', async () => {
  const { validarSenha, situacaoDaSenha, senhaCadeiaAtiva, modalDaSenha } = require('../utils/senhaStaff');
  await require('../models/SenhaStaff').init();
  const id = '300000000000000777';
  assert.equal(senhaCadeiaAtiva({}), false, 'desligada por padrão');
  assert.deepEqual(await situacaoDaSenha(id), { liberado: false, temSenha: false });
  assert.equal(modalDaSenha({ temSenha: false, acao: 'aceitar', messageId: '1' }).toJSON().components.length, 2, 'criar pede confirmação');
  assert.match((await validarSenha(id, { senha: 'abcd', confirmar: 'abce' })).erro, /não são iguais/);
  assert.match((await validarSenha(id, { senha: 'ab', confirmar: 'ab' })).erro, /de 4 a 32/);
  const criada = await validarSenha(id, { senha: 'segredo1', confirmar: 'segredo1' });
  assert.equal(criada.criada, true);
  assert.equal((await situacaoDaSenha(id)).liberado, true);
  assert.equal((await situacaoDaSenha(id, Date.now() + 31 * 60 * 1000)).liberado, false, 'passou de 30 min');
  const SenhaStaff = require('../models/SenhaStaff');
  assert.equal(JSON.stringify(await SenhaStaff.findOne({ userId: id }).lean()).includes('segredo1'), false, 'só o hash fica');
  for (let i = 1; i < 5; i++) assert.match((await validarSenha(id, { senha: 'errada' })).erro, new RegExp(`${i} de 5`));
  assert.match((await validarSenha(id, { senha: 'errada' })).erro, /15 minutos/);
  assert.match((await validarSenha(id, { senha: 'segredo1' })).erro, /Tente de novo/, 'bloqueado mesmo com a certa');
  assert.equal((await validarSenha(id, { senha: 'segredo1' }, Date.now() + 16 * 60 * 1000)).ok, true);
  // Esqueceu: o responsável apaga pelo site e a pessoa cria outra.
  await require('../utils/senhaStaff').apagarSenha(id);
  assert.deepEqual(await situacaoDaSenha(id), { liberado: false, temSenha: false });
});

test('conta protegida: a gamemode recusa e o Relatório de punições avisa marcando o responsável', async () => {
  const { avisarContaProtegida } = require('../services/ponteSamp/avisoOrganizacao');
  const Config = require('../models/Config');
  await Config.create({ guildId: '902', channels: { relatorioPunicoes: '400000000000000092' }, roles: { responsavel_admin: '200000000000000902' } });
  const alvoId = new mongoose.Types.ObjectId();
  const punicao = await m.PontePunicao.create({ denunciaId: new mongoose.Types.ObjectId(), guildId: '902', origem: 'canal_staff', status: 'aceita', alvos: [{ _id: alvoId, contaId: '1031954', cmd: 'ban', tempo: 5, avisos: 1, motivo: 'DM', regra: 'DM' }] });
  const enviados = [];
  const client = { channels: { fetch: async () => ({ send: async (msg) => enviados.push(msg) }) } };
  assert.equal(await avisarContaProtegida(client, { guildId: '902', punicaoId: punicao._id, alvoId, conta: 1031954 }, { nome: 'Deusa_Lince', conta: 1031954 }, 'BRP 3'), true);
  assert.equal(enviados[0].content, '<@&200000000000000902>');
  const e = enviados[0].embeds[0].toJSON();
  assert.match(e.title, /Conta protegida/);
  assert.match(e.description, /Deusa_Lince \(`1031954`\)/);
  assert.match(e.description, /Ban de 5 dias \+ 1 aviso/);
});

test('motivo "só registro": aparece com o texto, não vai para o jogo e não soma com ban', () => {
  const { validarTabela, classificarMotivo, tabelaDa } = require('../services/ponteSamp/validacao');
  const { regras, erro } = validarTabela([
    { nome: 'Mau uso /n', cmd: 'registro', tempo: 0, avisos: 0, texto: 'Mute 120 min' },
    { nome: 'DM', cmd: 'ban', tempo: 5, avisos: 1 }
  ]);
  assert.equal(erro, undefined);
  assert.equal(validarTabela([{ nome: 'XX', cmd: 'registro', tempo: 0 }]).regras[0].texto, 'Neutro', 'texto opcional');
  const tabela = tabelaDa({ regras });
  const so = classificarMotivo('mau uso /n', tabela);
  assert.deepEqual([so.cmd, so.texto], ['registro', 'Mute 120 min']);
  const junto = classificarMotivo('mau uso /n + dm', tabela);
  assert.deepEqual([junto.cmd, junto.tempo, junto.avisos], ['ban', 5, 1], 'registro não soma com ban');
  const { textoParaTabela, tabelaParaTexto } = require('../services/ponteSamp/motivos');
  assert.match(tabelaParaTexto(tabela), /MAU USO \/N = neutro Mute 120 min/);
  assert.deepEqual(textoParaTabela('MAU USO /N = neutro Mute 120 min').lista[0], { nome: 'MAU USO /N', sinonimos: [], cmd: 'registro', tempo: 0, avisos: 0, texto: 'Mute 120 min' });
});

test('/desbanir pelo ID: consulta a conta no jogo e manda desbanir com os avisos escolhidos', async () => {
  const { conexao, segredo } = await guildGm('903');
  const { consultarConta, desfazerPorConta } = require('../services/ponteSamp/desbanirGm');
  const consulta = consultarConta({ guildId: '903', conta: 1067694, staff: staffA, esperarMs: 5000, intervaloMs: 50 });
  await new Promise(r => setTimeout(r, 100));
  const [p] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  assert.deepEqual([p.tipo, p.conta, p.teste], ['consultar', 1067694, false], 'consulta vale mesmo no modo teste');
  await chamar(conexao, segredo, `/resultados/${p.id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK', { nome: 'ivila_laivi', conta: 1067694, banido: 1, preso: 0, avisos: 2 }) });
  const r = await consulta;
  assert.deepEqual([r.ok, r.banido, r.preso, r.avisos, r.nome], [true, true, false, 2, 'ivila_laivi']);

  const d = await desfazerPorConta({ guildId: '903', conta: 1067694, acao: 'desbanir', avisos: 1, staff: staffA });
  assert.equal(d.ok, true);
  const [desban] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  assert.deepEqual([desban.tipo, desban.conta, desban.avisos], ['desbanir', 1067694, 1]);

  // Gamemode sem Althea_Consultar: responde RECUSADO.
  const semFuncao = consultarConta({ guildId: '903', conta: 5, staff: staffA, esperarMs: 5000, intervaloMs: 50 });
  await new Promise(r2 => setTimeout(r2, 100));
  const [c2] = (await chamar(conexao, segredo, '/pedidos')).corpo.pedidos;
  await chamar(conexao, segredo, `/resultados/${c2.id}`, { metodo: 'POST', corpo: resultado('recusada', 'RECUSADO') });
  assert.match((await semFuncao).erro, /Althea_Consultar/);
});

test('punição sem jogador: o Editar cria o jogador e o Corrigir refaz os jogadores do ID e motivo novos', async () => {
  await guildGm('100000000000000879');
  const staff = { id: '1', nome: 'Resp' };
  // Aceite com o ID num formato que não vira jogador ("1270101 CL + 360429 saav").
  const vazia = await punicaoAceita('100000000000000879', []);
  assert.match((await discordGm().enviarAoJogo({ punicaoId: vazia._id, guildId: '100000000000000879', staff })).erro, /não tem jogador/);

  assert.match((await discordGm().editarAlvoGm({
    punicaoId: vazia._id, guildId: '100000000000000879', alvoId: 'novo', versao: 0, campos: { conta: '', tipo: 'ban', tempo: '3', avisos: '1', motivo: 'SAAV' }, staff
  })).erro, /ID da conta/);
  const criado = await discordGm().editarAlvoGm({
    punicaoId: vazia._id, guildId: '100000000000000879', alvoId: 'novo', versao: 0, campos: { conta: '1270101', tipo: 'ban', tempo: '3', avisos: '1', motivo: 'SAAV' }, staff
  });
  assert.equal(criado.ok, true);
  assert.deepEqual(criado.punicao.alvos.map(a => [a.contaId, a.cmd, a.tempo, a.avisos]), [['1270101', 'ban', 3, 1]]);
  assert.ok(criado.punicao.alvos[0]._id, 'o jogador novo ganha _id');

  // Corrigir: a punição esperando envio passa a ter um jogador por ID, com o motivo de cada um.
  const outra = await punicaoAceita('100000000000000879', []);
  const { atualizarPunicaoDoJogo } = require('../Handlers/corrigirHandler');
  const denuncia = { _id: outra.denunciaId, acusadoId: '1270101+360429', motivoAceite: '1270101 SAAV + 360429 RUSH' };
  assert.equal(await atualizarPunicaoDoJogo(null, denuncia), true);
  const salva = await m.PontePunicao.findById(outra._id).lean();
  assert.deepEqual(salva.alvos.map(a => [a.contaId, a.motivo]), [['1270101', 'SAAV'], ['360429', 'RUSH']]);
  assert.equal(salva.versao, 1);
  // Já enviada: o Corrigir não mexe.
  await m.PontePunicao.updateOne({ _id: outra._id }, { $set: { status: 'executando' } });
  assert.equal(await atualizarPunicaoDoJogo(null, { ...denuncia, acusadoId: '999' }), false);
});

test('Editar numa punição sem jogador abre o formulário "Adicionar o jogador" (com o ID da conta)', async () => {
  await guildGm('100000000000000880');
  const Config = require('../models/Config');
  await Config.create({ guildId: '100000000000000880', roles: { responsavel_admin: '200000000000000880' } });
  const vazia = await punicaoAceita('100000000000000880', []);
  const { handleEditarGm } = require('../Handlers/ponteGamemode');
  let modal = null;
  let resposta = null;
  await handleEditarGm({
    customId: `${discordGm().BOTAO_EDITAR}${vazia._id}`,
    guild: { id: '100000000000000880', members: { fetch: async () => null } },
    user: { id: '1' },
    member: { roles: { cache: new Map([['200000000000000880', {}]]) } },
    showModal: async (m2) => { modal = m2.toJSON(); },
    reply: async (r) => { resposta = r; }
  });
  assert.equal(resposta, null, `respondeu em vez de abrir o formulário: ${JSON.stringify(resposta)}`);
  assert.equal(modal.title, 'Adicionar o jogador');
  assert.deepEqual(modal.components.map(l => l.components[0].custom_id), ['conta', 'tipo', 'tempo', 'avisos', 'motivo']);
  assert.ok(modal.custom_id.endsWith(`:novo:${vazia.versao}`));
});

test('Adicionar o jogador: vários IDs com + viram um jogador cada, com o motivo de cada um', async () => {
  await guildGm('100000000000000881');
  const vazia = await punicaoAceita('100000000000000881', []);
  const r = await discordGm().editarAlvoGm({
    punicaoId: vazia._id, guildId: '100000000000000881', alvoId: 'novo', versao: 0,
    campos: { conta: '1270101 + 360429', tipo: 'ban', tempo: '3', avisos: '1', motivo: '1270101 CL + 360429 saav' }, staff: { id: '1', nome: 'R' }
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.punicao.alvos.map(a => [a.contaId, a.motivo, a.tempo]), [['1270101', 'CL', 3], ['360429', 'saav', 3]]);
});

test('/admin bloqueados: o dono bloqueia pelo ID; a pessoa não usa botões nem comandos; desbloquear libera', async () => {
  process.env.OWNER_DISCORD_ID = DONO;
  const ALVO = '300000000000000780';
  const AMIGO = '300000000000000781';
  const bloqueioBot = require('../services/bloqueioBot');
  const { registerInteractionEvents } = require('../Handlers/interactionEvents');
  // Interação falsa: só importa se o bot respondeu "bloqueado" ou seguiu para o handler.
  let aoInteragir;
  registerInteractionEvents({ on: (evento, fn) => { if (evento === 'interactionCreate') aoInteragir = fn; } }, { error: () => {}, warn: () => {} });
  const clicar = async (userId) => {
    const respostas = [];
    await aoInteragir({
      user: { id: userId }, customId: 'botao_que_nao_existe', isButton: () => true, isAutocomplete: () => false, isRepliable: () => true,
      isChatInputCommand: () => false, isModalSubmit: () => false, replied: false, deferred: false,
      reply: async (r) => respostas.push(r.content)
    });
    return respostas;
  };

  await comAdmin(async (pedir) => {
    const { csrf } = (await pedir('/csrf')).corpo;
    await pedir('/acessos', { metodo: 'POST', corpo: { userId: AMIGO }, csrf });
    const doAmigo = (await pedir('/csrf', { usuario: AMIGO })).corpo.csrf;
    assert.equal((await pedir('/bloqueios', { usuario: AMIGO })).status, 403, 'só o dono vê');
    assert.equal((await pedir('/bloqueios', { usuario: AMIGO, metodo: 'POST', corpo: { userId: ALVO }, csrf: doAmigo })).status, 403, 'só o dono bloqueia');
    assert.equal((await pedir('/bloqueios', { metodo: 'POST', corpo: { userId: 'abc' }, csrf })).status, 400);
    assert.match((await pedir('/bloqueios', { metodo: 'POST', corpo: { userId: DONO }, csrf })).corpo.erro, /dono/);

    assert.deepEqual(await clicar(ALVO), [], 'antes: segue para o bot');
    assert.equal((await pedir('/bloqueios', { metodo: 'POST', corpo: { userId: ALVO, motivo: 'abuso' }, csrf })).corpo.ok, true);
    assert.match((await pedir('/bloqueios', { metodo: 'POST', corpo: { userId: ALVO }, csrf })).corpo.erro, /já está bloqueada/);
    assert.deepEqual((await pedir('/bloqueios')).corpo.map(b => [b.userId, b.motivo]), [[ALVO, 'abuso']]);
    assert.equal(await bloqueioBot.estaBloqueado(ALVO), true);
    assert.equal(await bloqueioBot.estaBloqueado(DONO), false);
    assert.deepEqual(await clicar(ALVO), [bloqueioBot.AVISO_BLOQUEADO]);
    assert.ok(await m.PonteUso.exists({ acao: 'gm_config', 'detalhes.sub': 'bloqueio_adicionar', 'detalhes.userId': ALVO }));

    assert.equal((await pedir(`/bloqueios/${ALVO}/remover`, { metodo: 'POST', csrf })).corpo.ok, true);
    assert.equal(await bloqueioBot.estaBloqueado(ALVO), false);
    assert.deepEqual(await clicar(ALVO), []);
    await pedir(`/acessos/${AMIGO}/remover`, { metodo: 'POST', csrf });
  });
});

test('banir ou expulsar o dono do bot de um servidor bloqueia quem fez', async () => {
  process.env.OWNER_DISCORD_ID = DONO;
  const bloqueioBot = require('../services/bloqueioBot');
  const { AuditLogEvent } = require('discord.js');
  const guildCom = (registros) => ({
    id: '100000000000000990', name: 'BRP Teste', client: { user: { id: '900000000000000999' } },
    fetchAuditLogs: async ({ type }) => ({ entries: (registros[type] || []) })
  });
  const agora = Date.now();

  // Expulsou o dono: bloqueado, com o motivo.
  const kick = guildCom({ [AuditLogEvent.MemberKick]: [{ target: { id: DONO }, executor: { id: '300000000000000990', username: 'traira' }, createdTimestamp: agora }] });
  assert.equal(await bloqueioBot.bloquearQuemTirouODono(kick, DONO, 'kick', { esperaMs: 0 }), '300000000000000990');
  assert.equal(await bloqueioBot.estaBloqueado('300000000000000990'), true);
  assert.match((await bloqueioBot.listarBloqueios()).find(b => b.userId === '300000000000000990').motivo, /Expulsou o dono do bot do servidor BRP Teste/);

  // Baniu o dono: também.
  const ban = guildCom({ [AuditLogEvent.MemberBanAdd]: [{ target: { id: DONO }, executor: { id: '300000000000000991' }, createdTimestamp: agora }] });
  assert.equal(await bloqueioBot.bloquearQuemTirouODono(ban, DONO, 'ban', { esperaMs: 0 }), '300000000000000991');

  // Outra pessoa expulsa, o dono saiu sozinho (sem registro) ou o próprio bot fez: nada.
  assert.equal(await bloqueioBot.bloquearQuemTirouODono(kick, '300000000000000555', 'kick', { esperaMs: 0 }), null);
  assert.equal(await bloqueioBot.bloquearQuemTirouODono(guildCom({}), DONO, 'kick', { esperaMs: 0 }), null);
  const peloBot = guildCom({ [AuditLogEvent.MemberKick]: [{ target: { id: DONO }, executor: { id: '900000000000000999' }, createdTimestamp: agora }] });
  assert.equal(await bloqueioBot.bloquearQuemTirouODono(peloBot, DONO, 'kick', { esperaMs: 0 }), null);
  // Registro velho (outra expulsão): não conta.
  const velho = guildCom({ [AuditLogEvent.MemberKick]: [{ target: { id: DONO }, executor: { id: '300000000000000992' }, createdTimestamp: agora - 3600e3 }] });
  assert.equal(await bloqueioBot.bloquearQuemTirouODono(velho, DONO, 'kick', { esperaMs: 0 }), null);

  await bloqueioBot.desbloquear('300000000000000990');
  await bloqueioBot.desbloquear('300000000000000991');
});

test('ban com a conta já banida (JA_BANIDO) vira "Banimento aplicado"; as antigas paradas também', async () => {
  const { registrarResultado, fecharBansJaSetados } = require('../services/ponteSamp/pedidosGm');
  const guildId = '100000000000000995';
  const { conexao } = await guildGm(guildId);
  await comLogAdmin(guildId);
  const { client, enviadas } = discordComDm();
  const permanente = [{ contaId: '1270234', cmd: 'ban', tempo: 0, avisos: 0, motivo: 'MOD PROIBIDO', regra: 'MOD PROIBIDO' }];

  // Resposta nova: fecha como aplicada e manda o aviso de banimento aplicado.
  const nova = await punicaoAceita(guildId, permanente);
  await discordGm().enviarAoJogo({ punicaoId: nova._id, guildId, staff: staffA });
  const pedido = await m.PontePedidoGm.findOneAndUpdate({ punicaoId: nova._id }, { $set: { status: 'entregue', conexaoId: conexao._id, entregueEm: new Date() } }, { returnDocument: 'after' }).lean();
  const r = await registrarResultado({ client, conexao, pedidoId: String(pedido._id), dados: { status: 'recusada', codigo: 'JA_BANIDO', nome: 'QuelitaDelgado', organizacao: '', conta: 1270234 } });
  assert.equal(r.http, 200);
  const fechada = await m.PontePunicao.findById(nova._id).lean();
  assert.equal(fechada.status, 'aplicada');
  assert.equal(fechada.resultado[0].ok, true);
  await new Promise(resolve => setTimeout(resolve, 200)); // o aviso sai sem segurar a resposta
  const aviso = enviadas.map(e => e.embeds?.[0]?.toJSON?.()).find(e => e?.title?.includes('Banimento aplicado'));
  assert.ok(aviso, 'o Relatório de punições recebe "Banimento aplicado"');
  assert.match(aviso.description, /QuelitaDelgado/);

  // Antiga, parada em "já setado" (aceita, com o pedido recusado JA_BANIDO): fecha ao iniciar.
  enviadas.length = 0;
  const antiga = await punicaoAceita(guildId, permanente);
  await m.PontePedidoGm.create({
    punicaoId: antiga._id, alvoId: antiga.alvos[0]._id, rodada: 1, denunciaId: antiga.denunciaId, guildId, tipo: 'ban', conta: 1270234, nick: '', tempo: 0, avisos: 0,
    motivo: 'MOD PROIBIDO [DC]', aprovadoPor: 'Joao_Staff', teste: false, status: 'recusada', codigo: 'JA_BANIDO', conexaoId: conexao._id, respondidoEm: new Date(),
    resultado: { nome: 'QuelitaDelgado', organizacao: '', conta: 1270234 }
  });
  // Temporária recusada JA_BANIDO: também fecha (a conta já está banida).
  const temporaria = await punicaoAceita(guildId, [{ contaId: '5', cmd: 'ban', tempo: 3, avisos: 1, motivo: 'SAAV', regra: 'SAAV' }]);
  await m.PontePedidoGm.create({
    punicaoId: temporaria._id, alvoId: temporaria.alvos[0]._id, rodada: 1, denunciaId: temporaria.denunciaId, guildId, tipo: 'ban', conta: 5, nick: '', tempo: 3, avisos: 1,
    motivo: 'SAAV [DC]', aprovadoPor: 'Joao_Staff', teste: false, status: 'recusada', codigo: 'JA_BANIDO', conexaoId: conexao._id, respondidoEm: new Date()
  });
  assert.ok(await fecharBansJaSetados(client) >= 1);
  assert.equal((await m.PontePunicao.findById(antiga._id).lean()).status, 'aplicada');
  assert.equal((await m.PontePunicao.findById(temporaria._id).lean()).status, 'aplicada');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.ok(enviadas.some(e => e.embeds?.[0]?.toJSON?.().title?.includes('Banimento aplicado')));
  assert.equal(await fecharBansJaSetados(client), 0, 'rodar de novo não muda nada');
});

test('/admin esperando envio: lista o que está parado e por quê; o dono cancela', async () => {
  process.env.OWNER_DISCORD_ID = DONO;
  const guildId = '100000000000000996';
  await guildGm(guildId);
  const nunca = await punicaoAceita(guildId);
  await punicaoAceita(guildId, [{ contaId: '7', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'inventado', regra: '' }]);
  await comAdmin(async (pedir) => {
    assert.equal((await pedir(`/esperando?guildId=${guildId}`, { usuario: '123' })).status, 404, 'outra pessoa não descobre a rota');
    const lista = (await pedir(`/esperando?guildId=${guildId}`)).corpo;
    assert.deepEqual(lista.map(p => p.motivo), ['nunca foi enviada', 'motivo fora da tabela. Edite o alvo antes de enviar.']);
    assert.equal(lista[0].semEmbed, true);
    const { csrf } = (await pedir('/csrf')).corpo;
    assert.equal((await pedir(`/esperando/${nunca._id}/cancelar`, { metodo: 'POST', csrf })).corpo.ok, true);
    assert.equal((await m.PontePunicao.findById(nunca._id).lean()).status, 'cancelada');
    assert.equal((await pedir(`/esperando?guildId=${guildId}`)).corpo.length, 1);
  });
});

test('motivo parecido: o embed mostra "Usar X e enviar" e o botão troca o motivo e envia', async () => {
  const gm = require('../services/ponteSamp/discordGm');
  const guildId = '100000000000000993';
  await guildGm(guildId);
  const punicao = await punicaoAceita(guildId, [{ contaId: '41', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'saaav', regra: '', sugestao: 'SAAV' }]);
  const mensagem = gm.montarMensagemGm(await m.PontePunicao.findById(punicao._id).lean(), [], null);
  const botoes = mensagem.components.flatMap(l => l.toJSON().components);
  assert.ok(botoes.some(b => b.custom_id === gm.BOTAO_USAR_SUGESTAO + punicao._id && b.label === 'Usar SAAV e enviar'));

  const r = await gm.usarSugestaoEEnviar({ punicaoId: punicao._id, guildId, staff: { id: DONO, nome: 'Dono' } });
  assert.equal(r.ok, true);
  assert.equal(r.trocados, 1);
  const depois = await m.PontePunicao.findById(punicao._id).lean();
  assert.equal(depois.status, 'executando');
  assert.equal(depois.alvos[0].motivo, 'SAAV');
  assert.ok(depois.alvos[0].regra);
  assert.match((await gm.usarSugestaoEEnviar({ punicaoId: punicao._id, guildId, staff: { id: DONO, nome: 'Dono' } })).erro, /não está mais esperando/);
});

test('tabela de motivos salva: a punição parada pelo motivo é corrigida e vai sozinha para o jogo', async () => {
  const motivos = require('../services/ponteSamp/motivos');
  const { reclassificarFila } = require('../services/ponteSamp/aceite');
  const guildId = '100000000000000994';
  await guildGm(guildId);
  const parada = await punicaoAceita(guildId, [{ contaId: '31', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'abuso de ferramenta', regra: '' }]);
  const outra = await punicaoAceita(guildId, [{ contaId: '32', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'outra coisa', regra: '' }]);
  const { tabela } = await motivos.obterTabela();
  const lista = [...tabela.map(t => ({ nome: t.nome, sinonimos: t.sinonimos.filter(x => x !== t.nome), cmd: t.cmd, tempo: t.tempo, avisos: t.avisos, texto: t.texto })),
    { nome: 'ABUSO DE FERRAMENTA', cmd: 'ban', tempo: 2, avisos: 1 }];
  const salvo = await motivos.salvarTabela(lista, 'teste');
  try {
    const lista2 = await m.PontePunicao.find({ _id: { $in: [parada._id, outra._id] } }).sort({ criadoEm: 1 }).lean();
    const fila = await reclassificarFila({ tabela: salvo.tabela, lista: lista2, enviarComo: { id: DONO, nome: 'Dono (motivos)' } });
    assert.deepEqual(fila.enviadas, [String(parada._id)]);
    const depois = await m.PontePunicao.findById(parada._id).lean();
    assert.equal(depois.status, 'executando');
    assert.equal(depois.alvos[0].tempo, 2, 'tempo da tabela');
    assert.equal(await m.PontePedidoGm.countDocuments({ punicaoId: parada._id, status: 'aprovado' }), 1);
    assert.equal((await m.PontePunicao.findById(outra._id).lean()).status, 'aceita', 'motivo ainda fora da tabela continua esperando');
  } finally {
    await motivos.salvarTabela([], 'teste');
  }
});

test('Cadastrar motivo: botão no embed com motivo fora da tabela; cadastrar libera e envia a punição', async () => {
  const gm = require('../services/ponteSamp/discordGm');
  const motivos = require('../services/ponteSamp/motivos');
  const { reclassificarFila } = require('../services/ponteSamp/aceite');
  const guildId = '100000000000000996';
  await guildGm(guildId);
  const parada = await punicaoAceita(guildId, [{ contaId: '33', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'quebra de negociação', regra: '' }]);
  const botoes = gm.montarMensagemGm(await m.PontePunicao.findById(parada._id).lean(), [], null).components.flatMap(l => l.toJSON().components);
  assert.ok(botoes.some(b => b.custom_id === gm.BOTAO_CADASTRAR_MOTIVO + parada._id));
  // Sem motivo escrito (ex.: ID fora dos acusados): não tem o que cadastrar.
  const semMotivo = await punicaoAceita(guildId, [{ contaId: '34', cmd: 'ban', tempo: 1, avisos: 1, motivo: '', regra: '' }]);
  const botoes2 = gm.montarMensagemGm({ ...(await m.PontePunicao.findById(semMotivo._id).lean()), alertaAceite: 'O motivo cita 678' }, [], null);
  assert.ok(!botoes2.components.flatMap(l => l.toJSON().components).some(b => b.custom_id.startsWith(gm.BOTAO_CADASTRAR_MOTIVO)));
  assert.match(botoes2.embeds[0].data.description, /O motivo cita 678/);
  try {
    assert.match((await motivos.cadastrarMotivo({ nome: 'X1', tipo: 'pular', tempo: 1, autor: 't' })).erro, /ban, cadeia ou neutro/);
    assert.match((await motivos.cadastrarMotivo({ nome: 'DM', tipo: 'ban', tempo: 1, autor: 't' })).erro, /já está na tabela/);
    const r = await motivos.cadastrarMotivo({ nome: 'quebra de negociação', sinonimos: ['QRN'], tipo: 'ban', tempo: '4', avisos: '1', autor: 't' });
    assert.equal(r.item.nome, 'QUEBRA DE NEGOCIACAO');
    assert.deepEqual([r.item.tempo, r.item.avisos, r.item.sinonimos], [4, 1, ['QUEBRA DE NEGOCIACAO', 'QRN']]);
    assert.ok(r.tabela.some(t => t.nome === 'DM'), 'o resto da tabela continua');
    const fila = await reclassificarFila({ tabela: r.tabela, lista: [await m.PontePunicao.findById(parada._id).lean()], enviarComo: { id: DONO, nome: 'Dono (motivos)' } });
    assert.deepEqual(fila.enviadas, [String(parada._id)]);
    assert.equal((await m.PontePunicao.findById(parada._id).lean()).alvos[0].tempo, 4);
  } finally {
    await motivos.salvarTabela([], 'teste');
  }
});

test('/admin esperando envio: o dono corrige o motivo e envia ao jogo pelo painel', async () => {
  process.env.OWNER_DISCORD_ID = DONO;
  const guildId = '100000000000000995';
  await guildGm(guildId);
  const errada = await punicaoAceita(guildId, [{ contaId: '8', cmd: 'ban', tempo: 1, avisos: 1, motivo: 'saaav', regra: '' }]);
  const vazia = await punicaoAceita(guildId, []);
  await comAdmin(async (pedir) => {
    assert.equal((await pedir(`/esperando/${errada._id}/editar`, { usuario: '123' })).status, 404, 'só o dono');
    const dados = (await pedir(`/esperando/${errada._id}/editar`)).corpo;
    assert.equal(dados.alvos.length, 1);
    assert.match(dados.alvos[0].problema, /fora da tabela/);
    assert.ok(dados.tabela.some(t => t.nome === 'SAAV'), 'manda a tabela para escolher');
    const { csrf } = (await pedir('/csrf')).corpo;

    // Enviar com o motivo errado: recusa, a punição continua esperando.
    assert.equal((await pedir(`/esperando/${errada._id}/enviar`, { metodo: 'POST', csrf })).status, 409);
    // Versão velha: recusa (alguém mexeu antes).
    const velha = await pedir(`/esperando/${errada._id}/alvo/${dados.alvos[0].id}`, { metodo: 'POST', csrf, corpo: { versao: dados.versao - 1, tipo: 'ban', tempo: '3', avisos: '1', motivo: 'SAAV' } });
    assert.equal(velha.status, 409);
    const salvo = await pedir(`/esperando/${errada._id}/alvo/${dados.alvos[0].id}`, { metodo: 'POST', csrf, corpo: { versao: dados.versao, tipo: 'ban', tempo: '3', avisos: '1', motivo: 'SAAV' } });
    assert.equal(salvo.corpo.ok, true);
    assert.equal(salvo.corpo.aviso, '');
    assert.equal((await m.PontePunicao.findById(errada._id).lean()).alvos[0].motivo, 'SAAV');

    const enviada = await pedir(`/esperando/${errada._id}/enviar`, { metodo: 'POST', csrf });
    assert.equal(enviada.corpo.ok, true);
    assert.equal(enviada.corpo.pedidos, 1);
    assert.equal((await m.PontePunicao.findById(errada._id).lean()).status, 'executando');
    assert.equal(await m.PontePedidoGm.countDocuments({ punicaoId: errada._id, status: 'aprovado' }), 1);
    assert.equal((await pedir(`/esperando/${errada._id}/enviar`, { metodo: 'POST', csrf })).status, 409, 'não envia duas vezes');

    // Sem jogador: o painel adiciona pelo ID da conta.
    const semJogador = (await pedir(`/esperando/${vazia._id}/editar`)).corpo;
    assert.equal(semJogador.alvos[0].id, 'novo');
    const adicionado = await pedir(`/esperando/${vazia._id}/alvo/novo`, { metodo: 'POST', csrf, corpo: { versao: semJogador.versao, conta: '91+92', tipo: 'ban', tempo: '3', avisos: '1', motivo: 'SAAV' } });
    assert.equal(adicionado.corpo.ok, true);
    assert.deepEqual((await m.PontePunicao.findById(vazia._id).lean()).alvos.map(a => a.contaId), ['91', '92']);
  });
});

test('IDs com espaço ou parênteses viram jogadores; punição sem jogador é refeita; "Sem ir ao jogo" fecha sem gamemode', async () => {
  const { separarContas } = require('../services/ponteSamp/validacao');
  assert.deepEqual(separarContas('(8285 708579 1154255)'), ['8285', '708579', '1154255']);
  assert.deepEqual(separarContas('1270101 CL + 360429 saav'), ['1270101', '360429'], 'palavra do motivo não vira jogador');
  assert.deepEqual(separarContas('Fulano_Tal, 1234 e 99'), ['Fulano_Tal', '1234', '99']);

  const Denuncia = require('../models/Denuncia');
  const { refazerSemJogador } = require('../services/ponteSamp/aceite');
  const guildId = '100000000000000997';
  await guildGm(guildId);
  const semJogador = await punicaoAceita(guildId, []);
  await Denuncia.collection.insertOne({ _id: semJogador.denunciaId, guildId, acusadoId: '(8285 708579 1154255)', motivoAceite: 'SAAV' });
  assert.ok(await refazerSemJogador(null) >= 1);
  const refeita = await m.PontePunicao.findById(semJogador._id).lean();
  assert.deepEqual(refeita.alvos.map(a => [a.contaId, a.cmd, a.tempo]), [['8285', 'ban', 3], ['708579', 'ban', 3], ['1154255', 'ban', 3]]);
  assert.equal((await Denuncia.findById(semJogador.denunciaId).lean()).acusadoId, '8285+708579+1154255');

  // Sem ir ao jogo: fica aplicada (manual), sem pedido para a gamemode, e o embed diz isso sem botões.
  const r = await discordGm().aceitarSemJogo({ punicaoId: refeita._id, guildId, staff: staffA });
  assert.equal(r.ok, true);
  const fechada = await m.PontePunicao.findById(refeita._id).lean();
  assert.equal(fechada.status, 'aplicada');
  assert.equal(await m.PontePedidoGm.countDocuments({ punicaoId: refeita._id }), 0);
  const msg = discordGm().montarMensagemGm(fechada, [], {});
  assert.equal(msg.embeds[0].toJSON().title, '✅ Aceita sem ir ao jogo');
  assert.deepEqual(msg.components, []);
  assert.match((await discordGm().aceitarSemJogo({ punicaoId: refeita._id, guildId, staff: staffA })).erro, /não está mais esperando/);
});

test('"Enviar ao jogo" numa punição sem jogador remonta pelo ID do aceite e envia; sem ID legível, diz para usar o Editar', async () => {
  const Denuncia = require('../models/Denuncia');
  const guildId = '100000000000000998';
  await guildGm(guildId);
  const semJogador = await punicaoAceita(guildId, []);
  await Denuncia.collection.insertOne({ _id: semJogador.denunciaId, guildId, acusadoId: '(8285 708579)', motivoAceite: 'SAAV' });
  const r = await discordGm().enviarAoJogo({ punicaoId: semJogador._id, guildId, staff: staffA });
  assert.equal(r.ok, true);
  assert.equal(r.pedidos, 2);

  const ilegivel = await punicaoAceita(guildId, []);
  await Denuncia.collection.insertOne({ _id: ilegivel.denunciaId, guildId, acusadoId: 'não lembro o número', motivoAceite: 'SAAV' });
  assert.match((await discordGm().enviarAoJogo({ punicaoId: ilegivel._id, guildId, staff: staffA })).erro, /Editar/);
});

test('/admin limpar fila: todas as esperando envio saem sem ir ao jogo (simulada fica simulada) e mandam o aviso de aplicada', async () => {
  process.env.OWNER_DISCORD_ID = DONO;
  const guildId = '100000000000000999';
  await guildGm(guildId);
  const a = await punicaoAceita(guildId);
  const b = await punicaoAceita(guildId);
  await m.PontePedidoGm.create({ punicaoId: b._id, alvoId: b.alvos[0]._id, rodada: 1, denunciaId: b.denunciaId, guildId, tipo: 'ban', conta: 472860, tempo: 5, avisos: 1, motivo: 'DM [DC]', aprovadoPor: 'x', teste: true, status: 'simulada', codigo: 'SIMULADA' });
  await comAdmin(async (pedir) => {
    const { csrf } = (await pedir('/csrf')).corpo;
    assert.equal((await pedir('/esperando/limpar', { metodo: 'POST', corpo: { guildId: 'x' }, csrf })).status, 400);
    assert.equal((await pedir('/esperando/limpar', { metodo: 'POST', corpo: { guildId }, csrf })).corpo.tiradas, 2);
  });
  const [pa, pb] = await Promise.all([m.PontePunicao.findById(a._id).lean(), m.PontePunicao.findById(b._id).lean()]);
  assert.deepEqual([pa.status, pb.status], ['aplicada', 'aplicada']);
  assert.deepEqual([pa.resultado[0].resposta, pb.resultado[0].resposta], ['', 'SIMULADA']);
  assert.equal(await m.PontePunicao.countDocuments({ guildId, status: 'aceita' }), 0);

  // O aviso de aplicada: simulada sai cinza, marcada; "sem ir ao jogo" no rodapé.
  const { avisarAplicadas } = require('../services/ponteSamp/avisoOrganizacao');
  await comLogAdmin(guildId);
  const { client, enviadas } = discordComDm();
  await avisarAplicadas(client, pb, pb.resultado, pb.aplicadaPor.nomePc);
  const embed = enviadas[0].embeds[0].toJSON();
  assert.match(embed.title, /🧪 .*\(simulada\)/);
  assert.match(embed.description, /só simulou/);
  assert.match(embed.footer.text, /sem ir ao jogo/);
});

test('motivo fora da tabela: sugere o mais parecido no aceite, no embed e no Editar', async () => {
  const { sugerirMotivo } = require('../services/ponteSamp/validacao');
  assert.equal(sugerirMotivo('Saaav')?.nome, 'SAAV');
  assert.equal(sugerirMotivo('money farn')?.nome, 'MONEY FARM');
  assert.equal(sugerirMotivo('kso'), null, 'sigla curta só vale exata');
  assert.equal(sugerirMotivo('matou sem motivo'), null);

  const guildId = '100000000000000990';
  await guildGm(guildId);
  const { registrarAceite } = require('../services/ponteSamp/aceite');
  const { punicao } = await registrarAceite({ client: null, denuncia: { _id: new mongoose.Types.ObjectId(), guildId, acusadoId: '1270101', motivoAceite: 'rusch' }, origem: 'canal_staff', staff: staffA });
  assert.deepEqual([punicao.alvos[0].regra, punicao.alvos[0].sugestao], ['', 'RUSH']);
  assert.match(textoDoEmbed(discordGm().montarMensagemGm(punicao, [], {})), /Você quis dizer \*\*RUSH\*\*/);
  assert.match((await discordGm().enviarAoJogo({ punicaoId: punicao._id, guildId, staff: staffA })).erro, /parecido com RUSH/);
});

test('resultado repetido da gamemode (o primeiro foi gravado sem o OK chegar) fecha a punição e registra a aplicada', async () => {
  const { conexao, segredo } = await guildGm('100000000000000991');
  const { punicao, pedidos } = await punicaoComPedidos('100000000000000991', 1);
  await chamar(conexao, segredo, '/pedidos');
  // Simula a primeira resposta gravada no pedido, mas sem o resto (o banco caiu no meio).
  await m.PontePedidoGm.updateOne({ _id: pedidos[0]._id }, { $set: { status: 'aplicada', codigo: 'OK', respondidoEm: new Date() } });
  assert.equal((await m.PontePunicao.findById(punicao._id).lean()).status, 'executando');
  const r = await chamar(conexao, segredo, `/resultados/${pedidos[0]._id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK') });
  assert.equal(r.status, 200);
  const fechada = await m.PontePunicao.findById(punicao._id).lean();
  assert.equal(fechada.status, 'aplicada');
  assert.equal(fechada.resultado.filter(x => x.ok).length, 1);
  // De novo: não duplica.
  await chamar(conexao, segredo, `/resultados/${pedidos[0]._id}`, { metodo: 'POST', corpo: resultado('aplicada', 'OK') });
  assert.equal((await m.PontePunicao.findById(punicao._id).lean()).resultado.length, 1);
});

test('pausa longa: PAUSADO por mais de 15 min avisa uma vez no Log Admin; a próxima resposta normal avisa que voltou', async () => {
  const { registrarRespostaDaGamemode, conferirPausas, PAUSA_LONGA_MS, limparPausas } = require('../jobs/alertaGamemode');
  limparPausas();
  const conexao = { _id: 'cx-pausa', guildId: '100000000000000992', nome: 'BRP teste' };
  const agora = Date.now();
  registrarRespostaDaGamemode(conexao, 'PAUSADO', agora);
  registrarRespostaDaGamemode(conexao, 'PAUSADO', agora + 60000);
  assert.deepEqual(await conferirPausas(null, agora + 5 * 60000), { pausadas: 0, voltaram: 0 }, 'pausa curta: nada');
  assert.deepEqual(await conferirPausas(null, agora + PAUSA_LONGA_MS), { pausadas: 1, voltaram: 0 });
  assert.deepEqual(await conferirPausas(null, agora + PAUSA_LONGA_MS + 60000), { pausadas: 0, voltaram: 0 }, 'avisa uma vez');
  registrarRespostaDaGamemode(conexao, 'OK', agora + PAUSA_LONGA_MS + 120000);
  assert.deepEqual(await conferirPausas(null, agora + PAUSA_LONGA_MS + 180000), { pausadas: 0, voltaram: 1 });
  // Pausa curta que acaba: some sem aviso nenhum.
  registrarRespostaDaGamemode(conexao, 'PAUSADO', agora);
  registrarRespostaDaGamemode(conexao, 'OK', agora + 60000);
  assert.deepEqual(await conferirPausas(null, agora + PAUSA_LONGA_MS * 2), { pausadas: 0, voltaram: 0 });
});

test('aviso de gamemode offline: logo depois de o bot ligar, espera as gamemodes se reconectarem', async () => {
  const { conferirGamemodes, OFFLINE_MS, definirInicioDoBot } = require('../jobs/alertaGamemode');
  const guildId = '100000000000000876';
  const { conexao } = await guildGm(guildId);
  const agora = Date.now();
  // O bot ficou 71 min fora: a gamemode também ficou sem buscar nesse tempo.
  await m.PonteConexaoGm.updateOne({ _id: conexao._id }, { $set: { ultimoContatoEm: new Date(agora - 71 * 60e3) } });
  const client = { guilds: { cache: new Map() }, channels: { fetch: async () => null } };
  definirInicioDoBot(agora - 60e3);
  await conferirGamemodes(client, agora);
  assert.equal((await m.PonteConexaoGm.findById(conexao._id).lean()).alertaOfflineEm, null, 'recém-ligado: sem aviso');
  await conferirGamemodes(client, agora + OFFLINE_MS);
  assert.ok((await m.PonteConexaoGm.findById(conexao._id).lean()).alertaOfflineEm, 'passados 5 min e ainda sem buscar: avisa');
  definirInicioDoBot(0);
});

test('/admin bans aplicados: motivo certo, ban anterior do bot na conta e CSV', async () => {
  process.env.OWNER_DISCORD_ID = DONO;
  const guildId = '100000000000000875';
  const pedido = (conta, motivo, horasAtras, extra = {}) => m.PontePedidoGm.create({
    punicaoId: new mongoose.Types.ObjectId(), alvoId: new mongoose.Types.ObjectId(), rodada: 1, denunciaId: new mongoose.Types.ObjectId(), guildId,
    tipo: 'ban', conta, tempo: 3, avisos: 1, motivo: `${motivo} [DC]`, aprovadoPor: 'Staff', teste: false, status: 'aplicada', codigo: 'OK',
    respondidoEm: new Date(Date.now() - horasAtras * 3600e3), resultado: { nome: 'Fulano' }, ...extra
  });
  await pedido(77001, 'RUSH', 100);
  await pedido(77001, 'KOS + CL', 2);
  await pedido(77002, 'SAAV', 3);
  await pedido(77003, 'RDM', 1, { teste: true });
  await comAdmin(async (pedir) => {
    const todos = (await pedir(`/gamemode/bans?guildId=${guildId}`)).corpo;
    assert.equal(todos.total, 2, 'só as últimas 24 h e sem as de teste');
    const somado = todos.bans.find(b => b.conta === 77001);
    assert.equal(somado.motivo, 'KOS + CL');
    assert.equal(somado.motivoAnterior, 'RUSH');
    assert.equal((await pedir(`/gamemode/bans?guildId=${guildId}&soSomados=1`)).corpo.total, 1);
    assert.equal((await pedir(`/gamemode/bans?guildId=${guildId}&horas=200`)).corpo.total, 3, 'janela maior pega o ban antigo');
  });
  // CSV: o pedir() do teste lê JSON; aqui busca o texto direto.
  const { criarAdmin } = require('../site/ponte/admin');
  const app = express();
  app.use((req, res, next) => { req.usuario = { id: DONO, nome: 'Dono' }; req.sid = 'sid'; next(); });
  app.use('/admin', criarAdmin({ client: null, config: { segredo: 'z'.repeat(40) }, log: null }));
  const servidor = app.listen(0);
  try {
    const r = await fetch(`http://127.0.0.1:${servidor.address().port}/admin/api/gamemode/bans?guildId=${guildId}&formato=csv`);
    const texto = await r.text();
    assert.match(r.headers.get('content-type'), /text\/csv/);
    assert.match(texto, /"motivo_certo"/);
    assert.match(texto, /"77001";"Fulano";"3";"1";"KOS \+ CL";"RUSH"/);
  } finally {
    servidor.close();
  }
});

// Troca de motivo do ban: conta com ban do bot ainda valendo é desbanida e banida de novo
// com o total de dias e o motivo novo (a gamemode somaria e manteria o motivo antigo).
async function banAplicado(guildId, conta, motivo, tempo, diasAtras) {
  return m.PontePedidoGm.create({
    punicaoId: new mongoose.Types.ObjectId(), alvoId: new mongoose.Types.ObjectId(), rodada: 1, denunciaId: new mongoose.Types.ObjectId(), guildId,
    tipo: 'ban', conta, tempo, avisos: 1, motivo: `${motivo} [DC]`, aprovadoPor: 'Staff', teste: false, status: 'aplicada', codigo: 'OK',
    respondidoEm: new Date(Date.now() - diasAtras * 864e5), criadoEm: new Date(Date.now() - diasAtras * 864e5)
  });
}

async function responder(conexao, pedido, status, codigo) {
  const { registrarResultado } = require('../services/ponteSamp/pedidosGm');
  await m.PontePedidoGm.updateOne({ _id: pedido._id }, { $set: { status: 'entregue', conexaoId: conexao._id, entregueEm: new Date() } });
  return registrarResultado({ conexao, pedidoId: String(pedido._id), dados: { status, codigo, nome: 'Fulano', organizacao: '', conta: pedido.conta } });
}

test('troca de motivo: ban ativo do bot pelo histórico (soma, desban zera, permanente)', async () => {
  const { banAtivoDoBot } = require('../services/ponteSamp/trocaDeBan');
  const guildId = '100000000000000870';
  assert.equal(await banAtivoDoBot({ guildId, conta: 88001 }), null, 'sem histórico');
  await banAplicado(guildId, 88001, 'RUSH', 5, 1);
  assert.equal((await banAtivoDoBot({ guildId, conta: 88001 })).restanteDias, 4);
  await banAplicado(guildId, 88001, 'RDM', 3, 0.5);
  assert.equal((await banAtivoDoBot({ guildId, conta: 88001 })).restanteDias, 7, 'segundo ban soma');
  assert.equal(await banAtivoDoBot({ guildId: '100000000000000871', conta: 88001 }), null, 'outro servidor, outra conta');
  await banAplicado(guildId, 88002, 'RUSH', 3, 10);
  assert.equal(await banAtivoDoBot({ guildId, conta: 88002 }), null, 'ban que já acabou');
  await banAplicado(guildId, 88003, 'MOD', 0, 2);
  assert.equal((await banAtivoDoBot({ guildId, conta: 88003 })).permanente, true);
});

test('troca de motivo: enviar ao jogo desbane, espera e bane com o total e o motivo novo; desban falhou, sai somando', async () => {
  const gm = require('../services/ponteSamp/discordGm');
  const guildId = '100000000000000869';
  const { conexao } = await guildGm(guildId);
  await m.PonteServidor.updateOne({ guildId }, { $set: { 'gm.modoTeste': false } });
  await banAplicado(guildId, 88010, 'RUSH', 5, 1);
  const punicao = await punicaoAceita(guildId, [{ contaId: '88010', cmd: 'ban', tempo: 3, avisos: 1, motivo: 'KOS + CL', regra: 'KOS' }]);
  assert.equal((await gm.enviarAoJogo({ punicaoId: punicao._id, guildId, staff: { id: DONO, nome: 'Dono' } })).ok, true);

  const desban = await m.PontePedidoGm.findOne({ guildId, conta: 88010, tipo: 'desbanir', troca: true }).lean();
  const ban = await m.PontePedidoGm.findOne({ punicaoId: punicao._id }).lean();
  assert.equal(desban.status, 'aprovado');
  assert.equal(desban.avisos, 0, 'o desban não tira avisos');
  assert.deepEqual([ban.status, ban.tempo, ban.somar, ban.motivo], ['aguardando', 7, false, 'RUSH + KOS + CL [DC]'], 'ban espera, com 4 + 3 dias, sem somar, motivo antes + novo');
  assert.equal(ban.motivoAnterior, 'RUSH [DC]');

  // A gamemode só recebe o desban (o ban ainda espera).
  const { entregarPedidos } = require('../services/ponteSamp/pedidosGm');
  await m.PontePedidoGm.updateOne({ _id: desban._id }, { $set: { status: 'aprovado' } });
  await responder(conexao, desban, 'aplicada', 'OK');
  assert.equal((await m.PontePedidoGm.findById(ban._id).lean()).status, 'aprovado', 'desbanido: o ban sai');
  assert.ok(entregarPedidos);

  // Outra conta: desban recusado por outro motivo → o ban sai do jeito antigo (só os dias novos, somando).
  await banAplicado(guildId, 88011, 'RUSH', 5, 1);
  const outra = await punicaoAceita(guildId, [{ contaId: '88011', cmd: 'ban', tempo: 3, avisos: 1, motivo: 'KOS', regra: 'KOS' }]);
  await gm.enviarAoJogo({ punicaoId: outra._id, guildId, staff: { id: DONO, nome: 'Dono' } });
  const desban2 = await m.PontePedidoGm.findOne({ guildId, conta: 88011, tipo: 'desbanir', troca: true }).lean();
  await responder(conexao, desban2, 'recusada', 'RECUSADO');
  const ban2 = await m.PontePedidoGm.findOne({ punicaoId: outra._id }).lean();
  assert.deepEqual([ban2.status, ban2.tempo, ban2.somar, ban2.motivo, ban2.motivoAnterior], ['aprovado', 3, true, 'KOS [DC]', '']);
});

test('troca de motivo: junta o motivo anterior com o novo, sem repetir, até 60 letras', () => {
  const { juntarMotivos } = require('../services/ponteSamp/trocaDeBan');
  assert.equal(juntarMotivos('RUSH [DC]', 'KOS + CL [DC]'), 'RUSH + KOS + CL [DC]');
  assert.equal(juntarMotivos('KOS [DC]', 'KOS + CL [DC]'), 'KOS + CL [DC]', 'não repete');
  assert.equal(juntarMotivos('', 'MOD [DC]'), 'MOD [DC]');
  const longo = juntarMotivos('AAAAAAAAAA + BBBBBBBBBB + CCCCCCCCCC + DDDDDDDDDD [DC]', 'KOS + CL [DC]');
  assert.ok(longo.length <= 60);
  assert.equal(longo, 'BBBBBBBBBB + CCCCCCCCCC + DDDDDDDDDD + KOS + CL [DC]', 'saem primeiro as partes mais antigas');
});

test('troca de motivo: ban novo permanente sobre ban de dias do bot desbane e bane permanente; conta já permanente não troca', async () => {
  const gm = require('../services/ponteSamp/discordGm');
  const guildId = '100000000000000866';
  const { conexao } = await guildGm(guildId);
  await m.PonteServidor.updateOne({ guildId }, { $set: { 'gm.modoTeste': false } });
  await banAplicado(guildId, 88040, 'RUSH', 5, 1);
  const punicao = await punicaoAceita(guildId, [{ contaId: '88040', cmd: 'ban', tempo: 0, avisos: 0, motivo: 'HACK', regra: 'HACK' }]);
  assert.equal((await gm.enviarAoJogo({ punicaoId: punicao._id, guildId, staff: { id: DONO, nome: 'Dono' } })).ok, true);
  const desban = await m.PontePedidoGm.findOne({ guildId, conta: 88040, tipo: 'desbanir', troca: true }).lean();
  const ban = await m.PontePedidoGm.findOne({ punicaoId: punicao._id }).lean();
  assert.ok(desban, 'desbane antes');
  assert.deepEqual([ban.status, ban.tempo, ban.somar, ban.motivo, ban.motivoAnterior], ['aguardando', 0, false, 'RUSH + HACK [DC]', 'RUSH [DC]']);
  await responder(conexao, desban, 'aplicada', 'OK');
  assert.deepEqual([(await m.PontePedidoGm.findById(ban._id).lean()).status, (await m.PontePedidoGm.findById(ban._id).lean()).tempo], ['aprovado', 0]);

  // Conta que já tem permanente do bot: não troca (o novo vai como antes).
  await banAplicado(guildId, 88041, 'MOD', 0, 2);
  const outra = await punicaoAceita(guildId, [{ contaId: '88041', cmd: 'ban', tempo: 0, avisos: 0, motivo: 'HACK', regra: 'HACK' }]);
  await gm.enviarAoJogo({ punicaoId: outra._id, guildId, staff: { id: DONO, nome: 'Dono' } });
  assert.equal(await m.PontePedidoGm.countDocuments({ guildId, conta: 88041, tipo: 'desbanir' }), 0);
  const ban2 = await m.PontePedidoGm.findOne({ punicaoId: outra._id }).lean();
  assert.deepEqual([ban2.status, ban2.troca, ban2.motivo], ['aprovado', false, 'HACK [DC]']);
});

test('troca de motivo: cancelar antes da gamemode buscar cancela o desban junto', async () => {
  const gm = require('../services/ponteSamp/discordGm');
  const guildId = '100000000000000868';
  await guildGm(guildId);
  await m.PonteServidor.updateOne({ guildId }, { $set: { 'gm.modoTeste': false } });
  await banAplicado(guildId, 88020, 'RUSH', 5, 1);
  const punicao = await punicaoAceita(guildId, [{ contaId: '88020', cmd: 'ban', tempo: 3, avisos: 1, motivo: 'KOS', regra: 'KOS' }]);
  await gm.enviarAoJogo({ punicaoId: punicao._id, guildId, staff: { id: DONO, nome: 'Dono' } });
  await gm.cancelarGm({ punicaoId: punicao._id, guildId, staff: { id: DONO, nome: 'Dono' } });
  const desban = await m.PontePedidoGm.findOne({ guildId, conta: 88020, tipo: 'desbanir', troca: true }).lean();
  assert.equal(desban.status, 'cancelado', 'não desbane sem banir de novo');
  assert.equal((await m.PontePedidoGm.findOne({ punicaoId: punicao._id }).lean()).status, 'cancelado');
});

test('troca de motivo: corrigir pelo painel um ban somado com o motivo antigo', async () => {
  const { corrigirBanSomado, liberarEsperasVencidas } = require('../services/ponteSamp/trocaDeBan');
  const guildId = '100000000000000867';
  await banAplicado(guildId, 88030, 'RUSH', 5, 2);
  const somado = await banAplicado(guildId, 88030, 'KOS + CL', 4, 1);
  const r = await corrigirBanSomado({ pedidoId: somado._id, staffNome: 'Dono' });
  assert.equal(r.ok, true);
  assert.equal(r.dias, 7, 'faltavam 3 do primeiro (5 - 2) + 4 do somado');
  const novo = await m.PontePedidoGm.findOne({ guildId, conta: 88030, correcao: true }).lean();
  assert.deepEqual([novo.status, novo.tempo, novo.avisos, novo.somar, novo.motivo, novo.motivoAnterior], ['aguardando', 7, 0, false, 'RUSH + KOS + CL [DC]', 'RUSH [DC]']);
  assert.match((await corrigirBanSomado({ pedidoId: somado._id, staffNome: 'Dono' })).erro, /já foi corrigido/);
  // Desban da correção que nunca respondeu (15 min): a correção é cancelada, nada muda no jogo.
  await m.PontePedidoGm.updateOne({ _id: novo.esperaPedidoId }, { $set: { status: 'incerto' } });
  await liberarEsperasVencidas();
  assert.equal((await m.PontePedidoGm.findById(novo._id).lean()).status, 'cancelado');
});

test('gamemode lenta: o prazo da include define a espera do bot e a resposta atrasada fecha o incerto', async () => {
  const { conexao, segredo } = await guildGm('908');
  await punicaoComPedidos('908', 3);
  const lease = (p) => Math.round((new Date(p.leaseAte) - new Date(p.entregueEm)) / 1000);

  // Include antiga (sem prazo): 240 s.
  const [a] = (await chamar(conexao, segredo, '/pedidos', { query: 'limite=1' })).corpo.pedidos;
  assert.equal(lease(await m.PontePedidoGm.findById(a.id).lean()), 240);
  // Include 1.0.3 com ALTHEA_TIMEOUT_GAMEMODE_S 600: o bot espera 660 s.
  const [b] = (await chamar(conexao, segredo, '/pedidos', { query: 'limite=1&prazo=600' })).corpo.pedidos;
  const pedidoB = await m.PontePedidoGm.findById(b.id).lean();
  assert.equal(lease(pedidoB), 660);
  assert.equal(pedidoB.leaseS, 660);
  assert.equal((await m.PonteConexaoGm.findById(conexao._id).lean()).prazoGamemodeS, 600);
  // Prazo fora dos limites é ignorado.
  const [c] = (await chamar(conexao, segredo, '/pedidos', { query: 'limite=1&prazo=5' })).corpo.pedidos;
  assert.equal(lease(await m.PontePedidoGm.findById(c.id).lean()), 240);

  // O botão de reenviar fica travado até o prazo do bot + 5 min (pelo menos 10 min).
  const liberado = incertosGm().reenvioLiberadoEm(pedidoB) - new Date(pedidoB.entregueEm).getTime();
  assert.equal(liberado, (660 + 300) * 1000);

  // TIMEOUT e depois a resposta: aplicada, marcada como atrasada.
  await m.PontePedidoGm.updateOne({ _id: a.id }, { $set: { reenvioAutomatico: true } });
  await chamar(conexao, segredo, `/resultados/${a.id}`, { metodo: 'POST', corpo: resultado('erro', 'TIMEOUT_GAMEMODE') });
  const r = await pedidosGm().registrarResultado({ conexao, pedidoId: a.id, dados: pedidosGm().lerResultado(JSON.parse(resultado('aplicada', 'OK'))) });
  assert.equal(r.atrasada, true);
  assert.equal(r.pedido.status, 'aplicada');
});
