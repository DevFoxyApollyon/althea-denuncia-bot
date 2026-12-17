// API que a gamemode usa para buscar os pedidos aprovados e devolver os resultados
// (protocolo gm/v1, doc/PONTE_GAMEMODE.md). Montada em /ponte/gm/v1 ANTES da checagem
// de Origin, sem sessão do site: a identidade vem da conexão e do HMAC na query.
// O corpo é lido cru, porque a assinatura vale sobre os bytes exatos; o JSON só é
// parseado depois da autenticação. O guildId sai sempre da conexão.
const express = require('express');
const PonteConexaoGm = require('../../models/PonteConexaoGm');
const PonteServidor = require('../../models/PonteServidor');
const PonteUso = require('../../models/PonteUso');
const { ponteLigada } = require('../../services/ponteSamp/gestao');
const { chaveMestraConfigurada, decifrar } = require('../../services/ponteSamp/cifra');
const { assinaturaConfere } = require('../../services/ponteSamp/protocoloGm');
const { entregarPedidos, lerResultado, registrarResultado, descreverComando, explicarCodigo, TIMEOUTS_SEGUIDOS_PARA_SEGURAR, PRAZO_GM_MIN_S, PRAZO_GM_MAX_S } = require('../../services/ponteSamp/pedidosGm');
const { atualizarMensagemGm } = require('../../services/ponteSamp/discordGm');
const { alertarSeloInvalido, alertarIpBloqueado, alertarDevolucoes } = require('../../services/ponteSamp/alertasGm');
const PontePedidoGm = require('../../models/PontePedidoGm');
const { VERSAO_INCLUDE_GM } = require('../../services/ponteSamp/constantes');
const { criarLimitador } = require('../rotas/comum');
const { ipDoCliente } = require('../protecao');

const RE_ID = /^[0-9a-f]{24}$/;
const RE_TS = /^\d{1,12}$/;
const RE_NONCE = /^[0-9a-f]{32}$/;
const RE_SIG = /^[0-9a-f]{64}$/;
const RE_VERSAO = /[^0-9A-Za-z._-]/g;
const JANELA_RELOGIO_S = 60;
// Respostas normais que não vão para o console do bot (continuam na auditoria do painel).
const CODIGOS_SEM_LOG = ['PAUSADO', 'JA_BANIDO'];
const jaAvisados = new Set();
function avisarUmaVez(chave) {
  if (jaAvisados.has(chave)) return false;
  if (jaAvisados.size > 2000) jaAvisados.clear();
  jaAvisados.add(chave);
  return true;
}
const NONCE_MS = 10 * 60 * 1000;
const MAX_NONCES = 20000;
const BLOQUEIO_IP_MS = 10 * 60 * 1000;
const MAX_CORPO_RESULTADO = 2048;

class ErroGm extends Error {
  constructor(status, codigo, mensagem) {
    super(mensagem);
    this.status = status;
    this.codigo = codigo;
  }
}

// "::ffff:1.2.3.4" e "1.2.3.4" são o mesmo IP.
const normalizarIp = (ip) => String(ip || '').trim().toLowerCase().replace(/^::ffff:/, '');

function auditar(req, acao, extra = {}) {
  return PonteUso.create({
    guildId: req.gm?.conexao?.guildId || extra.guildId || '',
    acao,
    ip: ipDoCliente(req),
    ...extra
  }).catch(() => {});
}

// Nonces vistos por conexão nos últimos 10 minutos (no máximo 20 mil; sai o mais antigo).
function criarMemoriaNonces(agora) {
  const porConexao = new Map();
  const lista = (conexaoId) => {
    let mapa = porConexao.get(conexaoId);
    if (!mapa) porConexao.set(conexaoId, (mapa = new Map()));
    const limite = agora() - NONCE_MS;
    for (const [nonce, em] of mapa) {
      if (em >= limite) break;
      mapa.delete(nonce);
    }
    return mapa;
  };
  return {
    visto: (conexaoId, nonce) => lista(conexaoId).has(nonce),
    guardar: (conexaoId, nonce) => {
      const mapa = lista(conexaoId);
      mapa.set(nonce, agora());
      while (mapa.size > MAX_NONCES) mapa.delete(mapa.keys().next().value);
    }
  };
}

