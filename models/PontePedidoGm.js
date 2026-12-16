const mongoose = require('mongoose');
const { modelSecundario } = require('../utils/persistencia');
const { TIPOS_GM, STATUS_PEDIDO_GM } = require('../services/ponteSamp/constantes');

const pessoaSchema = new mongoose.Schema({
  id: { type: String, default: '' },
  nome: { type: String, default: '' },
  em: { type: Date, default: Date.now }
}, { _id: false });

// Pedido enviado à gamemode: um por alvo da punição, em cada rodada.
// "Reenviar" (incerto não aplicado) cria outro pedido com rodada + 1.
const pontePedidoGmSchema = new mongoose.Schema({
  punicaoId: { type: mongoose.Schema.Types.ObjectId, ref: 'PontePunicao', required: true },
  alvoId: { type: mongoose.Schema.Types.ObjectId, required: true },
  rodada: { type: Number, default: 1, min: 1 },
  denunciaId: { type: mongoose.Schema.Types.ObjectId, ref: 'Denuncia', default: null },
  guildId: { type: String, required: true },
  // Conexão que recebeu o pedido (preenchida na entrega).
  conexaoId: { type: mongoose.Schema.Types.ObjectId, ref: 'PonteConexaoGm', default: null },
  // Campos que vão para a gamemode, já no formato do protocolo.
  tipo: { type: String, enum: TIPOS_GM, required: true },
  conta: { type: Number, default: 0, min: 0, max: 999999999 },
  nick: { type: String, default: '' },
  tempo: { type: Number, default: 0, min: 0 },
  avisos: { type: Number, default: 0, min: 0 },
  somar: { type: Boolean, default: false },
  motivo: { type: String, required: true, maxlength: 60 },
  aprovadoPor: { type: String, required: true, maxlength: 24 },
  teste: { type: Boolean, default: true },
  confirmadoPor: { type: [pessoaSchema], default: [] },
  status: { type: String, enum: STATUS_PEDIDO_GM, default: 'aprovado' },
  codigo: { type: String, default: '' },
  // Unix (s) do momento da entrega; entra no selo.
  emitidoEm: { type: Number, default: 0 },
  entregueEm: { type: Date, default: null },
  // Segunda tentativa criada sozinha depois de um TIMEOUT (só uma por alvo).
  reenvioAutomatico: { type: Boolean, default: false },
  // TIMEOUT na primeira tentativa: espera uma resposta atrasada até esta hora antes de reenviar.
  reenviarApos: { type: Date, default: null },
  // Antes de reenviar, o bot consulta a conta (pedido "consultar"): banida/presa = já aplicou.
  // consultaPedidoId: no pedido original; verificaPedidoId: na consulta, o pedido que ela confere.
  consultaPedidoId: { type: mongoose.Schema.Types.ObjectId, default: null },
  verificaPedidoId: { type: mongoose.Schema.Types.ObjectId, default: null },
  // Reenvio pedido pela staff (botão): quem pediu. A consulta da conta decide se reenvia.
  reenvioPedidoPor: { type: { id: String, nome: String, em: Date }, default: null },
  // Quando a gamemode respondeu e quantos segundos levou desde a entrega.
  respondidoEm: { type: Date, default: null },
  segundosResposta: { type: Number, default: null },
  // Entregue sem resposta depois disso vira "incerto".
  leaseAte: { type: Date, default: null },
  // Prazo (s) que o bot deu à gamemode nesta entrega (o da include + 60 s de folga).
  leaseS: { type: Number, default: null },
  entregas: { type: Number, default: 0 },
  devolucoes: { type: Number, default: 0 },
  resultado: {
    nome: { type: String, default: '' },
    organizacao: { type: String, default: '' },
    conta: { type: Number, default: 0 },
    // Só na consulta (/desbanir pelo ID): situação da conta no jogo.
    banido: { type: Boolean, default: null },
    preso: { type: Boolean, default: null },
    avisos: { type: Number, default: null }
  },
  // Aviso do incerto no Log Admin (um por pedido), com os botões de resolver.
  alertaIncertoEm: { type: Date, default: null },
  mensagemIncerto: {
    canalId: { type: String, default: '' },
    msgId: { type: String, default: '' }
  },
  // O mesmo aviso no Relatório de punições (quando é outro canal que o Log Admin).
  mensagemIncertoRelatorio: {
    canalId: { type: String, default: '' },
    msgId: { type: String, default: '' }
  },
  // Quem resolveu um incerto pelos botões do Log Admin.
  resolvidoPor: {
    id: { type: String, default: '' },
    nome: { type: String, default: '' },
    em: { type: Date, default: null }
  },
  // Troca de motivo de um ban que já existe (services/ponteSamp/trocaDeBan.js): o bot desbane e
  // bane de novo com o total de dias e o motivo novo, em vez de pedir para somar.
  // troca: o desbanir dessa troca (não vai para o Relatório) ou o ban que vem depois dele.
  troca: { type: Boolean, default: false },
  // Ban "aguardando": o desbanir que ele espera terminar.
  esperaPedidoId: { type: mongoose.Schema.Types.ObjectId, default: null },
  // Se o desbanir não der certo, o ban sai como antes: só os dias novos, somando, com o motivo só dele.
  seDesbanirFalhar: {
    tempo: { type: Number, default: null },
    somar: { type: Boolean, default: null },
    motivo: { type: String, default: '' }
  },
  // Troca: motivo do ban que estava no jogo antes (o "motivo" deste já junta o anterior com o novo).
  motivoAnterior: { type: String, default: '' },
  // Ban de correção pelo painel (bans somados com o motivo antigo) e quando um ban foi corrigido.
  correcao: { type: Boolean, default: false },
  corrigidoEm: { type: Date, default: null },
  criadoEm: { type: Date, default: Date.now }
});
// Troca de motivo: o ban que espera um desbanir.
pontePedidoGmSchema.index({ esperaPedidoId: 1 }, { sparse: true });
// Histórico de bans e desbanimentos de uma conta (ban ativo do bot).
pontePedidoGmSchema.index({ guildId: 1, conta: 1, respondidoEm: 1 });

pontePedidoGmSchema.index({ punicaoId: 1, alvoId: 1, rodada: 1 }, { unique: true });
pontePedidoGmSchema.index({ guildId: 1, status: 1, criadoEm: 1 });
pontePedidoGmSchema.index({ status: 1, leaseAte: 1 });
// Painel da ponte: pedidos recentes (todos ou de um servidor), mais novos primeiro.
pontePedidoGmSchema.index({ criadoEm: -1 });
pontePedidoGmSchema.index({ guildId: 1, criadoEm: -1 });
// Status ao vivo (a cada 15 s): tempo de resposta da gamemode nas últimas 24 h.
pontePedidoGmSchema.index({ guildId: 1, respondidoEm: -1 });
// TIMEOUTs seguidos de uma gamemode (segura o reenvio automático): últimas respostas da conexão.
pontePedidoGmSchema.index({ conexaoId: 1, respondidoEm: -1 });

module.exports = modelSecundario('PontePedidoGm', pontePedidoGmSchema, 'pontepedidosgm');
