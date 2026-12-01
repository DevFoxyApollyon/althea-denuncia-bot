// Formulário de punição do aceite (tipo, tempo, motivo): grava a decisão, avisa o acusado e
// manda para a ponte. Saiu de acoesStatus.js; as funções que continuam lá são carregadas
// dentro da função, para os dois arquivos não dependerem um do outro ao carregar.
const { EmbedBuilder, MessageFlags } = require('discord.js');
const { sincronizarBotoes } = require('./botoesStatus');
const Denuncia = require('../../models/Denuncia');
const { LogManager } = require('../LogManager');
const { getBrasiliaDate, formatTimeBR } = require('../../utils/dateUtils');
const { inserirFeedbackMenu } = require('../../utils/feedback');
const { atualizarStatusNaMensagem } = require('../../utils/atualizarStatus');
const { registrarTopicoRestrito, porNoTopicoPrivado } = require('../../utils/restricaoTopicos');
const { getConfig: getCachedConfig } = require('../../utils/configCache');
const { safeDefer, safeReplyOrEdit, statusConfig, sendReanaliseNotice, manageStatusMessages } = require('./mensagensStatus');
const { Logger } = require('../../utils/logger');
const { CODIGOS_ESPERADOS: DM_IGNORED_CODES, dmPausada, registrarErroDeDM, avisosExtrasLigados } = require('../../utils/dmSegura');

const log = new Logger({ tag: 'HandlerStatusButton', debug: false });

