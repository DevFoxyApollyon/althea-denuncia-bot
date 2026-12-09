const test = require('node:test');
const assert = require('node:assert/strict');
const { fecharConexoes } = require('./helpers/env');

test.after(fecharConexoes);

const { interactionHasRole, criarTopicoPrivado } = require('../commands/denuncia');

test('verificação de cargo aceita membros em cache e membros da API', async () => {
  const cachedMemberInteraction = {
    member: { roles: { cache: { has: roleId => roleId === 'cargo-1' } } }
  };
  const apiMemberInteraction = {
    member: { roles: ['cargo-1'] }
  };

  assert.equal(await interactionHasRole(cachedMemberInteraction, 'cargo-1'), true);
  assert.equal(await interactionHasRole(apiMemberInteraction, 'cargo-1'), true);
});

test('verificação de cargo busca o membro quando interaction.member é nulo', async () => {
  let fetchedUserId;
  const interaction = {
    member: null,
    user: { id: 'usuario-1' },
    guild: {
      members: {
        fetch: async userId => {
          fetchedUserId = userId;
          return { roles: { cache: { has: roleId => roleId === 'cargo-1' } } };
        }
      }
    }
  };

  assert.equal(await interactionHasRole(interaction, 'cargo-1'), true);
  assert.equal(fetchedUserId, 'usuario-1');
});

test('tópico privado: põe denunciante e acusados; se o Discord recusar alguém, apaga e volta para público', async () => {
  const { ChannelType } = require('discord.js');
  const criarCanal = (falharEm = null) => {
    const registro = { criados: [], adicionados: [], apagados: 0 };
    const canal = {
      registro,
      threads: {
        async create(opcoes) {
          registro.criados.push(opcoes);
          return {
            members: {
              async add(id) {
                if (id === falharEm) throw Object.assign(new Error('Missing Access'), { code: 50001 });
                registro.adicionados.push(id);
              }
            },
            async delete() { registro.apagados += 1; }
          };
        }
      }
    };
    return canal;
  };

  const ok = criarCanal();
  const topico = await criarTopicoPrivado(ok, 'Denúncia: 1039', ['1', '2', '2']);
  assert.ok(topico);
  assert.equal(ok.registro.criados[0].type, ChannelType.PrivateThread);
  assert.equal(ok.registro.criados[0].invitable, false);
  assert.deepEqual(ok.registro.adicionados, ['1', '2']);

  // Acusado que não vê o canal fica de fora; o tópico continua privado.
  const acusadoSemAcesso = criarCanal('2');
  const avisoOriginal = console.warn;
  console.warn = () => {};
  try {
    assert.ok(await criarTopicoPrivado(acusadoSemAcesso, 'Denúncia: 1039', ['1', '2']));
  } finally {
    console.warn = avisoOriginal;
  }
  assert.deepEqual(acusadoSemAcesso.registro.adicionados, ['1']);
  assert.equal(acusadoSemAcesso.registro.apagados, 0);

  // Denunciante recusado: apaga e volta para público.
  const falha = criarCanal('1');
  console.warn = () => {};
  try {
    assert.equal(await criarTopicoPrivado(falha, 'Denúncia: 1039', ['1', '2']), null);
  } finally {
    console.warn = avisoOriginal;
  }
  assert.equal(falha.registro.apagados, 1);


  const semPermissao = { threads: { async create() { throw new Error('Missing Permissions'); } } };
  console.warn = () => {};
  try {
    assert.equal(await criarTopicoPrivado(semPermissao, 'x', ['1']), null);
  } finally {
    console.warn = avisoOriginal;
  }
});

test('status da denúncia: a linha em branco do fim continua no fim', () => {
  const { atualizarTextoDeStatus } = require('../utils/atualizarStatus');
  const original = '|| <@1> ||\n➱ **Denunciante**: `1039`\n➱ **Tópico**: <#9>\n➱ **Status**: `Pendente`\n⠀';
  assert.equal(atualizarTextoDeStatus(original, 'aceita'), '|| <@1> ||\n➱ **Denunciante**: `1039`\n➱ **Tópico**: <#9>\n➱ **Status**: `Aceita ✅`\n⠀');
  // Sem a linha em branco, nada muda no formato de sempre.
  assert.equal(atualizarTextoDeStatus('➱ **Motivo**: `x`\n➱ **Status**: `Pendente`', 'recusada'), '➱ **Motivo**: `x`\n➱ **Status**: `Recusada ❌`');
});

