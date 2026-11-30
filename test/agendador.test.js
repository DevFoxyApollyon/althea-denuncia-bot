const test = require('node:test');
const assert = require('node:assert/strict');
const { agendar, pararTodos, estadoDosJobs, agendado } = require('../utils/agendador');

const esperar = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test.afterEach(() => pararTodos());

test('não começa uma rodada por cima da anterior', async () => {
  let aoMesmoTempo = 0;
  let maximo = 0;
  agendar('lento', async () => {
    aoMesmoTempo++;
    maximo = Math.max(maximo, aoMesmoTempo);
    await esperar(80);
    aoMesmoTempo--;
  }, 20, { atrasoInicialMs: 0 });
  await esperar(200);
  assert.equal(maximo, 1);
  assert.ok(estadoDosJobs()[0].pulos > 0);
});

test('erro fica registrado e o job continua', async () => {
  let vezes = 0;
  agendar('quebra', async () => { vezes++; throw new Error('falhou'); }, 20, { atrasoInicialMs: 0 });
  await esperar(90);
  const [estado] = estadoDosJobs();
  assert.ok(vezes >= 2);
  assert.ok(estado.erros >= 2);
  assert.equal(estado.ultimoErro, 'falhou');
});

test('pararTodos desliga tudo', async () => {
  let vezes = 0;
  agendar('um', () => { vezes++; }, 10);
  assert.equal(agendado('um'), true);
  pararTodos();
  assert.equal(agendado('um'), false);
  await esperar(40);
  assert.equal(vezes, 0);
});