async function handlePunishmentModal(interaction) {
  const { abrirTopicoPublicoDoAceite, registrarAcaoModerador, updateDenunciaStatus, denunciasMap } = require('./acoesStatus');
  const denunciaData = denunciasMap.get(interaction.user.id);

  try {
    if (!interaction.isModalSubmit()) return;
    await safeDefer(interaction, true);
    await safeReplyOrEdit(interaction, { content: '⏳ Processando aceitação...' });

    if (!denunciaData) {
      return await safeReplyOrEdit(interaction, {
        content: '❌ Dados da denúncia não encontrados. Tente novamente.',
        flags: [MessageFlags.Ephemeral],
      });
    }
  
    const { denuncia, messageUrl } = denunciaData;
    // Vários IDs: "+", vírgula, espaço, barra ou "e" viram "708579+8285" (a ponte lê pelo "+").
    const digitado = interaction.fields.getTextInputValue('acusadoId');
    const acusadoId = require('../../services/ponteSamp/validacao').separarContas(digitado).join('+') || String(digitado).trim();
    const motivo = interaction.fields.getTextInputValue('motivo');
    const dataPunicao = interaction.fields.getTextInputValue('data');

    const dateRegex = /^(0[1-9]|[12][0-9]|3[01])\/(0[1-9]|1[0-2])\/\d{4}$/;
    if (!dateRegex.test(dataPunicao)) {
      return await safeReplyOrEdit(interaction, {
        content: '❌ Formato de data inválido. Use o formato: DD/MM/YYYY',
        flags: [MessageFlags.Ephemeral],
      });
    }

    const config = await getCachedConfig(interaction.guild.id);
    const logsChannel = config?.channels?.logs
      ? interaction.client.channels.cache.get(config.channels.logs)
      : null;

    const idsAceitos = String(acusadoId).split('+').map((id) => id.trim()).filter(Boolean);
    let acceptedUserIds = [];
    let teveIdAusente = false;
    let usuariosAceitos = [];

    try {
      usuariosAceitos = await Promise.all(
        idsAceitos.map(async (id) => {
          const usuarioAceito = await require('../../models/Usuario').findOne({
            guildId: interaction.guild.id,
            conta: id,
          }).sort({ updatedAt: -1 });
          if (!usuarioAceito?.userId) {
            teveIdAusente = true;
            return null;
          }
          return String(usuarioAceito.userId);
        })
      );
      acceptedUserIds = [...new Set(usuariosAceitos.filter(Boolean))];
    } catch (_) {
      teveIdAusente = true;
      acceptedUserIds = [];
    }

    const usuarioAceitoIds = [
      ...(denuncia.acusadoUserIds || []),
      ...acceptedUserIds,
    ].filter(Boolean);
    const restritoParticipacaoAceita = usuarioAceitoIds.length > 0 && !teveIdAusente;

    // Cada acusado identificado é mencionado na mensagem do aceite: a menção avisa
    // a pessoa e, em tópico privado, também a coloca nele.
    const acusadoTexto = idsAceitos
      .map((id, indice) => (usuariosAceitos[indice] ? `${id} <@${usuariosAceitos[indice]}>` : id))
      .join(' + ') || acusadoId;

    const logMessage = await manageStatusMessages(interaction.channel, 'aceita', interaction.user, {
      acusadoId,
      acusadoTexto,
      motivo,
      dataPunicao,
      messageUrl,
      logChannelId: config?.channels?.logs,
      logsChannel,
      previousStatus: denuncia.status,
      logMessageId: denuncia.logMessageId,
      analysisChannelId: denuncia.analysisChannelId || config?.channels?.analysis,
      analysisMessageId: denuncia.analysisMessageId,
      denuncia,
    });

    await registrarAcaoModerador(interaction.user.id, 'aceita', denuncia._id, interaction.guild.id);

    const acusadoUserIdsFinal = [...new Set(usuarioAceitoIds)];

    await updateDenunciaStatus(denuncia._id, {
      status: 'aceita',
      staffId: interaction.user.id,
      motivoEdicao: motivo,
      acusadoId,
      motivoAceite: motivo,
      dataPunicao,
      logMessageId: logMessage?.logMessage ? logMessage.logMessage.id : denuncia.logMessageId || null,
      acusadoUserIds: acusadoUserIdsFinal,
      restritoParticipacao: restritoParticipacaoAceita,
    });

    registrarTopicoRestrito(denuncia.threadId, denuncia.criadoPor, acusadoUserIdsFinal, restritoParticipacaoAceita);
    // Acusado identificado só no aceite também entra no tópico privado.
    await porNoTopicoPrivado(interaction.channel, acusadoUserIdsFinal);
    // Algum acusado fora do banco: a decisão fica num tópico público na mensagem do canal.
    if (teveIdAusente) await abrirTopicoPublicoDoAceite(interaction.client, denuncia, { acusadoId, motivo, dataPunicao, staff: `${interaction.user}` });

    const logManager = new LogManager(interaction.client, config);
    const logEmbed = await logManager.createLogEmbed('aceita', interaction.user, interaction.channel.id);

    if (config?.channels?.log) {
      const logChannel = interaction.client.channels.cache.get(config.channels.log);
      if (logChannel) await logChannel.send({ embeds: [logEmbed] });
    }

    try {
      const userId = denuncia.criadoPor;
      if (dmPausada()) {
        // O Discord bloqueou as DMs do bot: não insiste.
      } else if (userId && typeof userId === 'string' && userId !== 'null' && userId !== 'undefined') {
        const denunciante = await interaction.client.users.fetch(userId);
        if (denunciante) {
          const denunciaLink =
            messageUrl || `https://discord.com/channels/${interaction.guild.id}/${interaction.channel.id}`;
          const aceiteEmbed = new EmbedBuilder()
            .setColor('#2ECC71')
            .setTitle('✅ Denúncia aceita')
            .setDescription('Sua denúncia foi analisada e aceita pela equipe.')
            .addFields(
              { name: '🎯 ID do acusado', value: `\`${acusadoId}\``, inline: true },
              { name: '📅 Data da punição', value: `\`${dataPunicao}\``, inline: true },
              { name: '⚖️ Motivo da punição', value: motivo || 'Não informado', inline: false },
              { name: '🔗 Acessar denúncia', value: `[Abrir tópico](${denunciaLink})`, inline: false },
              { name: 'ℹ️ Reanálise', value: 'Caso discorde da decisão, procure um responsável por denúncias para solicitar uma reanálise.', inline: false }
            )
            .setFooter({ text: 'Sistema de Denúncias • Brasil RolePlay' })
            .setTimestamp();

          await denunciante.send({ embeds: [aceiteEmbed] });
        }
      } else {
        log.warn('Não foi possível enviar DM: criadoPor da denúncia é inválido', { userId });
      }
    } catch (dmError) {
      registrarErroDeDM(dmError);
      if (!DM_IGNORED_CODES.includes(dmError?.code)) {
        log.error('Erro ao enviar DM para o denunciante', dmError);
      }
    }

    // O acusado identificado também é avisado por mensagem direta: a menção no
    // canal pode aparecer como "usuário desconhecido" e passar despercebida.
    for (const acusadoUserId of acusadoUserIdsFinal) {
      if (!avisosExtrasLigados() || dmPausada()) break;
      if (!/^\d{15,21}$/.test(String(acusadoUserId)) || acusadoUserId === denuncia.criadoPor) continue;
      try {
        const acusado = await interaction.client.users.fetch(acusadoUserId);
        const denunciaLink = messageUrl || `https://discord.com/channels/${interaction.guild.id}/${interaction.channel.id}`;
        await acusado.send({
          embeds: [new EmbedBuilder()
            .setColor('#E74C3C')
            .setTitle('⚠️ Você foi punido em uma denúncia')
            .setDescription(`Uma denúncia contra você em **${interaction.guild.name}** foi analisada e aceita pela equipe.`)
            .addFields(
              { name: '🎯 ID da conta', value: `\`${acusadoId}\``, inline: true },
              { name: '📅 Data da punição', value: `\`${dataPunicao}\``, inline: true },
              { name: '⚖️ Motivo da punição', value: motivo || 'Não informado', inline: false },
              { name: '🔗 Acessar denúncia', value: `[Abrir tópico](${denunciaLink})`, inline: false },
              { name: 'ℹ️ Reanálise', value: 'Caso discorde da decisão, procure um responsável por denúncias para solicitar uma reanálise.', inline: false }
            )
            .setFooter({ text: 'Sistema de Denúncias • Brasil RolePlay' })
            .setTimestamp()]
        });
      } catch (dmError) {
        registrarErroDeDM(dmError);
        if (!DM_IGNORED_CODES.includes(dmError?.code)) log.error('Erro ao enviar DM para o acusado', dmError);
      }
    }

    await safeReplyOrEdit(interaction, {
      content: `${statusConfig.aceitar.emoji} Denúncia aceita com sucesso!`,
    });
    await sincronizarBotoes(interaction.channel, 'aceita', interaction.message);

    await sendReanaliseNotice(interaction.channel);

    const updatedDenuncia = await Denuncia.findById(denuncia._id);
    if (updatedDenuncia) {
      await inserirFeedbackMenu(interaction.client, updatedDenuncia, config);
    }

    try {
      await atualizarStatusNaMensagem(interaction.client, denuncia, 'aceita');
    } catch (e) {
      log.warn('Falha ao atualizar status na mensagem principal (aceita)', e?.message);
    }
  } catch (error) {
    log.error(`[${formatTimeBR(getBrasiliaDate())}] Erro ao processar punição`, error);
    await safeReplyOrEdit(interaction, {
      content: '❌ Ocorreu um erro ao processar a punição.',
      flags: [MessageFlags.Ephemeral],
    });
  } finally {
    if (denunciaData?.denuncia?._id) {
      await Denuncia.findByIdAndUpdate(denunciaData.denuncia._id, {
        $set: { processingLock: false },
      }).catch((e) => log.error('Erro ao liberar processingLock (modal finally)', e));
    }
    denunciasMap.delete(interaction.user.id);
  }
}

module.exports = { handlePunishmentModal };
