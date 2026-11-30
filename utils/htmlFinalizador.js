// HTML do registro da denúncia que o AutoFinalizador manda no zip (e a prévia).
// Saiu de jobs/autoFinalizador.js para o job ficar só com o ciclo de finalização.
const { escapeHtml, safeFileName, getHighestRole } = require('./exportUtils');

const HTML_EXPORT = {
    TIMEZONE:        'America/Sao_Paulo',
    AVATAR_SIZE:     64,
    GUILD_ICON_SIZE: 64,
};
const EXPORT = HTML_EXPORT;

const urlRegex = /(https?:\/\/[^\s]+)/g;

function makeStatusMeta(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'aceita')   return { label: 'ACEITA',   color: '#43B581', bg: 'rgba(67,181,129,0.12)' };
    if (s === 'recusada') return { label: 'RECUSADA', color: '#F04747', bg: 'rgba(240,71,71,0.12)' };
    return { label: (status || 'PENDENTE').toUpperCase(), color: '#99AAB5', bg: 'rgba(153,170,181,0.12)' };
}

async function generateHtmlString(thread, denunciaData, executorTag, useRelativePaths, sortedMessages, avatarNameByUserId, attachmentNameByUrl, membersMap) {
    const guild        = thread.guild;
    const guildIconURL = guild.iconURL({ extension: 'png', size: EXPORT.GUILD_ICON_SIZE }) || '';
    const guildName    = escapeHtml(thread.name);
    const statusMeta   = makeStatusMeta(denunciaData.status);

    const motivoHtml = denunciaData.motivo
        ? `<p>Motivo da Denuncia: <strong>${escapeHtml(denunciaData.motivo)}</strong></p>` : '';

    let provasHtml = '';
    if (denunciaData.provas) {
        const provasList = String(denunciaData.provas).split('\n').map(s => s.trim()).filter(Boolean);
        if (provasList.length > 0) {
            provasHtml = `<p>Provas (Links):</p><ul>`;
            for (const provaRaw of provasList) {
                const prova = escapeHtml(provaRaw);
                const lower = provaRaw.trim().toLowerCase();
                if (lower === 'topico') {
                    provasHtml += `<li>${prova}</li>`;
                } else {
                    const m    = provaRaw.match(urlRegex);
                    const link = m ? m[0] : provaRaw;
                    provasHtml += `<li><a href="${String(link).replace(/"/g, '%22')}" target="_blank" rel="noopener noreferrer">${prova}</a></li>`;
                }
            }
            provasHtml += `</ul>`;
        }
    }

    const motivoAceiteHtml = String(denunciaData.status).toLowerCase() === 'aceita' && denunciaData.motivoAceite
        ? `<p>Motivo do Aceite (Staff): <strong>${escapeHtml(denunciaData.motivoAceite)}</strong></p>` : '';

    const parts = [];
    parts.push(`<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Registro de Denuncia #${escapeHtml(String(denunciaData.messageId))} | ${guildName}</title>
<style>
:root{--bg-primary:#36393f;--bg-secondary:#2f3136;--text-normal:#dcddde;--text-muted:#72767d;--link-color:#00AFF4;--user-denunciante:#5865f2;--user-bot:#7289DA;}
body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background-color:var(--bg-primary);color:var(--text-normal);padding:0;margin:0;}
.container{max-width:960px;margin:0 auto;padding:20px;}
.header{background-color:var(--bg-secondary);padding:20px;border-radius:4px;margin-bottom:25px;border-left:4px solid ${statusMeta.color};}
.header h1{font-size:1.5em;font-weight:700;color:#fff;margin:0 0 5px 0;padding-bottom:10px;border-bottom:1px solid #4f545c;}
.server-info{display:flex;align-items:center;margin-bottom:15px;}
.server-logo{width:32px;height:32px;border-radius:50%;margin-right:10px;}
.header p{margin:5px 0;line-height:1.6;}
.header code{background-color:rgba(32,34,37,0.7);padding:2px 4px;border-radius:3px;font-size:0.85em;}
h2{font-size:1.2em;color:#fff;margin-top:20px;margin-bottom:15px;padding-bottom:5px;border-bottom:1px solid var(--bg-secondary);}
.message{display:flex;padding:10px 0;border-top:1px solid #202225;}
.avatar-col{width:56px;flex-shrink:0;padding-top:3px;}
.avatar{width:40px;height:40px;border-radius:50%;}
.content-col{flex-grow:1;min-width:0;}
.message-header{display:flex;align-items:center;margin-bottom:5px;flex-wrap:wrap;}
.username{font-weight:600;font-size:1em;margin-right:8px;}
.timestamp{font-size:0.7em;color:var(--text-muted);margin-left:8px;}
.user-role{font-size:0.7em;font-weight:800;padding:2px 4px;border-radius:3px;margin-left:5px;text-transform:uppercase;color:#fff !important;}
.content-block{font-size:0.9em;white-space:pre-wrap;word-wrap:break-word;line-height:1.4;}
img,video{max-width:100%;max-height:350px;height:auto;display:block;margin-top:8px;border-radius:4px;}
.attachment,.embed{margin-top:8px;background-color:#202225;border-radius:4px;padding:10px;border-left:4px solid #72767d;max-width:500px;}
a{color:var(--link-color);text-decoration:none;}
</style>
</head>
<body>
<div class="container">
<div class="header">
<div class="server-info"><img class="server-logo" src="${guildIconURL}" alt="Logo"><span>${guildName}</span></div>
<h1>Registro de Denuncia Arquivada</h1>
<p>ID da Denuncia: <code>${escapeHtml(String(denunciaData.messageId))}</code></p>
<p>Criada Por: ${escapeHtml(String(denunciaData.denunciante))} (ID: <code>${escapeHtml(String(denunciaData.criadoPor))}</code>)</p>
<p>Acusado: ${escapeHtml(String(denunciaData.acusado))}</p>
${motivoHtml}${provasHtml}
<hr style="border-top:1px solid #4f545c;margin:10px 0;">
<p>Status: <strong style="color:${statusMeta.color}">${escapeHtml(statusMeta.label)}</strong></p>
${motivoAceiteHtml}
<p>Finalizada Por: ${escapeHtml(executorTag)}</p>
</div>
<h2>Mensagens do Topico (${guildName})</h2>`);

    for (const msg of sortedMessages) {
        if (msg.id === thread.parentMessageId) continue;

        const member         = membersMap.get(msg.author.id) || null;
        const avatarFileName = avatarNameByUserId.get(msg.author.id) || `avatar_${msg.author.id}.png`;
        const avatarURL      = msg.author.displayAvatarURL({ extension: 'png', size: EXPORT.AVATAR_SIZE });
        const avatarSrc      = useRelativePaths ? `./anexos/${avatarFileName}` : avatarURL;
        const timestamp      = msg.createdAt.toLocaleString('pt-BR', { timeZone: EXPORT.TIMEZONE });
        const displayUsername = escapeHtml(member ? member.displayName : msg.author.tag);
        const { name: roleName, color: roleColor } = getHighestRole(member);

        let content = escapeHtml(msg.content || '');
        content = content.replace(urlRegex, (url) =>
            `<a href="${String(url).replace(/"/g, '%22')}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>`
        );

        let usernameStyle = member && member.displayColor !== 0
            ? `color:#${member.displayColor.toString(16).padStart(6, '0')};` : '';
        if (msg.author.id === String(denunciaData.criadoPor)) usernameStyle = 'color:var(--user-denunciante);';
        else if (msg.author.bot) usernameStyle = 'color:var(--user-bot);';

        let attachmentsHtml = '';
        if (msg.attachments?.size > 0) {
            msg.attachments.forEach((attachment) => {
                const uniqueName = attachmentNameByUrl.get(attachment.url) || safeFileName(attachment.name || 'arquivo');
                const mediaPath  = useRelativePaths ? `./anexos/${uniqueName}` : attachment.url;
                const safeHref   = String(mediaPath).replace(/"/g, '%22');
                attachmentsHtml += `<div class="attachment">
<p>Arquivo: <a href="${safeHref}" target="_blank" rel="noopener noreferrer">${escapeHtml(uniqueName)}</a></p>
${attachment.contentType?.startsWith('image/') ? `<img src="${safeHref}" alt="Imagem">` : ''}
${attachment.contentType?.startsWith('video/') ? `<video controls src="${safeHref}"></video>` : ''}
</div>`;
            });
        }

        let embedsHtml = '';
        if (msg.embeds?.length > 0) {
            msg.embeds.forEach((embed) => {
                const embedColor = embed.color ? `#${embed.color.toString(16).padStart(6, '0')}` : '#72767d';
                const fieldsHtml = (embed.fields || []).map(f =>
                    `<strong>${escapeHtml(f.name)}:</strong> ${escapeHtml(f.value)}<br>`
                ).join('');
                const embedImg = embed.image?.url
                    ? `<img src="${String(embed.image.url).replace(/"/g, '%22')}" alt="Embed Image">` : '';
                embedsHtml += `<div class="embed" style="border-left-color:${embedColor}">
${embed.author?.name ? `<h4>${escapeHtml(embed.author.name)}</h4>` : ''}
<h3>${escapeHtml(embed.title || 'Embed')}</h3>
<p>${escapeHtml(embed.description || '')}</p>
${embedImg}${fieldsHtml}
</div>`;
            });
        }

        parts.push(`
<div class="message">
<div class="avatar-col"><img class="avatar" src="${avatarSrc}" alt="Avatar"></div>
<div class="content-col">
<div class="message-header">
<span class="username" style="${usernameStyle}">${displayUsername}</span>
${roleName ? `<span class="user-role" style="background-color:${roleColor};">${escapeHtml(roleName)}</span>` : ''}
<span class="timestamp">${escapeHtml(timestamp)}</span>
</div>
${content.trim() !== '' ? `<div class="content-block">${content}</div>` : ''}
${attachmentsHtml}${embedsHtml}
</div>
</div>`);
    }

    parts.push(`</div></body></html>`);
    return parts.join('');
}

function buildPreviewHtml(zipHtml, attachmentNameByUrl) {
    return zipHtml.replace(/src="\.\/anexos\/([^"]+)"/g, (match, fileName) => {
        for (const [url, name] of attachmentNameByUrl.entries()) {
            if (name === fileName) return `src="${url}"`;
        }
        return match;
    });
}

module.exports = { HTML_EXPORT, makeStatusMeta, generateHtmlString, buildPreviewHtml };
