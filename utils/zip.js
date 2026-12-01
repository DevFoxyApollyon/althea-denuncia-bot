// Cria um ZIP com o archiver 8 (new ZipArchive) ou com o 7 (archiver('zip')).
// A hospedagem pode estar com o node_modules antigo (archiver 7) ou com um Node que
// carrega o archiver 8 de outro jeito: assim o zip sai em qualquer um dos casos.
const archiver = require('archiver');

function novoZip(opcoes = {}) {
  const pacote = archiver?.default && !archiver.ZipArchive ? archiver.default : archiver;
  if (typeof pacote?.ZipArchive === 'function') return new pacote.ZipArchive(opcoes);
  if (typeof pacote === 'function') return pacote('zip', opcoes);
  throw new Error('O pacote archiver instalado não cria ZIP. Reinstale as dependências (npm install).');
}

module.exports = { novoZip };
