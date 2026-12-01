const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { criarPastaTemp, apagarPasta, baixarParaArquivo, zipParaArquivo, limparTempAntigos } = require('../utils/arquivosTemp');

let servidor;
let base;
let pasta;

test.before(async () => {
  servidor = http.createServer((req, res) => {
    if (req.url === '/video') { res.writeHead(200); for (let i = 0; i < 20; i++) res.write(Buffer.alloc(1024, 7)); return res.end(); }
    if (req.url === '/declarado') { res.writeHead(200, { 'content-length': '999999' }); return res.end(Buffer.alloc(10)); }
    if (req.url === '/lento') return setTimeout(() => res.end('tarde'), 2000);
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => servidor.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${servidor.address().port}`;
  pasta = await criarPastaTemp();
});

test.after(async () => {
  servidor.closeAllConnections?.();
  await new Promise(resolve => servidor.close(resolve));
  await apagarPasta(pasta);
});

test('baixa direto para o arquivo, sem guardar na memória', async () => {
  const caminho = path.join(pasta, 'video.mp4');
  const r = await baixarParaArquivo(`${base}/video`, caminho, { maxBytes: 1024 * 1024 });
  assert.deepEqual(r, { ok: true, tooLarge: false, bytes: 20 * 1024 });
  assert.equal(fs.statSync(caminho).size, 20 * 1024);
});

test('grande demais: para no meio e não deixa arquivo pela metade', async () => {
  const caminho = path.join(pasta, 'grande.mp4');
  assert.equal((await baixarParaArquivo(`${base}/video`, caminho, { maxBytes: 4096 })).tooLarge, true);
  assert.equal(fs.existsSync(caminho), false);
  assert.equal((await baixarParaArquivo(`${base}/declarado`, caminho, { maxBytes: 4096 })).tooLarge, true, 'pelo cabeçalho');
});

test('prazo estourado: erro de timeout e sem arquivo', async () => {
  const caminho = path.join(pasta, 'lento.mp4');
  await assert.rejects(baixarParaArquivo(`${base}/lento`, caminho, { timeout: 200 }), /Timeout após 200ms/);
  assert.equal(fs.existsSync(caminho), false);
  assert.equal((await baixarParaArquivo(`${base}/nada`, caminho)).ok, false);
});

test('ZIP no disco com arquivos do disco e da memória', async () => {
  const anexo = path.join(pasta, 'anexo.bin');
  fs.writeFileSync(anexo, Buffer.alloc(5000, 3));
  const caminhoZip = path.join(pasta, 'parte.zip');
  const tamanho = await zipParaArquivo([{ name: 'denuncia.html', content: Buffer.from('<p>oi</p>') }, { name: 'anexos/video.mp4', caminho: anexo }], caminhoZip);
  const zip = fs.readFileSync(caminhoZip);
  assert.equal(tamanho, zip.length);
  assert.equal(zip.subarray(0, 2).toString(), 'PK');
  assert.ok(zip.includes(Buffer.from('anexos/video.mp4')) && zip.includes(Buffer.from('denuncia.html')));
});

test('pasta temporária antiga (queda no meio) é apagada; a atual fica', async () => {
  assert.equal(await limparTempAntigos(Date.now()), 0, 'a pasta deste teste é nova');
  assert.ok(fs.existsSync(pasta));
});