test('tópico privado: acusado identificado depois da abertura entra no tópico', async () => {
  const { ChannelType } = require('discord.js');
  const { porNoTopicoPrivado } = require('../utils/restricaoTopicos');
  const adicionados = [];
  const privado = { type: ChannelType.PrivateThread, members: { async add(id) { if (id === '300000000000000003') throw new Error('Unknown Member'); adicionados.push(id); } } };
  assert.equal(await porNoTopicoPrivado(privado, ['300000000000000001', '300000000000000001', 'conta-1039', '300000000000000003']), 1);
  assert.deepEqual(adicionados, ['300000000000000001']);
  const publico = { type: ChannelType.PublicThread, members: { async add() { throw new Error('não deveria'); } } };
  assert.equal(await porNoTopicoPrivado(publico, ['300000000000000001']), 0);
});

test('aceite com acusado fora do banco: abre tópico público na mensagem do canal', async () => {
  const { ChannelType } = require('discord.js');
  const { abrirTopicoPublicoDoAceite } = require('../Handlers/statusDenuncia/acoesStatus');
  const enviados = [];
  let criado = null;
  const mensagem = {
    hasThread: false,
    async startThread(opcoes) { criado = opcoes; return { async send(payload) { enviados.push(payload); } }; }
  };
  const canais = {
    '900000000000000001': { type: ChannelType.PrivateThread },
    '900000000000000002': { messages: { async fetch() { return mensagem; } } }
  };
  const client = { channels: { async fetch(id) { return canais[id]; } } };
  const denuncia = { threadId: '900000000000000001', channelId: '900000000000000002', messageId: '1', denunciante: '1039' };

  assert.ok(await abrirTopicoPublicoDoAceite(client, denuncia, { acusadoId: '1039+2471', motivo: 'RDM', dataPunicao: '01/11/2026', staff: '<@5>' }));
  assert.equal(criado.name, 'Denúncia: 1039 (decisão)');
  assert.match(enviados[0].content, /Denúncia aceita/);
  assert.match(enviados[0].content, /`1039\+2471`/);
  assert.match(enviados[0].content, /RDM/);

  // Tópico público (ou mensagem que já tem tópico): não abre outro.
  canais['900000000000000001'] = { type: ChannelType.PublicThread };
  assert.equal(await abrirTopicoPublicoDoAceite(client, denuncia, { acusadoId: '1', motivo: 'x', dataPunicao: 'x' }), null);
});

test('reivindicar: staff não pega denúncia em que é parte nem contra quem a denunciou', async () => {
  const Denuncia = require('../models/Denuncia');
  const { conflitoDeInteresse } = require('../Handlers/statusDenuncia/reivindicar');
  const staff = '500000000000000001';
  const denuncia = { guildId: '1', criadoPor: '500000000000000002', acusadoUserIds: ['500000000000000003'] };

  const existsOriginal = Denuncia.exists;
  let filtro = null;
  try {
    Denuncia.exists = async (f) => { filtro = f; return null; };
    assert.match(await conflitoDeInteresse({ ...denuncia, criadoPor: staff }, staff), /denunciante/);
    assert.match(await conflitoDeInteresse({ ...denuncia, acusadoUserIds: [staff] }, staff), /acusado/);
    assert.equal(await conflitoDeInteresse(denuncia, staff), null);
    assert.deepEqual(filtro.criadoPor, { $in: ['500000000000000003'] });
    assert.equal(filtro.acusadoUserIds, staff);

    Denuncia.exists = async () => ({ _id: 'x' });
    assert.match(await conflitoDeInteresse(denuncia, staff), /denunciou você/);
    // Sem acusado identificado não há o que conferir no banco.
    assert.equal(await conflitoDeInteresse({ ...denuncia, acusadoUserIds: [] }, staff), null);
  } finally {
    Denuncia.exists = existsOriginal;
  }
});

