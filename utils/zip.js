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

// Vídeo, imagem, áudio e compactados já vêm comprimidos: comprimir de novo gasta muita CPU
// (picos de 70%) e quase não diminui. Esses entram no ZIP só guardados (store).
const JA_COMPRIMIDOS = /\.(mp4|mkv|mov|avi|webm|m4v|3gp|flv|wmv|png|jpe?g|gif|webp|heic|avif|mp3|ogg|m4a|aac|opus|wav|flac|zip|rar|7z|gz)$/i;
const opcoesDaEntrada = (nome) => (JA_COMPRIMIDOS.test(String(nome || '')) ? { name: nome, store: true } : { name: nome });

module.exports = { novoZip, opcoesDaEntrada, JA_COMPRIMIDOS };
