// Jobs que falam com o Discord: aviso de reivindicação parada e poller de apelidos.
require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const { Collection } = require('discord.js');
const { iniciarMongoMemoria } = require('./helpers/mongoMemoria');

const BOT_REGISTRO = '100000000000000002';
let mongo;
let Denuncia;
let Config;
let Usuario;

test.before(async () => {
  mongo = await iniciarMongoMemoria();
  Denuncia = require('../models/Denuncia');
  Config = require('../models/Config');
  Usuario = require('../models/Usuario');
});
test.after(async () => { await mongo?.parar(); });

const canal = (enviadas) => ({
  isTextBased: () => true,
  send: async (conteudo) => { enviadas.push(conteudo); return { id: `m${enviadas.length}`, delete: async () => {} }; },
  messages: { fetch: async () => ({ delete: async () => {} }) }
});

test('aviso de reivindicação: avisa uma vez no tópico, no log e por DM; o próximo ciclo não repete', async () => {
  const { verificarReivindicacoesSemAnalise } = require('../jobs/avisoReivindicacao');
  const guildId = '700000000000000001';
  await Config.create({ guildId, channels: { log: 'log1' } });
  const denuncia = await Denuncia.create({
    guildId, messageId: 'msg1', channelId: 'canal1', threadId: 'topico1', denunciante: 'Ana', criadoPor: '1', acusado: 'Fulano 123',
    motivo: 'hack', provas: 'https://youtu.be/x', platform: 'PC', status: 'reivindicacao', claimedBy: '555', claimedAt: new Date(Date.now() - 20 * 60000)
  });
  const noTopico = [];
  const noLog = [];
  const dms = [];
  const canais = new Map([['topico1', canal(noTopico)], ['log1', canal(noLog)]]);
  const client = {
    guilds: { cache: new Map([[guildId, { id: guildId, name: 'G' }]]) },
    channels: { cache: canais, fetch: async (id) => canais.get(id) || null },
    users: { fetch: async () => ({ id: '555', send: async (c) => { dms.push(c); } }) }
  };

  await verificarReivindicacoesSemAnalise(client);
  assert.equal(noTopico.length, 1, 'aviso no tópico');
  assert.match(noTopico[0].embeds[0].toJSON().title, /aguardando análise/);
  assert.equal(noLog.length, 1, 'registro no canal de log');
  assert.ok((await Denuncia.findById(denuncia._id).lean()).claimedReminderSentAt, 'marcada como avisada');

  await verificarReivindicacoesSemAnalise(client);
  assert.equal(noTopico.length, 1, 'não avisa duas vezes');
});

test('aviso de reivindicação: servidor com o aviso desligado não recebe nada', async () => {
  const { verificarReivindicacoesSemAnalise } = require('../jobs/avisoReivindicacao');
  const guildId = '700000000000000002';
  await Config.create({ guildId, avisoReivindicacao: false, channels: { log: 'log2' } });
  await Denuncia.create({
    guildId, messageId: 'msg2', channelId: 'canal2', threadId: 'topico2', denunciante: 'Ana', criadoPor: '1', acusado: 'X 1',
    motivo: 'hack', provas: 'https://youtu.be/x', platform: 'PC', status: 'reivindicacao', claimedBy: '556', claimedAt: new Date(Date.now() - 20 * 60000)
  });
  const enviadas = [];
  const canais = new Map([['topico2', canal(enviadas)], ['log2', canal(enviadas)]]);
  await verificarReivindicacoesSemAnalise({
    guilds: { cache: new Map() }, channels: { cache: canais, fetch: async (id) => canais.get(id) || null }, users: { fetch: async () => null }
  });
  assert.equal(enviadas.length, 0);
});