test('tópico privado: canais da staff recebem o link da mensagem principal e o botão de entrar', async () => {
  const { ChannelType } = require('discord.js');
  const { manageStatusMessages } = require('../Handlers/statusDenuncia/mensagensStatus');
  const criarCanal = (id, extra = {}) => {
    const enviados = [];
    return {
      id, enviados, ...extra,
      isTextBased: () => true,
      messages: { async fetch() { return { size: 0, find: () => undefined }; } },
      async send(payload) {
        const mensagem = { id: `m${enviados.length}`, payload, async edit(novo) { mensagem.editado = novo; } };
        enviados.push(mensagem);
        return mensagem;
      }
    };
  };
  const logs = criarCanal('700000000000000001');
  const analise = criarCanal('700000000000000002');
  const topico = criarCanal('700000000000000003', {
    type: ChannelType.PrivateThread,
    guild: { id: '700000000000000009', channels: { async fetch(id) { return id === analise.id ? analise : null; } } }
  });
  const denuncia = { channelId: '700000000000000004', messageId: '700000000000000005', acusado: '1039', motivo: 'RDM' };
  const principal = 'https://discord.com/channels/700000000000000009/700000000000000004/700000000000000005';

  await manageStatusMessages(topico, 'analise', '<@1>', {
    messageUrl: 'https://discord.com/channels/x/700000000000000003/1', logsChannel: logs, analysisChannelId: analise.id, denuncia
  });
  const botaoDe = (componentes) => componentes.map(linha => linha.toJSON().components[0].custom_id);
  assert.ok(logs.enviados[0].payload.content.includes(principal));
  assert.deepEqual(botaoDe(logs.enviados[0].payload.components), ['entrar_topico:700000000000000003']);
  assert.ok(analise.enviados[0].payload.includes(principal));
  assert.deepEqual(botaoDe(analise.enviados[0].editado.components), ['entrar_topico:700000000000000003']);
  // Em análise: a mensagem do tópico também leva o link para compartilhar.
  assert.match(topico.enviados.at(-1).payload, /em análise por[\s\S]*Link para compartilhar:\*\* https:\/\/discord\.com\/channels\/700000000000000009\/700000000000000004\/700000000000000005/);

  // Aceita: "Entrar no tópico" ao lado de Aceitar e Recusar no Log Admin.
  await manageStatusMessages(topico, 'aceita', '<@1>', { messageUrl: 'x', logsChannel: logs, denuncia, acusadoId: '1039', motivo: 'RDM', dataPunicao: '01/11' });
  const linhaDoLog = logs.enviados.at(-1).payload.components;
  assert.equal(linhaDoLog.length, 1);
  assert.deepEqual(linhaDoLog[0].toJSON().components.map(botao => botao.custom_id),
    ['log_aceitar_700000000000000005', 'log_recusar_700000000000000005', 'entrar_topico:700000000000000003']);

  await manageStatusMessages(topico, 'recusada', '<@1>', { messageUrl: 'x', denuncia });
  assert.match(topico.enviados.at(-1).payload, /Link para compartilhar:\*\* https:\/\/discord\.com\/channels\/700000000000000009\/700000000000000004\/700000000000000005/);
});

test('relatório de punições: botão Entrar no tópico só com tópico privado', () => {
  const { montarMensagemGm } = require('../services/ponteSamp/discordGm');
  const base = { _id: 'p1', status: 'aplicada', alvos: [], msgDiscord: {}, mensagens: { topicoId: '700000000000000003' } };
  const ids = (msg) => msg.components.flatMap(linha => linha.toJSON().components.map(botao => botao.custom_id));
  assert.deepEqual(ids(montarMensagemGm({ ...base, mensagens: { ...base.mensagens, topicoPrivado: true } }, [], {})), ['entrar_topico:700000000000000003']);
  assert.deepEqual(ids(montarMensagemGm(base, [], {})), []);
});

test('tópico privado: o cargo escolhido ganha "Gerenciar tópicos" no canal, uma vez só', async () => {
  const { PermissionFlagsBits } = require('discord.js');
  const { liberarTopicosPrivadosParaCargos } = require('../commands/denuncia');
  const editados = [];
  const jaLiberado = { allow: { has: (flag) => flag === PermissionFlagsBits.ManageThreads || flag === PermissionFlagsBits.ViewChannel } };
  const canal = {
    id: '1',
    permissionOverwrites: {
      cache: new Map([['300000000000000002', jaLiberado]]),
      async edit(id, permissoes) { editados.push([id, permissoes]); }
    }
  };
  const liberados = await liberarTopicosPrivadosParaCargos(canal, ['300000000000000001', '300000000000000002', '', undefined, '300000000000000001']);
  assert.equal(liberados, 1);
  assert.deepEqual(editados, [['300000000000000001', { ViewChannel: true, ManageThreads: true }]]);

  const semPermissao = { id: '1', permissionOverwrites: { cache: new Map(), async edit() { throw new Error('Missing Permissions'); } } };
  const avisoOriginal = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await liberarTopicosPrivadosParaCargos(semPermissao, ['300000000000000001']), 0);
  } finally {
    console.warn = avisoOriginal;
  }
});

test('Add Player: põe no tópico privado mesmo já estando na lista e diz por que falhou', async () => {
  const { ChannelType } = require('discord.js');
  const { colocarNoTopico } = require('../Handlers/statusDenuncia/adicionarJogador');
  const canal = (membros, erroCode) => ({
    id: 't', type: ChannelType.PrivateThread,
    members: {
      fetch: async (id) => (membros.includes(id) ? { id } : Promise.reject(new Error('Unknown Member'))),
      add: async () => { if (erroCode) throw Object.assign(new Error('x'), { code: erroCode }); }
    }
  });
  assert.deepEqual(await colocarNoTopico(canal(['1416617922884796417']), '1416617922884796417'), { jaEstava: true });
  assert.deepEqual(await colocarNoTopico(canal([]), '1416617922884796417'), { ok: true });
  assert.match((await colocarNoTopico(canal([], 10007), '1416617922884796417')).motivo, /não está mais no servidor/);
  assert.match((await colocarNoTopico(canal([], 50013), '1416617922884796417')).motivo, /sem permissão/);
  assert.deepEqual(await colocarNoTopico({ type: ChannelType.PublicThread }, '1'), {});
});