// O que vem depois de gravar um resultado e depende do Discord: embed da punição, avisos,
// linhas no console e alertas. A API em Node chama direto; com a API da gamemode em Rust
// (ALTHEA 2.0), o worker de eventos (services/ponteSamp/eventosGm.js) chama com o mesmo "r".
// r: { pedido, novo, alerta, reenvio, segurado, atrasada } (ver registrarResultado).
function efeitosDoResultado({ client, log, conexao, r, dados, agora = Date.now() }) {
  if (r.novo) {
    atualizarMensagemGm(client, r.pedido.punicaoId).catch(() => {});
    // Conta de staff ou admin: a gamemode não pune; o Relatório de punições avisa.
    if (dados.codigo === 'CONTA_PROTEGIDA') require('../../services/ponteSamp/avisoOrganizacao').avisarContaProtegida(client, r.pedido, dados, conexao.nome).catch(() => {});
    // Desbanimento (/desbanir): o resultado vai para o Relatório de punições.
    // O desbanir da troca de motivo (desbane e bane de novo) não é um desbanimento de verdade: não vai para o Relatório.
    if (['desbanir', 'soltar'].includes(r.pedido.tipo) && r.pedido.status !== 'aprovado' && !r.pedido.troca) require('../../services/ponteSamp/desbanirGm').avisarDesbanimento(client, r.pedido, dados, conexao.nome).catch(() => {});
    // No console do bot: o que a gamemode respondeu e o porquê.
    const quem = [`conta ${dados.conta || r.pedido.conta || '?'}`, dados.nome || r.pedido.nick].filter(Boolean).join(' ');
    // Quanto tempo a gamemode levou entre buscar e responder.
    const segundos = r.pedido.entregueEm ? Math.round((agora - new Date(r.pedido.entregueEm).getTime()) / 1000) : null;
    const tempo = segundos === null ? '' : ` em ${segundos} s`;
    const org = dados.organizacao ? `, organização "${dados.organizacao}"` : '';
    // Consulta recusada como DADOS_INVALIDOS: a include não conhece o tipo "consultar" (só a 1.0.1 em diante).
    const porque = r.pedido.tipo === 'consultar' && dados.codigo === 'DADOS_INVALIDOS'
      ? `a gamemode não conhece a consulta do /desbanir pelo ID${conexao.versaoInclude ? ` (está com a include ${conexao.versaoInclude})` : ''}: precisa da include ${VERSAO_INCLUDE_GM} e da public Althea_Consultar.`
      : explicarCodigo(dados.codigo);
    const linha = `[PonteGm] Pedido ${r.pedido._id} (${descreverComando(r.pedido)}, ${quem}${org}): ${dados.status} (${dados.codigo})${tempo} - ${porque}`;
    // Só o que deu errado aparece no console; aplicada e simulada ficam na auditoria.
    // Pausada e já banida são normais e enchiam o log (a pausa devolve tudo a cada busca);
    // limite por hora aparece uma vez por pedido.
    const repetidoDoLimite = dados.codigo === 'LIMITE_HORA' && !avisarUmaVez(`limite:${r.pedido._id}`);
    // Pausa longa (PAUSADO por mais de 15 min) vira um aviso só no Log Admin.
    require('../../jobs/alertaGamemode').registrarRespostaDaGamemode(conexao, dados.codigo);
    if (!['aplicada', 'simulada'].includes(dados.status) && !CODIGOS_SEM_LOG.includes(dados.codigo) && !repetidoDoLimite && !r.pedido.troca) log?.warn?.(linha);
    if (r.reenvio) {
      log?.warn?.(`[PonteGm] Pedido ${r.pedido._id}: TIMEOUT na primeira tentativa. Esperando 2 min por uma resposta atrasada; sem ela, consulta a conta no jogo e só reenvia se a punição não pegou.`);
    }
    if (r.atrasada) {
      require('../../services/ponteSamp/incertosGm').fecharAvisoAtrasado(client, r.pedido).catch(() => {});
      log?.warn?.(`[PonteGm] Pedido ${r.pedido._id}: a resposta (${dados.codigo}) chegou depois do TIMEOUT${segundos === null ? '' : `, ${segundos} s depois da busca`}. A gamemode "${conexao.nome}" está lenta, não quebrada:`
        + ' na gamemode, suba ALTHEA_TIMEOUT_GAMEMODE_S (ex.: 600) e baixe ALTHEA_LOTE (ex.: 3); com a include 1.0.3 o bot espera o mesmo prazo.');
    }
    if (r.segurado) {
      log?.warn?.(`[PonteGm] Pedido ${r.pedido._id}: a gamemode "${conexao.nome}" teve ${TIMEOUTS_SEGUIDOS_PARA_SEGURAR} TIMEOUTs seguidos. Reenvio automático segurado para não punir em dobro; confira no jogo e use os botões do aviso de pedido incerto. Volta sozinho quando ela responder.`);
    }
    if (dados.codigo === 'TIMEOUT_GAMEMODE') {
      log?.warn?.(`[PonteGm] Diagnóstico do pedido ${r.pedido._id}: a gamemode "${conexao.nome}" buscou o pedido`
        + `${r.pedido.entregueEm ? ` às ${new Date(r.pedido.entregueEm).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo' })}` : ''}`
        + `, a função Althea_Aplicar devolveu ALTHEA_AGUARDAR e Althea_Concluir não foi chamado com este ID${segundos === null ? '' : ` em ${segundos} s`}.`
        // Include antiga: o limite dela é 60 s (a 1.0.1 espera 180 s).
        + (conexao.versaoInclude && conexao.versaoInclude !== VERSAO_INCLUDE_GM ? ` A gamemode está com a include ${conexao.versaoInclude}${conexao.versaoInclude === '1.0.0' ? ' (limite de 60 s)' : ''}; a atual é a ${VERSAO_INCLUDE_GM}.` : '')
        + ' Causas comuns: o callback da consulta ao banco não roda (forward/public com nome errado), algum caminho (conta não achada, erro) não chama Althea_Concluir,'
        + ' ou o ID do pedido é guardado cortado. Veja o log do servidor do jogo: as linhas "[Althea]" mostram cada etapa.'
        + ' Se a resposta chega depois (pedido incerto que vira aplicado sozinho), a gamemode só está lenta: suba ALTHEA_TIMEOUT_GAMEMODE_S e baixe ALTHEA_LOTE.');
    }
  }
  if (r.alerta === 'selo') alertarSeloInvalido(client, { conexao, pedido: r.pedido }).catch(() => {});
  if (r.alerta === 'devolucoes') alertarDevolucoes(client, { pedido: r.pedido }).catch(() => {});
}

function criarApiGamemode({ client = null, log = null, limites = {}, agora = () => Date.now() } = {}) {
  const router = express.Router();
  const buscasPorConexao = criarLimitador(limites.buscas || 20, 60 * 1000);
  const resultadosPorConexao = criarLimitador(limites.resultados || 120, 60 * 1000);
  const falhasPorIp = criarLimitador(limites.falhas || 10, 60 * 1000);
  const bloqueioFalhas = new Map();
  const nonces = criarMemoriaNonces(agora);

  router.use(express.raw({ type: () => true, limit: '4kb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  // Autenticação, nesta ordem: ponte → chave mestra → query → conexão → guild/executor
  // → IP → relógio → nonce → HMAC. Toda falha é auditada e conta para o bloqueio por IP.
  router.use(async (req, res, next) => {
    try {
      const ip = ipDoCliente(req);
      if ((bloqueioFalhas.get(ip) || 0) > agora()) throw new ErroGm(429, '', 'Muitas falhas de autenticação. Aguarde.');

      const falhar = async (status, codigo, mensagem, extra = {}) => {
        if (!falhasPorIp(ip) && !((bloqueioFalhas.get(ip) || 0) > agora())) {
          bloqueioFalhas.set(ip, agora() + BLOQUEIO_IP_MS);
          if (bloqueioFalhas.size > 5000) for (const [chave, ate] of bloqueioFalhas) if (ate <= agora()) bloqueioFalhas.delete(chave);
          alertarIpBloqueado(client, { ip, guildId: extra.guildId || '', minutos: BLOQUEIO_IP_MS / 60000 }).catch(() => {});
        }
        await auditar(req, 'gm_auth_falhou', { ...extra, detalhes: { codigo, caminho: req.path, ...(extra.detalhes || {}) } });
        throw new ErroGm(status, codigo, mensagem);
      };

      if (!ponteLigada()) throw new ErroGm(403, 'PONTE_DESLIGADA', 'Ponte desligada.');
      if (!chaveMestraConfigurada()) throw new ErroGm(503, '', 'Ponte com a gamemode não configurada no Althea.');

      const { id, ts, nonce, sig } = req.query;
      if (!RE_ID.test(String(id || ''))) await falhar(401, 'CREDENCIAL', 'Credencial inválida.');
      if (!RE_TS.test(String(ts || ''))) await falhar(401, 'RELOGIO', 'Horário inválido.');
      if (!RE_NONCE.test(String(nonce || ''))) await falhar(401, 'NONCE', 'Nonce inválido.');
      if (!RE_SIG.test(String(sig || ''))) await falhar(401, 'ASSINATURA', 'Assinatura inválida.');

      const conexao = await PonteConexaoGm.findById(String(id)).lean();
      if (!conexao) await falhar(401, 'CREDENCIAL', 'Credencial inválida.');
      const extra = { guildId: conexao.guildId, detalhes: { conexaoId: String(conexao._id) } };
      if (conexao.status !== 'ativa') await falhar(403, 'REVOGADA', 'Credencial revogada.', extra);

      const servidor = await PonteServidor.findOne({ guildId: conexao.guildId, ativo: true }).lean();
      if (!servidor) await falhar(403, 'GUILD_INATIVA', 'Ponte não ativa neste servidor.', extra);

      const permitidos = (conexao.ipsPermitidos || []).map(normalizarIp);
      if (permitidos.length && !permitidos.includes(normalizarIp(ip))) await falhar(403, 'IP', 'IP não permitido para esta credencial.', extra);

      if (Math.abs(Math.floor(agora() / 1000) - Number(ts)) > JANELA_RELOGIO_S) await falhar(401, 'RELOGIO', 'Relógio fora do horário do Althea.', extra);
      const conexaoId = String(conexao._id);
      if (nonces.visto(conexaoId, String(nonce))) await falhar(401, 'NONCE', 'Nonce repetido.', extra);

      let segredo;
      try {
        segredo = decifrar(conexao.segredoCifrado);
      } catch {
        // Chave mestra trocada depois da criação: só renovando a credencial.
        log?.error?.(`Ponte gamemode: não foi possível decifrar o segredo da conexão ${conexaoId}.`);
        throw new ErroGm(503, '', 'Credencial ilegível no Althea. Peça ao dono para renovar.');
      }
      const corpo = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const dados = { metodo: req.method, caminho: req.baseUrl + req.path, ts: String(ts), nonce: String(nonce), corpo };
      if (!assinaturaConfere(segredo, dados, String(sig))) await falhar(401, 'ASSINATURA', 'Assinatura não confere.', extra);
      // Só guarda o nonce de requisição autêntica: quem não tem o segredo não consegue queimar nonces.
      nonces.guardar(conexaoId, String(nonce));

      req.gm = { conexao, servidor, segredo, corpo, ip };
      next();
    } catch (erro) {
      next(erro);
    }
  });

  const rota = (fn) => (req, res, next) => fn(req, res).catch(next);

  router.get('/pedidos', rota(async (req, res) => {
    const { conexao, servidor, segredo, ip } = req.gm;
    if (!buscasPorConexao(String(conexao._id))) throw new ErroGm(429, '', 'Muitas buscas. Aguarde.');

    const limite = Math.min(20, Math.max(1, Math.floor(Number(req.query.limite)) || 10));
    const pausado = servidor.gm?.pausado === true || conexao.pausada === true;
    // "Último contato": a gamemode busca a cada 10 s; só grava quando algo mudou ou a cada
    // 20 s (o painel considera online quem buscou nos últimos 30 s), sem uma escrita por busca.
    // prazo: o ALTHEA_TIMEOUT_GAMEMODE_S da include (1.0.3 em diante); o bot espera ele + 60 s.
    const prazo = Math.floor(Number(req.query.prazo));
    const contato = {
      ultimoIp: ip,
      versaoInclude: String(req.query.versao || '').replace(RE_VERSAO, '').slice(0, 20),
      modoTesteInformado: String(req.query.teste || '') === '1',
      prazoGamemodeS: prazo >= PRAZO_GM_MIN_S && prazo <= PRAZO_GM_MAX_S ? prazo : 0
    };
    const pedidos = pausado ? [] : await entregarPedidos({ conexao: { ...conexao, ...contato }, segredo, limite, agora: agora() });
    const mudou = Object.entries(contato).some(([campo, valor]) => conexao[campo] !== valor);
    const ultimo = conexao.ultimoContatoEm ? new Date(conexao.ultimoContatoEm).getTime() : 0;
    if (mudou || pedidos.length || agora() - ultimo >= 20 * 1000) {
      await PonteConexaoGm.updateOne({ _id: conexao._id }, { $set: { ...contato, ultimoContatoEm: new Date(agora()) } });
    }
    // A busca vazia (a cada 10 s) não entra na auditoria, senão a coleção enche.
    if (pedidos.length) {
      auditar(req, 'gm_busca', { detalhes: { conexaoId: String(conexao._id), pedidos: pedidos.map(p => p.id) } });
      // Embed da punição: "📤 entregue" em cada alvo buscado.
      PontePedidoGm.distinct('punicaoId', { _id: { $in: pedidos.map(p => p.id) } })
        .then(ids => Promise.all(ids.map(id => atualizarMensagemGm(client, id))))
        .catch(() => {});
    }

    res.json({ ok: true, agora: Math.floor(agora() / 1000), pausado, pedidos });
  }));

  router.post('/resultados/:pedidoId', rota(async (req, res) => {
    const { conexao, corpo } = req.gm;
    if (!resultadosPorConexao(String(conexao._id))) throw new ErroGm(429, '', 'Muitos resultados. Aguarde.');
    if (corpo.length > MAX_CORPO_RESULTADO) throw new ErroGm(413, '', 'Corpo grande demais.');

    let json;
    try {
      json = JSON.parse(corpo.toString('utf8'));
    } catch {
      throw new ErroGm(400, '', 'JSON inválido.');
    }
    const dados = lerResultado(json);
    if (dados.erro) throw new ErroGm(400, '', dados.erro);

    const r = await registrarResultado({ client, conexao, pedidoId: req.params.pedidoId, dados, agora: agora() });
    if (r.http === 404) {
      log?.warn?.(`[PonteGm] Gamemode "${conexao.nome}" mandou resultado de um pedido que não é dela ou não existe: ${req.params.pedidoId} (${dados.status}/${dados.codigo}). Confira se a gamemode repassa o ID do pedido sem cortar.`);
      throw new ErroGm(404, '', 'Pedido não encontrado nesta conexão.');
    }
    if (r.http === 409) {
      log?.warn?.(`[PonteGm] Gamemode "${conexao.nome}" mandou outro resultado (${dados.status}/${dados.codigo}) para o pedido ${req.params.pedidoId}, que já estava fechado. Ignorado.`);
      throw new ErroGm(409, '', 'O pedido já tem outro resultado.');
    }

    if (r.novo) {
      await auditar(req, 'gm_resultado', {
        punicaoId: r.pedido.punicaoId,
        contaId: String(dados.conta || r.pedido.conta || ''),
        nick: dados.nome || r.pedido.nick || '',
        detalhes: { conexaoId: String(conexao._id), pedidoId: String(r.pedido._id), status: dados.status, codigo: dados.codigo }
      });
    }
    if (r.alerta === 'selo') {
      // Selo recusado pela gamemode: ela já pausou do lado dela; aqui a conexão pausa também.
      await PonteConexaoGm.updateOne({ _id: conexao._id }, { $set: { pausada: true } });
      await auditar(req, 'gm_selo_invalido', { punicaoId: r.pedido.punicaoId, detalhes: { conexaoId: String(conexao._id), pedidoId: String(r.pedido._id) } });
    }
    efeitosDoResultado({ client, log, conexao, r, dados, agora: agora() });
    res.json({ ok: true });
  }));

  router.use((req, res) => res.status(404).json({ ok: false, erro: 'Rota não encontrada.' }));

  router.use((erro, req, res, next) => {
    const status = erro.status
      || (erro.type === 'entity.too.large' ? 413 : null)
      || 500;
    if (status >= 500 && status !== 503) log?.error?.(`Erro na API da gamemode (${req.method} ${req.path}): ${erro.stack || erro.message}`);
    res.status(status).json({ ok: false, ...(erro.codigo ? { codigo: erro.codigo } : {}), erro: status === 500 ? 'Erro interno.' : erro.message });
  });

  return router;
}

module.exports = { criarApiGamemode, efeitosDoResultado };
