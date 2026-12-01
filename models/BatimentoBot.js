const mongoose = require('mongoose');
const { modelSecundarioPermanente } = require('../utils/persistencia');

// Um documento só: o bot grava "estou vivo" a cada minuto. Ao ligar, se a execução anterior
// não marcou a saída, ela caiu sem avisar (memória, hospedagem) — e fica registrada.
const quedaSchema = new mongoose.Schema({
  em: Date,          // último batimento antes da queda (a queda foi até 1 min depois)
  iniciadoEm: Date,  // quando aquela execução tinha ligado
  rssMb: Number,
  atividade: String
}, { _id: false });

const batimentoSchema = new mongoose.Schema({
  _id: { type: String, default: 'bot' },
  iniciadoEm: Date,
  vivoEm: Date,
  rssMb: Number,
  atividade: { type: String, default: '' },
  encerradoEm: { type: Date, default: null },
  motivoSaida: { type: String, default: '' },
  quedas: { type: [quedaSchema], default: [] }
});

module.exports = modelSecundarioPermanente('BatimentoBot', batimentoSchema);
