const test = require('node:test');
const { fecharConexoes } = require('./helpers/env');
const assert = require('node:assert/strict');
const { Collection } = require('discord.js');
const {
  PALAVRAS_PROIBIDAS,
  contemPalavraProibida,
  palavraProibidaUsada,
  juntarLetrasRepetidas,
  contemLinkProibido,
  linkProibidoUsado,
  contemEmojiFigurinhaOuGif
} = require('../utils/strikeWords');

test('junta letras repetidas e ignora maiúsculas', () => {
  assert.equal(juntarLetrasRepetidas('OOOIIII'), 'oi');
  assert.equal(juntarLetrasRepetidas('carro'), 'caro');
});

test('acha palavra proibida mesmo com letras repetidas', () => {
  const palavra = PALAVRAS_PROIBIDAS.find(p => /^\p{L}+$/u.test(p) && p.length >= 4);
  assert.ok(palavra, 'a lista tem pelo menos uma palavra simples');
  const esticada = palavra.replace(/(\p{L})/u, '$1$1$1').toUpperCase();
  assert.equal(contemPalavraProibida(`olha isso ${esticada} aqui`), true);
  assert.ok(palavraProibidaUsada(`olha ${esticada}`));
});

test('texto comum não conta como palavra proibida', () => {
  assert.equal(contemPalavraProibida('bom dia, a denúncia está com as provas'), false);
  assert.equal(palavraProibidaUsada(''), null);
  assert.equal(contemPalavraProibida(null), false);
});

test('links: convite e menção de canal são proibidos', () => {
  assert.equal(contemLinkProibido('entra aí discord.gg/abc123'), true);
  assert.equal(contemLinkProibido('veja <#123456789012345678>'), true);
  assert.match(linkProibidoUsado('veja <#123456789012345678>'), /menção de canal/);
});

test('links: domínios permitidos passam, inclusive subdomínios', () => {
  assert.equal(contemLinkProibido('https://www.youtube.com/watch?v=abc'), false);
  assert.equal(contemLinkProibido('https://m.youtube.com/watch?v=abc'), false);
  assert.equal(contemLinkProibido('https://clips.twitch.tv/xyz'), false);
  assert.equal(contemLinkProibido('www.youtube.com/watch?v=abc'), false);
  assert.equal(contemLinkProibido('sem link nenhum'), false);
});

test('links: domínio permitido só no caminho ou no nome não engana', () => {
  assert.equal(contemLinkProibido('https://golpe.com/?youtube.com'), true);
  assert.equal(contemLinkProibido('https://youtube.com.golpe.net/x'), true);
  assert.equal(contemLinkProibido('https://fakeyoutube.com/x'), true);
  assert.equal(linkProibidoUsado('https://golpe.com/?youtube.com'), 'https://golpe.com/?youtube.com');
});

test('emoji, figurinha e GIF', () => {
  const msg = (content, extras = {}) => ({ content, stickers: new Collection(), attachments: new Collection(), ...extras });
  assert.equal(contemEmojiFigurinhaOuGif(msg('oi 😀')), true);
  assert.equal(contemEmojiFigurinhaOuGif(msg('<:foxy:123456789>')), true);
  assert.equal(contemEmojiFigurinhaOuGif(msg('https://tenor.com/view/abc')), true);
  assert.equal(contemEmojiFigurinhaOuGif(msg('texto simples')), false);
  const figurinha = new Collection([['1', { id: '1' }]]);
  assert.equal(contemEmojiFigurinhaOuGif(msg('', { stickers: figurinha })), true);
  assert.equal(contemEmojiFigurinhaOuGif(null), false);
});

test.after(() => fecharConexoes());
