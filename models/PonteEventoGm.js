const mongoose = require('mongoose');
const { modelSecundario } = require('../utils/persistencia');

// Eventos da API da gamemode em Rust (ALTHEA 2.0, projeto ../althea-rs): o Rust grava o pedido e deixa
// aqui o que depende do Discord e do site, e o Node faz (services/ponteSamp/eventosGm.js).
//   entregues:    punicaoIds buscados (embed "📤 entregue");
//   resultado:    pedidoId, novo, alerta, reenviarApos, segurado, atrasada e dados (o resultado lido);
//   ip_bloqueado: ip, minutos (alerta no canal da ponte).
const ponteEventoGmSchema = new mongoose.Schema({
  tipo: { type: String, enum: ['entregues', 'resultado', 'ip_bloqueado'], required: true },
  guildId: { type: String, default: '' },
  conexaoId: { type: mongoose.Schema.Types.ObjectId, default: null },
  pedidoId: { type: mongoose.Schema.Types.ObjectId, default: null },
  punicaoId: { type: mongoose.Schema.Types.ObjectId, default: null },
  punicaoIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined },
  novo: { type: Boolean, default: false },
  alerta: { type: String, default: null },
  reenviarApos: { type: Date, default: null },
  segurado: { type: Boolean, default: false },
  atrasada: { type: Boolean, default: false },
  dados: { type: mongoose.Schema.Types.Mixed, default: null },
  ip: { type: String, default: '' },
  minutos: { type: Number, default: 0 },
  criadoEm: { type: Date, default: Date.now },
  // Quem está processando (o worker pega um de cada vez) e até quando.
  processandoAte: { type: Date, default: null },
  // Quando os avisos no Discord saíram (uma vez por evento, mesmo repetido).
  efeitosEm: { type: Date, default: null },
  processadoEm: { type: Date, default: null },
  tentativas: { type: Number, default: 0 },
  erro: { type: String, default: '' }
});
// Fila: os ainda não processados, do mais antigo para o mais novo.
ponteEventoGmSchema.index({ processadoEm: 1, criadoEm: 1 });

module.exports = modelSecundario('PonteEventoGm', ponteEventoGmSchema, 'ponteeventosgm');