test('mensagem de aceite: "Abrir Ticket" ao lado do "Corrigir dados" só com a integração de tickets ligada', () => {
  const { createCorrectionButtonRow } = require('../Handlers/corrigirHandler');
  const rotulos = (config) => createCorrectionButtonRow(config).toJSON().components.map(b => b.custom_id);
  assert.deepEqual(rotulos(), ['corrigir_denuncia_aceita']);
  assert.deepEqual(rotulos({ channels: { ponteTickets: '123' } }), ['corrigir_denuncia_aceita', 'abrir_ticket_denuncia']);
  assert.deepEqual(rotulos({ channels: { ponteTickets: '123' }, botaoTicketRevisao: false }), ['corrigir_denuncia_aceita']);
});

test('formulário de punição (modalPunicao.js): sem a denúncia guardada, avisa; com data errada, recusa', async () => {
  const { handlePunishmentModal, denunciasMap } = require('../Handlers/statusDenuncia/acoesStatus');
  const respostas = [];
  const interacao = (campos) => ({
    user: { id: '42' }, guild: { id: '1' }, deferred: false, replied: false,
    isModalSubmit: () => true, isRepliable: () => true,
    deferReply: async function () { this.deferred = true; },
    editReply: async (p) => { respostas.push(typeof p === 'string' ? p : p.content); },
    reply: async (p) => { respostas.push(typeof p === 'string' ? p : p.content); },
    followUp: async (p) => { respostas.push(typeof p === 'string' ? p : p.content); },
    fields: { getTextInputValue: (id) => campos[id] ?? '' }
  });
  await handlePunishmentModal(interacao({}));
  assert.match(respostas.at(-1), /Dados da denúncia não encontrados/);

  denunciasMap.set('42', { denuncia: { _id: 'x' }, messageUrl: '' });
  await handlePunishmentModal(interacao({ acusadoId: '123', motivo: 'RDM', data: '2026-11-30' }));
  assert.match(respostas.at(-1), /Formato de data inválido/);
  denunciasMap.delete('42');
});

test('espelho: anexo pequeno é copiado; vídeo grande vai como link da mensagem', async () => {
  const { enviarAnexosEspelho } = require('../Handlers/messageEvents');
  const enviados = [];
  const espelho = { guild: { premiumTier: 3 }, send: async (p) => { enviados.push(p); return {}; } };
  const anexos = new Map([
    ['1', { id: '1', name: 'print.png', size: 2 * 1024 * 1024, url: 'https://cdn/print.png' }],
    ['2', { id: '2', name: 'clip.mp4', size: 60 * 1024 * 1024, url: 'https://cdn/clip.mp4' }]
  ]);
  const mensagem = { url: 'https://discord.com/channels/1/2/3', attachments: anexos };
  await enviarAnexosEspelho(espelho, mensagem, { warn: () => {} });
  assert.equal(enviados.length, 2);
  assert.equal(enviados[0].files?.[0]?.name, 'print.png', 'pequeno: copiado');
  assert.equal(enviados[1].files, undefined, 'grande: sem cópia');
  assert.match(enviados[1].content, /clip\.mp4.*60\.0 MB.*discord\.com\/channels\/1\/2\/3/);
});

test('anexo do formulário maior que o limite do servidor: vai o link, sem baixar o arquivo', async () => {
  const { enviarAnexosNoTopico } = require('../commands/denuncia');
  const enviados = [];
  const topico = { guild: { premiumTier: 3 }, send: async (p) => { enviados.push(p); return {}; } };
  const autor = { id: '77', toString: () => '<@77>' };
  await enviarAnexosNoTopico(topico, [
    { id: '1', name: 'Desktop.mp4', size: 151.8 * 1048576, url: 'https://cdn/desktop.mp4' },
    { id: '2', name: 'print.png', size: 1048576, url: 'https://cdn/print.png' }
  ], autor);
  assert.equal(enviados.length, 2);
  assert.equal(enviados[0].files, undefined, 'grande: sem reenviar o arquivo');
  assert.match(enviados[0].content, /Desktop\.mp4.*151\.8 MB.*100 MB[\s\S]*https:\/\/cdn\/desktop\.mp4/);
  assert.equal(enviados[1].files[0].name, 'print.png', 'pequeno: reenviado');
});