test('poller de apelidos: lê o apelido que o bot de registro colocou e corrige a conta pelo apelido atual', async () => {
  const { verificarNicknames } = require('../jobs/nicknamePoller');
  const guildId = '700000000000000003';
  const membro = (id, nickname, username) => ({ id, nickname, user: { id, username, bot: false } });
  await Usuario.create({ guildId, userId: 'u2', username: 'bia', nickname: 'Bia 200', conta: '200' });
  await Usuario.create({ guildId, userId: 'u3', username: 'caio', nickname: 'Caio 300', conta: '300' });

  const entradas = new Collection([
    ['e1', { executor: { id: BOT_REGISTRO }, target: { id: 'u1' }, changes: [{ key: 'nick', new: 'Antho 1039' }] }],
    ['e2', { executor: { id: 'outro' }, target: { id: 'u9' }, changes: [{ key: 'nick', new: 'Nao Conta 999' }] }]
  ]);
  const cache = new Collection([
    ['u2', membro('u2', 'Bia 201', 'bia')],
    ['u3', membro('u3', 'Caio 300', 'caio')]
  ]);
  const guild = {
    id: guildId, name: 'G',
    fetchAuditLogs: async () => ({ entries: entradas }),
    members: { cache, fetch: async () => new Collection([['u1', membro('u1', 'Antho 1039', 'antho')]]) }
  };
  await verificarNicknames({ guilds: { cache: new Map([[guildId, guild]]) } });

  const porUsuario = Object.fromEntries((await Usuario.find({ guildId }).lean()).map(u => [u.userId, u]));
  assert.equal(porUsuario.u1?.conta, '1039', 'registro novo pelo apelido do bot de registro');
  assert.equal(porUsuario.u1.nickname, 'Antho 1039');
  assert.equal(porUsuario.u9, undefined, 'apelido posto por outra pessoa não conta');
  assert.equal(porUsuario.u2.conta, '201', 'conta corrigida pelo apelido atual');
  assert.equal(porUsuario.u3.conta, '300');
});

test('batimento: queda sem aviso da execução anterior é registrada; saída limpa não conta', async () => {
  const { iniciarBatimento, registrarSaida, resumoDoBatimento, quedaDaExecucaoAnterior } = require('../utils/batimento');
  const { pararTodos } = require('../utils/agendador');
  const Batimento = require('../models/BatimentoBot');
  assert.equal(quedaDaExecucaoAnterior(null), null);
  assert.equal(quedaDaExecucaoAnterior({ vivoEm: new Date(), encerradoEm: new Date() }), null, 'saída marcada');

  // Execução anterior: bateu às 22:01 e não marcou a saída.
  const ultimo = new Date(Date.now() - 3600000);
  await Batimento.create({ _id: 'bot', iniciadoEm: new Date(Date.now() - 7200000), vivoEm: ultimo, rssMb: 2870, atividade: 'AutoFinalizador: baixando "x.mp4"', encerradoEm: null });
  const avisos = [];
  const queda = await iniciarBatimento({ log: { warn: (t) => avisos.push(t) } });
  pararTodos();
  assert.equal(queda.rssMb, 2870);
  assert.match(avisos[0], /\[Queda\].*2870 MB.*baixando "x\.mp4"/);
  let resumo = await resumoDoBatimento();
  assert.equal(resumo.quedas.length, 1);

  // Agora sai de forma limpa: a próxima execução não registra queda.
  await registrarSaida('SIGTERM');
  assert.equal(await iniciarBatimento({ log: { warn: (t) => avisos.push(t) } }), null);
  pararTodos();
  resumo = await resumoDoBatimento();
  assert.equal(resumo.quedas.length, 1, 'continua só a primeira');
});

test('memória: reinicia só acima de 2600 MB e depois de 5 min ligado', () => {
  const { deveReiniciar } = require('../utils/memoria');
  assert.equal(deveReiniciar(2700, 600), true);
  assert.equal(deveReiniciar(2700, 60), false, 'acabou de ligar: não reinicia em loop');
  assert.equal(deveReiniciar(2000, 600), false);
});

test('batimento: saída marcada no arquivo (sinal de desligar) não conta como queda', () => {
  const os = require('node:os');
  const path = require('node:path');
  const { quedaDaExecucaoAnterior, marcarSaidaLocal, lerSaidaLocal } = require('../utils/batimento');
  const arquivo = path.join(os.tmpdir(), `althea-saida-teste-${process.pid}`);
  const ultimoBatimento = new Date(Date.now() - 30000);
  marcarSaidaLocal('SIGTERM', arquivo);
  const saida = lerSaidaLocal(arquivo);
  assert.equal(saida.motivo, 'SIGTERM');
  assert.equal(lerSaidaLocal(arquivo), null, 'a marca é apagada depois de lida');
  const doc = { vivoEm: ultimoBatimento, encerradoEm: null, rssMb: 200 };
  assert.equal(quedaDaExecucaoAnterior(doc, saida), null, 'reinício pelo painel: não é queda');
  assert.ok(quedaDaExecucaoAnterior(doc, null), 'sem marca: queda');
  assert.ok(quedaDaExecucaoAnterior(doc, { em: ultimoBatimento.getTime() - 600000 }), 'marca velha (de antes): queda');
});
