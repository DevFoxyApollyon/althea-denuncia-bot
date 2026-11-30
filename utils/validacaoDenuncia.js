// Validações dos campos do formulário de denúncia (motivo, acusado, provas).
// Saíram de commands/denuncia.js para ficarem separadas e testáveis.
const { extractYouTubeVideoId, fetchYouTubeTitle, findYouTubeLinks } = require('./youtubeUtils');

const URL_REGEX = /https?:\/\/[^\s]+/gi;
const BROKEN_LINK_REGEX = /\b(?!https?:\/\/)[a-zA-Z]{1,5}:\/\/[^\s]+/gi;

const { PALAVRAS_BLOQUEADAS, PALAVROES, CONTEUDO_INVALIDO } = require('./palavrasProibidas');

const { juntarLetrasRepetidas } = require('./strikeWords');

const PALAVRAS_PROIBIDAS = [...new Set([
    ...PALAVRAS_BLOQUEADAS,
    ...PALAVROES,
    ...CONTEUDO_INVALIDO
].map(juntarLetrasRepetidas))];

const RISADA_REPETICAO_REGEX = /([a-zA-Zà-úÀ-Ú]{1,3})\1{3,}/i;

function pareceRisadaSpam(palavra) {
    const limpa = palavra.replace(/[^a-zA-Zà-úÀ-Ú]/g, '');
    if (limpa.length < 4) return false;
    if (!/^[kshr]+$/i.test(limpa)) return false;
    const totalKS = (limpa.match(/[ks]/gi) || []).length;
    return totalKS >= limpa.length * 0.5;
}

function validarRisadaSpam(texto, nomeCampo) {
    if (RISADA_REPETICAO_REGEX.test(texto)) {
        return `❌ O campo **${nomeCampo}** parece conter repetição de risada/spam. Descreva o conteúdo normalmente, sem textos desnecessários.`;
    }
    const palavras = texto.split(/\s+/).filter(Boolean);
    if (palavras.some(pareceRisadaSpam)) {
        return `❌ O campo **${nomeCampo}** parece conter risada/spam em vez de conteúdo real. Descreva o conteúdo normalmente, sem textos desnecessários.`;
    }
    return null;
}

function validarConteudoProibido(texto, nomeCampo) {
    // "putaaaa" e "gordooo" contam como "puta" e "gordo".
    const lower = juntarLetrasRepetidas(texto);
    const encontrada = PALAVRAS_PROIBIDAS.find(p => {
        const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`\\b${escaped}\\b`, 'i').test(lower);
    });
    if (encontrada) return `❌ O campo **${nomeCampo}** contém uma palavra ou expressão não permitida. Verifique o conteúdo e tente novamente.`;
    return null;
}

function validarMotivo(motivo) {
    BROKEN_LINK_REGEX.lastIndex = 0;
    if (BROKEN_LINK_REGEX.test(motivo)) return '❌ O campo **Motivo** contém um link inválido. Não é permitido incluir links no motivo.';
    URL_REGEX.lastIndex = 0;
    if (URL_REGEX.test(motivo)) return '❌ O campo **Motivo** não pode conter links. Descreva o motivo em texto.';
    return null;
}

function validarMotivoTamanho(motivo) {
    if (motivo.trim().length < 2) return '❌ O campo **Motivo** é muito curto. Digite pelo menos 2 caracteres.';
    return null;
}

function validarAcusadoVazio(acusado) {
    if (acusado.trim().length < 1) return '❌ O campo **Acusado** está vazio.';
    return null;
}

const hostDoLink = (link) => {
    try { return new URL(link).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
};
const noDominio = (host, dominios) => Boolean(host) && dominios.some(dom => host === dom || host.endsWith(`.${dom}`));

function validarProvasLinks(provas, currentGuildId) {
    BROKEN_LINK_REGEX.lastIndex = 0;
    if (BROKEN_LINK_REGEX.test(provas)) {
        return '❌ O campo **Provas** contém um link inválido (ex: `htts://...`, `ttps://...`). Certifique-se de copiar o link completo começando com `https://`.';
    }

    URL_REGEX.lastIndex = 0;
    const links = provas.match(URL_REGEX);
    if (links) {
        const invitePattern = /https?:\/\/(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\/[^\s]+/i;
        const blockedInvite = links.find(link => invitePattern.test(link));
        if (blockedInvite) {
                return '❌ O campo **Provas** contém um link de convite do Discord. Convites para outros servidores não são permitidos.';
        }
        // Confere o domínio do link (não o texto todo): "golpe.com/?youtube.com/" não passa.
        const allowedDomains = [
            'youtube.com',
            'youtu.be',
            'cdn.discordapp.com',
            'ptb.discord.com',
            'canary.discord.com',
            'discord.media',
            'media.discordapp.net'
        ];

        for (const link of links) {
            const host = hostDoLink(link);

            // Link de canal (inclusive ptb/canary): só deste servidor.
            const channelLinkMatch = noDominio(host, ['discord.com', 'discordapp.com']) && link.match(/\/channels\/(\d+)\//i);
            if (channelLinkMatch) {
                const linkedGuildId = channelLinkMatch[1];
                if (linkedGuildId !== String(currentGuildId)) {
                    return '❌ O campo **Provas** contém um link para outro servidor Discord. Links de outros servidores não são permitidos.';
                }
                continue;
            }

            if (noDominio(host, allowedDomains)) continue;

            return '❌ O campo **Provas** contém um link não permitido. Apenas links do YouTube ou domínios oficiais do Discord (neste servidor) são aceitos.';
        }
    }

    return null;
}

async function validarVideosHL(provas) {
    const links = findYouTubeLinks(provas);
    if (!links || links.length === 0) return null;

    for (const link of links) {
        const videoId = extractYouTubeVideoId(link);
        if (!videoId) continue;
        try {
            const title = await fetchYouTubeTitle(videoId);
            if (title && title.toLowerCase().includes('hl')) {
                return '❌ Um dos vídeos enviados no campo **Provas** não é permitido. Verifique os links e tente novamente.';
            }
        } catch {}
    }

    return null;
}

module.exports = {
  pareceRisadaSpam,
  validarRisadaSpam,
  validarConteudoProibido,
  validarMotivo,
  validarMotivoTamanho,
  validarAcusadoVazio,
  validarProvasLinks,
  validarVideosHL
};
