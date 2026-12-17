// Repasse da API da gamemode para o Rust (ALTHEA 2.0, ../althea-rs/docs/ALTHEA_2.0_FASE2_PLANO.md, seção 2.2).
//
// A include tem o endereço do Althea fixo (ALTHEA_URL), então a gamemode continua falando com
// o Node. Com PONTE_GM_RUST_URL ligada, o Node repassa /ponte/gm/v1/* para a althea-api em
// Rust, com o corpo exato (a assinatura usa só o caminho e o corpo) e o IP do cliente.
//   PONTE_GM_RUST_URL       endereço da althea-api (vazio: o Node atende tudo, como antes);
//   PONTE_GM_RUST_SEGREDO   segredo que só o Node e o Rust conhecem (cabeçalho x-althea-repasse);
//   PONTE_GM_RUST_CONEXOES  IDs de conexão que vão para o Rust, separados por vírgula
//                           (vazio: todas). Serve para começar por uma gamemode só.
// Se o Rust não responder (fora do ar, prazo), o Node atende o pedido como antes: os resultados
// são idempotentes e a entrega é atômica nos dois lados, então nada aplica em dobro.
const express = require('express');
const { ipDoCliente } = require('../protecao');

const PRAZO_MS = 10 * 1000;
const RE_ID = /^[0-9a-f]{24}$/;

function configDoRepasse(env = process.env) {
  const url = String(env.PONTE_GM_RUST_URL || '').trim().replace(/\/+$/, '');
  const segredo = String(env.PONTE_GM_RUST_SEGREDO || '').trim();
  const conexoes = String(env.PONTE_GM_RUST_CONEXOES || '').split(',').map(c => c.trim()).filter(Boolean);
  return url && segredo ? { url, segredo, conexoes } : null;
}

function criarRepasseGm({ log = null, env = process.env, fetch: buscar = globalThis.fetch } = {}) {
  const router = express.Router();
  const config = configDoRepasse(env);
  if (!config) return router;
  log?.info?.(`API da gamemode repassada para o Rust (${config.conexoes.length ? `${config.conexoes.length} conexão(ões)` : 'todas as conexões'}).`);

  // Corpo cru, como a API em Node lê (ela aproveita este mesmo corpo quando atende).
  router.use(express.raw({ type: () => true, limit: '4kb' }));
  router.use(async (req, res, next) => {
    const id = String(req.query.id || '');
    if (config.conexoes.length && !(RE_ID.test(id) && config.conexoes.includes(id))) return next();
    const corpo = Buffer.isBuffer(req.body) && req.body.length ? req.body : undefined;
    let resposta;
    try {
      resposta = await buscar(config.url + req.originalUrl, {
        method: req.method,
        headers: {
          'x-althea-repasse': config.segredo,
          'x-althea-ip': ipDoCliente(req),
          ...(req.get('content-type') ? { 'content-type': req.get('content-type') } : {})
        },
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : corpo,
        signal: AbortSignal.timeout(PRAZO_MS)
      });
    } catch (erro) {
      log?.warn?.(`[PonteGm] Rust fora do ar (${erro.message}): o Node atende ${req.method} ${req.path}.`);
      return next();
    }
    const texto = Buffer.from(await resposta.arrayBuffer());
    res.status(resposta.status);
    res.set('Cache-Control', resposta.headers.get('cache-control') || 'no-store');
    res.type(resposta.headers.get('content-type') || 'application/json');
    res.send(texto);
  });
  // Corpo acima de 4 KB: mesma resposta da API em Node.
  router.use((erro, req, res, next) => {
    if (erro?.type !== 'entity.too.large') return next(erro);
    res.status(413).set('Cache-Control', 'no-store').json({ ok: false, erro: erro.message });
  });
  return router;
}

module.exports = { criarRepasseGm, configDoRepasse };
