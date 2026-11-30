const test = require('node:test');
const assert = require('node:assert/strict');
const { fecharConexoes } = require('./helpers/env');
const {
  validarRisadaSpam, validarMotivo, validarMotivoTamanho, validarAcusadoVazio, validarProvasLinks
} = require('../utils/validacaoDenuncia');

const GUILD = '111111111111111111';

test.after(() => fecharConexoes());

test('provas: YouTube e anexos do Discord passam', () => {
  assert.equal(validarProvasLinks('https://www.youtube.com/watch?v=abc https://youtu.be/abc', GUILD), null);
  assert.equal(validarProvasLinks('https://cdn.discordapp.com/attachments/1/2/video.mp4', GUILD), null);
  assert.equal(validarProvasLinks('sem links, só texto', GUILD), null);
});

test('provas: link de mensagem deste servidor passa, de outro não', () => {
  assert.equal(validarProvasLinks(`https://discord.com/channels/${GUILD}/2/3`, GUILD), null);
  assert.match(validarProvasLinks('https://discord.com/channels/999/2/3', GUILD), /outro servidor/);
  assert.match(validarProvasLinks('https://ptb.discord.com/channels/999/2/3', GUILD), /outro servidor/);
});

test('provas: domínio permitido no caminho não engana', () => {
  assert.match(validarProvasLinks('https://golpe.com/?youtube.com/', GUILD), /não permitido/);
  assert.match(validarProvasLinks(`https://golpe.com/discord.com/channels/${GUILD}/2/3`, GUILD), /não permitido/);
  assert.match(validarProvasLinks('https://youtube.com.golpe.net/x', GUILD), /não permitido/);
});

test('provas: convite e link quebrado são recusados', () => {
  assert.match(validarProvasLinks('https://discord.gg/abc', GUILD), /convite/);
  assert.match(validarProvasLinks('htts://youtube.com/x', GUILD), /link inválido/);
});

test('motivo: sem links e com pelo menos 2 letras', () => {
  assert.equal(validarMotivo('xingou no chat'), null);
  assert.match(validarMotivo('olha https://x.com'), /não pode conter links/);
  assert.match(validarMotivoTamanho(' a '), /muito curto/);
  assert.equal(validarMotivoTamanho('ok'), null);
});

test('acusado vazio e risada no lugar do texto', () => {
  assert.match(validarAcusadoVazio('   '), /vazio/);
  assert.equal(validarAcusadoVazio('Fulano_Silva'), null);
  assert.match(validarRisadaSpam('kkkkkkkkkk', 'Motivo'), /risada/);
  assert.equal(validarRisadaSpam('usou hack de velocidade', 'Motivo'), null);
});
