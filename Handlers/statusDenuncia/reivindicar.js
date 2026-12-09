// Botão "Reivindicar".
const { MessageFlags, EmbedBuilder, ChannelType } = require('discord.js');
const Denuncia = require('../../models/Denuncia');
const { atualizarStatusNaMensagem } = require('../../utils/atualizarStatus');
const { getConfig: getCachedConfig } = require('../../utils/configCache');
const { safeDefer, safeReplyOrEdit, sendOnce } = require('./mensagensStatus');
const { checkModPermission, registrarAcaoModerador } = require('./acoesStatus');
const { sincronizarBotoes } = require('./botoesStatus');
const { CODIGOS_ESPERADOS, dmPausada, registrarErroDeDM, avisosExtrasLigados } = require('../../utils/dmSegura');
const { Logger } = require('../../utils/logger');

const log = new Logger({ tag: 'HandlerStatusButton', debug: false });

const { esperaEntreReivindicacoesMs, esperaEntreReivindicacoesAtiva, tempoRestante } = require('../../utils/esperas');

const DIAS_CONFLITO = 7;

// Staff não reivindica denúncia em que é parte (denunciante ou acusada), nem
// denúncia contra quem a denunciou nos últimos 7 dias. Devolve o motivo do
// bloqueio ou null.
async function conflitoDeInteresse(denuncia, staffId, agora = Date.now()) {
  if (!denuncia || !staffId) return null;
  if (denuncia.criadoPor === staffId) return 'Você é o denunciante desta denúncia.';
  const acusados = (denuncia.acusadoUserIds || []).filter(Boolean);
  if (acusados.includes(staffId)) return 'Você é acusado nesta denúncia.';
  if (!acusados.length) return null;

  const denunciouAStaff = await Denuncia.exists({
    guildId: denuncia.guildId,
    criadoPor: { $in: acusados },
    acusadoUserIds: staffId,
    dataCriacao: { $gte: new Date(agora - DIAS_CONFLITO * 24 * 60 * 60 * 1000) },
  });
  return denunciouAStaff ? `O acusado denunciou você nos últimos ${DIAS_CONFLITO} dias.` : null;
}

