const test = require('node:test');
const assert = require('node:assert/strict');
const { fecharConexoes } = require('./helpers/env');
const { itemAoVivo, avisarAoVivo } = require('../services/ponteSamp/aoVivo');
const { ouvirPunicoes } = require('../utils/eventosDenuncia');

test.after(() => fecharConexoes());

const pedido = (extra) => ({ _id: 'p1', guildId: '9', tipo: 'ban', tempo: 3, avisos: 1, motivo: 'SAAV [DC]', status: 'aplicada', conta: 1039, resultado: { nome: 'Antho', conta: 1039 }, respondidoEm: new Date(), ...extra });

test('texto do banimento: quem, motivo e a pena', () => {
  assert.equal(itemAoVivo(pedido()).texto, 'Antho 1039 tomou banimento por SAAV · 3 dias + 1 aviso');
  assert.equal(itemAoVivo(pedido({ tempo: 0, avisos: 0 })).texto, 'Antho 1039 tomou banimento por SAAV · permanente');
  assert.equal(itemAoVivo(pedido({ tempo: 1, avisos: 2 })).texto, 'Antho 1039 tomou banimento por SAAV · 1 dia + 2 avisos');
  assert.equal(itemAoVivo(pedido({ tipo: 'cadeia', tempo: 60, avisos: 0, motivo: 'RDM [DC]' })).texto, 'Antho 1039 tomou cadeia por RDM · 60 min');
  assert.equal(itemAoVivo(pedido({ status: 'simulada' })).texto, 'Antho 1039 tomou banimento por SAAV · 3 dias + 1 aviso (simulada)');
  assert.equal(itemAoVivo(pedido({ status: 'recusada', codigo: 'JA_BANIDO' })).texto, 'Antho 1039 já estava banido (SAAV)');
  assert.equal(itemAoVivo(pedido({ resultado: {}, nick: 'Fulano_Tal', conta: 0 })).texto, 'Fulano_Tal tomou banimento por SAAV · 3 dias + 1 aviso');
});

test('só punição aplicada vai para o site', () => {
  const chegaram = [];
  const parar = ouvirPunicoes('9', item => chegaram.push(item));
  avisarAoVivo(pedido());
  avisarAoVivo(pedido({ status: 'recusada', codigo: 'JA_BANIDO' }));
  avisarAoVivo(pedido({ status: 'recusada', codigo: 'CONTA_INEXISTENTE' }));
  avisarAoVivo(pedido({ tipo: 'desban' }));
  avisarAoVivo(pedido({ guildId: '8' }));
  parar();
  assert.deepEqual(chegaram.map(i => i.situacao), ['aplicada', 'ja_banido']);
});
