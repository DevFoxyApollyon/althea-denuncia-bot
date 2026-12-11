const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { fecharConexoes } = require('./helpers/env');
const { fetchBufferComTimeout, loteDaFila, avatarGuardado, guardarAvatar } = require('../jobs/autoFinalizador');

let servidor;
let base;

test.before(async () => {
  servidor = http.createServer((req, res) => {
    if (req.url === '/pequeno') return res.end(Buffer.from('ola mundo'));
    if (req.url === '/grande') {
      res.writeHead(200);
      for (let i = 0; i < 10; i++) res.write(Buffer.alloc(1024, 1));
      return res.end();
    }
    if (req.url === '/declarado') {
      res.writeHead(200, { 'content-length': '99999' });
      return res.end(Buffer.alloc(10));
    }
    if (req.url === '/lento') return setTimeout(() => res.end('tarde'), 2000);
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => servidor.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${servidor.address().port}`;
});

test.after(async () => {
  servidor.closeAllConnections?.();
  await new Promise(resolve => servidor.close(resolve));
  await fecharConexoes();
});

test('baixa o arquivo inteiro com o fetch nativo', async () => {
  const r = await fetchBufferComTimeout(`${base}/pequeno`, 2000, null, 1024);
  assert.equal(r.ok, true);
  assert.equal(r.buffer.toString(), 'ola mundo');
});

test('para o download que passa do limite de tamanho', async () => {
  const r = await fetchBufferComTimeout(`${base}/grande`, 2000, null, 4096);
  assert.equal(r.ok, false);
  assert.equal(r.tooLarge, true);
});

test('recusa logo pelo content-length declarado', async () => {
  const r = await fetchBufferComTimeout(`${base}/declarado`, 2000, null, 1000);
  assert.equal(r.tooLarge, true);
});

test('resposta de erro não é download', async () => {
  const r = await fetchBufferComTimeout(`${base}/nada`, 2000, null, 1024);
  assert.equal(r.ok, false);
  assert.equal(r.tooLarge, false);
});

test('dá timeout no download lento', async () => {
  await assert.rejects(fetchBufferComTimeout(`${base}/lento`, 200, null, 1024), /Timeout após 200ms/);
});

test('o ciclo inteiro abortado cancela o download', async () => {
  const pai = new AbortController();
  setTimeout(() => pai.abort(), 100);
  await assert.rejects(fetchBufferComTimeout(`${base}/lento`, 5000, pai.signal, 1024), /timeout global do ciclo/);
});

test('lote cresce com o tamanho da fila', () => {
  assert.equal(loteDaFila(0), 1);
  assert.equal(loteDaFila(30), 1);
  assert.equal(loteDaFila(31), 2);
  assert.equal(loteDaFila(101), 3);
});

test('avatar fica guardado pelo endereço', () => {
  assert.equal(avatarGuardado('https://cdn/a.png'), null);
  guardarAvatar('https://cdn/a.png', Buffer.from('x'));
  assert.equal(avatarGuardado('https://cdn/a.png').toString(), 'x');
});

test('HTML do registro escapa o conteúdo e traz os dados da denúncia', async () => {
  const { generateHtmlString, makeStatusMeta } = require('../utils/htmlFinalizador');
  assert.equal(makeStatusMeta('aceita').label, 'ACEITA');
  const autor = { id: '1', tag: 'staff#0', username: 'staff', bot: false, displayAvatarURL: () => '' };
  const msg = { id: '10', author: autor, content: '<script>x</script> https://youtu.be/a', createdAt: new Date(), attachments: new Map(), embeds: [] };
  const thread = { id: '5', name: 'denuncia <b>', guild: { name: 'G', iconURL: () => null } };
  const html = await generateHtmlString(thread, { messageId: '77', denunciante: 'Ana', criadoPor: '2', acusado: 'Fulano_1', motivo: 'hack', provas: '', status: 'aceita' }, 'staff#0', true, [msg], new Map(), new Map(), new Map());
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('<script>x</script>'));
  assert.ok(html.includes('Fulano_1'));
  assert.ok(html.includes('href="https://youtu.be/a"'));
});

test('zip do registro sai com o archiver 8', async () => {
  const { buildZipBuffer } = require('../utils/exportUtils');
  const zip = await buildZipBuffer([{ name: 'a.txt', content: Buffer.from('oi') }, { name: 'vazio.txt', content: null }]);
  assert.equal(zip.subarray(0, 2).toString(), 'PK');
});

test('zip: funciona com o archiver 8 (ZipArchive) e com o jeito do archiver 7 (função)', async () => {
  const Module = require('node:module');
  const caminhoZip = require.resolve('../utils/zip');
  const original = Module._load;
  const chamadas = [];
  // Simula o archiver 7: o pacote é uma função archiver('zip', opções).
  Module._load = function (pedido, ...resto) {
    if (pedido === 'archiver') {
      const real = original.call(this, pedido, ...resto);
      return (formato, opcoes) => { chamadas.push(formato); return new real.ZipArchive(opcoes); };
    }
    return original.call(this, pedido, ...resto);
  };
  delete require.cache[caminhoZip];
  try {
    const { novoZip } = require('../utils/zip');
    assert.equal(typeof novoZip({}).append, 'function');
    assert.deepEqual(chamadas, ['zip']);
  } finally {
    Module._load = original;
    delete require.cache[caminhoZip];
  }
  const { novoZip } = require('../utils/zip');
  assert.equal(typeof novoZip({}).append, 'function', 'archiver 8 instalado');
});

test('denúncia que falha espera cada vez mais: 30 min, 2 h, 6 h', () => {
  const { registrarFalha, emEspera } = require('../jobs/autoFinalizador');
  const agora = Date.now();
  assert.equal(registrarFalha('d1', agora), 30 * 60 * 1000);
  assert.equal(registrarFalha('d1', agora), 2 * 60 * 60 * 1000);
  assert.equal(registrarFalha('d1', agora), 6 * 60 * 60 * 1000);
  assert.equal(registrarFalha('d1', agora), 6 * 60 * 60 * 1000, 'fica em 6 h');
  assert.ok(emEspera(agora).includes('d1'));
  assert.ok(!emEspera(agora + 7 * 60 * 60 * 1000).includes('d1'), 'passou a espera: volta para a fila');
});

test('memória: abaixo do limite segue; acima, segura o trabalho pesado', async () => {
  const { memoriaLivreParaTrabalhoPesado, usoDeMemoria, textoDaMemoria } = require('../utils/memoria');
  assert.equal(await memoriaLivreParaTrabalhoPesado(100000), true);
  assert.equal(await memoriaLivreParaTrabalhoPesado(1), false);
  assert.ok(usoDeMemoria().rssMb > 0);
  assert.match(textoDaMemoria(), /^RSS \d+ MB · heap \d+ MB · buffers \d+ MB$/);
});

test('memória: cada faixa aparece no log uma vez por subida', () => {
  const { faixaCruzada, marcarAtividade, atividadeAtual } = require('../utils/memoria');
  assert.deepEqual(faixaCruzada(900, 0), { faixa: 0, subiu: false });
  assert.deepEqual(faixaCruzada(1300, 0), { faixa: 1200, subiu: true });
  assert.deepEqual(faixaCruzada(1500, 1200), { faixa: 1200, subiu: false }, 'mesma faixa: não repete');
  assert.deepEqual(faixaCruzada(2500, 1200), { faixa: 2400, subiu: true });
  assert.deepEqual(faixaCruzada(1000, 2400), { faixa: 0, subiu: false }, 'desceu: zera para avisar de novo');
  marcarAtividade('AutoFinalizador: baixando "x.mp4"');
  assert.equal(atividadeAtual(), 'AutoFinalizador: baixando "x.mp4"');
  marcarAtividade('');
});

test('ZIP pelo disco: lote com anexo do disco vai para o canal e o arquivo do ZIP é apagado', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { ZipBatcher, enviarParteComSplit } = require('../jobs/autoFinalizador');
  const { criarPastaTemp, apagarPasta } = require('../utils/arquivosTemp');
  const pasta = await criarPastaTemp();
  try {
    const anexo = path.join(pasta, 'anexo-0');
    fs.writeFileSync(anexo, Buffer.alloc(3000, 1));
    const enviados = [];
    const canal = {
      id: 'log1',
      send: async ({ files }) => {
        const caminho = files[0].attachment;
        enviados.push({ nome: files[0].name, existia: fs.existsSync(caminho), tamanho: fs.statSync(caminho).size, caminho });
        return { id: 'm1' };
      }
    };
    const estado = { logMessages: new Map(), partsEnviadas: 0, houveErroCritico: false };
    const lote = new ZipBatcher(10 * 1024 * 1024, (itens) => enviarParteComSplit(itens, { denunciaId: 'd1' }, {
      logsChannels: [canal], pasta, baseFileName: 'denuncia_1', contador: { valor: 0 }, estado
    }));
    await lote.add('denuncia.html', Buffer.from('<p>oi</p>'));
    await lote.add('anexos/video.mp4', { caminho: anexo, tamanho: 3000 });
    await lote.finalize();
    assert.equal(enviados.length, 1);
    assert.equal(enviados[0].nome, 'denuncia_1_PARTE_1.zip');
    assert.ok(enviados[0].existia && enviados[0].tamanho > 0);
    assert.equal(fs.existsSync(enviados[0].caminho), false, 'ZIP apagado depois do envio');
    assert.equal(estado.partsEnviadas, 1);
  } finally {
    await apagarPasta(pasta);
  }
});

test('canalSumiu: só "não existe"/"sem acesso" do Discord finaliza sem tópico; queda de rede tenta de novo', () => {
  const { canalSumiu } = require('../jobs/autoFinalizador');
  assert.equal(canalSumiu({ code: 10003, status: 404 }), true);
  assert.equal(canalSumiu({ code: 50001, status: 403 }), true);
  assert.equal(canalSumiu(Object.assign(new Error('getaddrinfo EAI_AGAIN discord.com'), { code: 'EAI_AGAIN' })), false);
  assert.equal(canalSumiu({ status: 500 }), false);
  assert.equal(canalSumiu(new Error('fetch failed')), false);
});