async function handleClaimButton(interaction) {
  try {
    if (!interaction.isRepliable()) return;
    await safeDefer(interaction, true);

    const hasPermission = await checkModPermission(interaction, true);
    if (!hasPermission) return;

    const config = await getCachedConfig(interaction.guild.id);

    const isResponsavelAdmin =
      config?.roles?.responsavel_admin &&
      interaction.member.roles.cache.has(config.roles.responsavel_admin);

    // Espera entre uma reivindicação e outra (liga e desliga no painel do bot).
    const temCooldown = !isResponsavelAdmin && esperaEntreReivindicacoesAtiva(config, interaction.guild?.id);

    // O cooldown é lido do banco (última reivindicação do staff), então continua
    // valendo depois de um restart do bot.
    if (temCooldown) {
      const espera = esperaEntreReivindicacoesMs(config);
      const ultima = await Denuncia.findOne({
        guildId: interaction.guild.id,
        claimedBy: interaction.user.id,
        claimedAt: { $gt: new Date(Date.now() - espera) },
      }).sort({ claimedAt: -1 }).select('claimedAt').lean();

      if (ultima?.claimedAt) {
        const restante = espera - (Date.now() - new Date(ultima.claimedAt).getTime());
        if (restante > 0) {
          await safeReplyOrEdit(interaction, {
            content: `⏳ Você precisa aguardar **${tempoRestante(restante)}** antes de reivindicar outra denúncia.`,
            flags: [MessageFlags.Ephemeral],
          });
          return;
        }
      }
    }

    const atual = await Denuncia.findOne({ threadId: interaction.channel.id })
      .sort({ createdAt: -1 }).select('guildId criadoPor acusadoUserIds').lean();
    const conflito = await conflitoDeInteresse(atual, interaction.user.id).catch(() => null);
    if (conflito) {
      await safeReplyOrEdit(interaction, {
        content: `⚖️ ${conflito} Deixe outra pessoa da staff cuidar dela.`,
        flags: [MessageFlags.Ephemeral],
      });
      return;
    }

    const denuncia = await Denuncia.findOneAndUpdate(
      {
        threadId: interaction.channel.id,
        $or: [{ claimedBy: null }, { claimedBy: { $exists: false } }],
      },
      {
        $set: {
          claimedBy: interaction.user.id,
          claimedAt: new Date(),
          status: 'reivindicacao',
        },
      },
      { returnDocument: 'after', sort: { createdAt: -1 } }
    );

    if (!denuncia) {
      const exists = await Denuncia.exists({ threadId: interaction.channel.id });
      if (!exists) {
        await safeReplyOrEdit(interaction, {
          content: '❌ Não foi possível encontrar uma denúncia neste canal.',
        });
        return;
      }

      const claimedDenuncia = await Denuncia.findOne({ threadId: interaction.channel.id }, { claimedBy: 1 }).sort({ createdAt: -1 }).lean();

      if (claimedDenuncia?.claimedBy === interaction.user.id) {
        await safeReplyOrEdit(interaction, { content: '❌ Você já reivindicou esta denúncia.' });
        return;
      }

      const claimer = await interaction.client.users.fetch(claimedDenuncia?.claimedBy).catch(() => null);
      await safeReplyOrEdit(interaction, {
        content: `❌ Esta denúncia já foi reivindicada por ${claimer ? claimer.tag : 'outro moderador'}.`,
      });
      return;
    }

    await registrarAcaoModerador(interaction.user.id, 'reivindicar', denuncia._id, interaction.guild.id);

    // Em tópico privado, quem reivindica (inclusive pelo site) entra nele.
    if (interaction.channel?.type === ChannelType.PrivateThread) {
      await interaction.channel.members?.add?.(interaction.user.id).catch(() => {});
    }

    const claimMessage = `📌 O administrador ${interaction.user} reivindicou esta denúncia e estará analisando.`;
    await sendOnce(interaction.channel, claimMessage);

    try {
      await interaction.channel.setName(`📌│${interaction.channel.name.replace(/^(📌|❌|✅|🔎)│/, '')}`);
    } catch (error) {
      log.error('Erro ao atualizar nome do canal', error);
    }

    await safeReplyOrEdit(interaction, { content: '✅ Você reivindicou esta denúncia com sucesso!' });

    try {
      await atualizarStatusNaMensagem(interaction.client, denuncia, 'reivindicacao');
    } catch (e) {
      log.warn('Falha ao atualizar status na mensagem principal (reivindicacao)', e?.message);
    }
    // O denunciante é avisado por mensagem direta de que alguém pegou o caso.
    if (avisosExtrasLigados() && !dmPausada() && /^\d{15,21}$/.test(String(denuncia.criadoPor || '')) && denuncia.criadoPor !== interaction.user.id) {
      try {
        const denunciante = await interaction.client.users.fetch(denuncia.criadoPor);
        const siteUrl = String(process.env.SITE_URL || '').trim().replace(/\/+$/, '');
        const campos = [
          { name: '🎯 ID do acusado', value: `\`${denuncia.acusado}\``, inline: true },
          { name: '🔗 Tópico no Discord', value: `[Abrir tópico](https://discord.com/channels/${denuncia.guildId}/${denuncia.threadId})`, inline: false }
        ];
        if (siteUrl) campos.push({ name: '🌐 Acompanhar pelo site', value: `${siteUrl}/#/d/${denuncia._id}`, inline: false });
        await denunciante.send({
          embeds: [new EmbedBuilder()
            .setColor('#3498DB')
            .setTitle('📌 Sua denúncia foi reivindicada')
            .setDescription(`Um administrador de **${interaction.guild.name}** assumiu a sua denúncia e vai analisar as provas.`)
            .addFields(campos)
            .setFooter({ text: 'Sistema de Denúncias • Brasil RolePlay' })
            .setTimestamp()]
        });
      } catch (dmError) {
        // DM fechada ou limitada pelo Discord é esperado e não é erro do bot.
        registrarErroDeDM(dmError);
        if (!CODIGOS_ESPERADOS.includes(dmError?.code)) log.warn('Não foi possível avisar o denunciante da reivindicação', dmError?.message);
      }
    }

    // Reivindicada: o botão fica desativado para os outros staffs.
    await sincronizarBotoes(interaction.channel, 'reivindicacao', interaction.message);
  } catch (error) {
    log.error('Erro ao reivindicar denúncia', error);
    await safeReplyOrEdit(interaction, {
      content: '❌ Ocorreu um erro ao reivindicar a denúncia.',
      flags: [MessageFlags.Ephemeral],
    });
  }
}

module.exports = {
  handleClaimButton,
  conflitoDeInteresse,
};
