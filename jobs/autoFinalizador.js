const chalk = require('chalk');
const { memoriaLivreParaTrabalhoPesado, textoDaMemoria, marcarAtividade } = require('../utils/memoria');
const { agendar } = require('../utils/agendador');
const { getConfig: getCachedConfig } = require('../utils/configCache');
const { CODIGOS_ESPERADOS, dmPausada, registrarErroDeDM } = require('../utils/dmSegura');
const { AttachmentBuilder, EmbedBuilder } = require('discord.js');
const Denuncia = require('../models/Denuncia');
const { toBrasiliaDate } = require('../utils/dateUtils');
const { safeFileName } = require('../utils/exportUtils');
const path = require('node:path');
const fsp = require('node:fs/promises');
const { criarPastaTemp, apagarPasta, baixarParaArquivo, zipParaArquivo } = require('../utils/arquivosTemp');
const { HTML_EXPORT, makeStatusMeta, generateHtmlString, buildPreviewHtml } = require('../utils/htmlFinalizador');
const { buscarCanal } = require('../utils/denunciaMensagens');
const { fecharEspelhos } = require('../utils/espelhos');

const MODULO_TAG = chalk.gray('[AutoFinalizador]');

function nowTimestamp() {
    return toBrasiliaDate().toLocaleTimeString('pt-BR', { hour12: false });
}

function formatMeta(meta = {}) {
    const campos = [];
    if (meta.guildName)   campos.push(chalk.cyan(meta.guildName));
    if (meta.denunciaId)  campos.push(chalk.magenta(`denuncia:${meta.denunciaId}`));
    if (meta.threadId)    campos.push(chalk.gray(`thread:${meta.threadId}`));
    if (meta.channelId)   campos.push(chalk.gray(`canal:${meta.channelId}`));
    if (meta.cicloId)     campos.push(chalk.blueBright(`ciclo#${meta.cicloId}`));
    if (campos.length === 0) return '';
    return ` ${chalk.gray('(')}${campos.join(chalk.gray(' · '))}${chalk.gray(')')}`;
}

function formatLevel(label, colorFn) {
    return colorFn(label.padEnd(7, ' '));
}

// Só avisos e erros vão para o log. As linhas de INFO, SUCESSO e SISTEMA
// (cada denúncia finalizada, memória, próximo ciclo) enchiam o console;
// para vê-las de novo ao investigar um problema, use AUTOFINALIZADOR_DETALHADO=1.
const DETALHADO = ['1', 'true', 'sim'].includes(String(process.env.AUTOFINALIZADOR_DETALHADO || '').trim().toLowerCase());
const linha = (rotulo, cor, msg, meta) => `${chalk.gray(nowTimestamp())} ${MODULO_TAG} ${formatLevel(rotulo, cor)} ${msg}${formatMeta(meta)}`;
const detalhe = (rotulo, cor) => (msg, meta = {}) => { if (DETALHADO) console.log(linha(rotulo, cor, msg, meta)); };

const log = {
    info:    detalhe('INFO', chalk.blue),
    success: detalhe('SUCESSO', chalk.green),
    warn:    (msg, meta = {}) => console.log(linha('AVISO', chalk.yellow, msg, meta)),
    error:   (msg, meta = {}) => console.error(linha('ERRO', chalk.red, msg, meta)),
    system:  detalhe('SISTEMA', chalk.magenta),
};

const DIAS_PARA_FINALIZAR     = 7;
const INTERVALO_CICLO_MS      = 3 * 60 * 1000;
const DELAY_ENTRE_ITENS_MS    = 5 * 1000;
const LOTE_MAXIMO             = 1;
// Fila grande (muitas denúncias de 7 dias ou mais esperando): mais denúncias por ciclo, para
// a fila não só crescer. O timeout global do ciclo continua valendo.
const LOTE_POR_FILA           = [{ acima: 100, lote: 3 }, { acima: 30, lote: 2 }];
// Avatares: o mesmo avatar aparece em várias denúncias; guardado na memória (pelo endereço,
// que muda quando a pessoa troca de avatar) por até 6 h. Avatar é pequeno: 5 s bastam.
const AVATAR_TIMEOUT_MS       = 5000;
const AVATAR_CACHE_MAX        = 300;
const AVATAR_CACHE_MS         = 6 * 60 * 60 * 1000;
const avataresEmCache         = new Map(); // url → { buffer, em }

// Quantas denúncias por ciclo, conforme o tamanho da fila.
const loteDaFila = (naFila) => LOTE_POR_FILA.find(faixa => naFila > faixa.acima)?.lote || LOTE_MAXIMO;

function avatarGuardado(url) {
    const item = avataresEmCache.get(url);
    if (!item) return null;
    if (Date.now() - item.em > AVATAR_CACHE_MS) { avataresEmCache.delete(url); return null; }
    return item.buffer;
}

function guardarAvatar(url, buffer) {
    if (avataresEmCache.size >= AVATAR_CACHE_MAX) avataresEmCache.delete(avataresEmCache.keys().next().value);
    avataresEmCache.set(url, { buffer, em: Date.now() });
}
const STATUS_FINALIZAVEIS     = ['pendente', 'analise', 'reivindicacao', 'aceita', 'recusada'];
const TIMEOUT_GLOBAL_CICLO_MS = 10 * 60 * 1000;

const EXPORT = {
    MAX_UPLOAD_BYTES:           100 * 1024 * 1024,
    TIMEZONE:                   HTML_EXPORT.TIMEZONE,
    // 60 s (era 15): vídeo grande com a rede da hospedagem limitada não baixa em 15 s.
    FETCH_TIMEOUT_MS:           60000,
    // 150 MB por denúncia (era 300): os anexos ficam na memória até o ZIP sair.
    MAX_TOTAL_DOWNLOAD_BYTES:   150 * 1024 * 1024,
    // Acima de 50 MB o anexo não é baixado: fica o link da mensagem (economiza a rede).
    MAX_SINGLE_DOWNLOAD_BYTES:  50 * 1024 * 1024,
    AVATAR_SIZE:                HTML_EXPORT.AVATAR_SIZE,
    GUILD_ICON_SIZE:            HTML_EXPORT.GUILD_ICON_SIZE,
};

function combinarAbort(signalPai, controller) {
    if (!signalPai) return () => {};
    if (signalPai.aborted) {
        controller.abort();
        return () => {};
    }
    const onAbort = () => controller.abort();
    signalPai.addEventListener('abort', onAbort, { once: true });
    return () => signalPai.removeEventListener('abort', onAbort);
}

async function fetchBufferComTimeout(url, timeout = EXPORT.FETCH_TIMEOUT_MS, signalPai = null, maxBytes = EXPORT.MAX_SINGLE_DOWNLOAD_BYTES) {
    const controller = new AbortController();
    const timeoutId  = setTimeout(() => controller.abort(), timeout);
    const removerListener = combinarAbort(signalPai, controller);
    try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) return { ok: false, headers: res.headers, buffer: null, tooLarge: false };

        const declaredLen = Number(res.headers.get('content-length') || 0);
        if (declaredLen && declaredLen > maxBytes) {
            controller.abort();
            return { ok: false, headers: res.headers, buffer: null, tooLarge: true };
        }

        const chunks = [];
        let total = 0;
        let grandeDemais = false;
        for await (const chunk of res.body) {
            total += chunk.length;
            // Sai do laço antes de abortar: abortar no meio da leitura (fetch nativo) vira erro.
            if (total > maxBytes) { grandeDemais = true; break; }
            chunks.push(chunk);
        }
        if (grandeDemais) {
            controller.abort();
            return { ok: false, headers: res.headers, buffer: null, tooLarge: true };
        }

        const buffer = Buffer.concat(chunks, total);
        return { ok: true, headers: res.headers, buffer, tooLarge: false };
    } catch (error) {
        if (error.name === 'AbortError') {
            throw new Error(signalPai?.aborted ? 'Download abortado: timeout global do ciclo' : `Timeout após ${timeout}ms`, { cause: error });
        }
        throw error;
    } finally {
        clearTimeout(timeoutId);
        removerListener();
    }
}

function criarCicloComTimeout(fn, ms, label) {
    const controller = new AbortController();
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`Timeout global (${label}) apos ${ms}ms`));
        }, ms);
    });
    const execPromise = fn(controller.signal);
    return Promise.race([execPromise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function comRetry(fn, { tentativas = 3, delayBaseMs = 1000, label = 'operação', meta = {}, isRetryable = () => true } = {}) {
    let ultimoErro;
    for (let tentativa = 1; tentativa <= tentativas; tentativa++) {
        try {
            return await fn();
        } catch (err) {
            ultimoErro = err;
            if (tentativa >= tentativas) break;

            if (!isRetryable(err)) {
                log.warn(`Falha em "${label}" (tentativa ${tentativa}/${tentativas}): ${err.message} — erro não é transitório, abortando tentativas restantes.`, meta);
                break;
            }

            const espera = delayBaseMs * Math.pow(2, tentativa - 1);
            log.warn(`Falha em "${label}" (tentativa ${tentativa}/${tentativas}): ${err.message} — nova tentativa em ${msStr(espera)}.`, meta);
            await sleep(espera);
        }
    }
    throw ultimoErro;
}

// O Discord disse que o canal/tópico não existe mais ou que o bot não tem acesso. Qualquer
// outro erro (rede, DNS como EAI_AGAIN, 5xx, limite) é passageiro: tenta no próximo ciclo.
function canalSumiu(err) {
    const codigo = err?.code;
    const status = err?.status ?? err?.httpStatus;
    return codigo === 10003 || codigo === 50001 || status === 404 || status === 403;
}

function isErroEntidadeGrandeDemais(err) {
    const status = err?.status ?? err?.httpStatus ?? err?.code;
    if (status === 413) return true;
    const msg = String(err?.message || '');
    return /request entity too large/i.test(msg) || /payload too large/i.test(msg);
}

function getGuildUploadLimitBytes(guild) {
    const MARGEM_SEGURANCA_BYTES = 1 * 1024 * 1024;

    const tierBruto = guild?.premiumTier;
    const tier = typeof tierBruto === 'number'
        ? tierBruto
        : { NONE: 0, TIER_1: 1, TIER_2: 2, TIER_3: 3 }[tierBruto] ?? 0;

    let limiteBase;
    if (tier >= 3)      limiteBase = 100 * 1024 * 1024;
    else if (tier === 2) limiteBase = 50  * 1024 * 1024;
    else                  limiteBase = 10  * 1024 * 1024;

    const limiteComMargem = limiteBase - MARGEM_SEGURANCA_BYTES;
    return Math.max(Math.min(limiteComMargem, EXPORT.MAX_UPLOAD_BYTES), 1 * 1024 * 1024);
}

function mbStr(bytes) {
    return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

function msStr(ms) {
    if (ms < 1000) return `${ms}ms`;
    if (ms < 60 * 1000) return `${(ms / 1000).toFixed(1)}s`;
    if (ms < 60 * 60 * 1000) return `${Math.round(ms / 60000)} min`;
    return `${+(ms / 3600000).toFixed(1)} h`;
}

function logMemoria(label = '') {
    const mem = process.memoryUsage();
    log.system(`Memória${label ? ` [${label}]` : ''} — heap: ${chalk.yellow(mbStr(mem.heapUsed))}/${chalk.white(mbStr(mem.heapTotal))} | RSS: ${chalk.cyan(mbStr(mem.rss))}`);
}

let gcAvisoEmitido = false;

async function runGcComLog(label = '', meta = {}) {
    if (!global.gc) {
        if (!gcAvisoEmitido) {
            log.warn('GC manual indisponível — inicie o bot com --expose-gc (este aviso não será repetido nesta execução)', meta);
            gcAvisoEmitido = true;
        }
        return;
    }

    const antes = process.memoryUsage();
    global.gc();

    await new Promise(r => setImmediate(r));

    const depois    = process.memoryUsage();
    const deltaHeap = antes.heapUsed - depois.heapUsed;
    const deltaRss  = antes.rss      - depois.rss;

    const sinal    = deltaHeap >= 0 ? chalk.green('▼') : chalk.red('▲');
    const deltaStr = deltaHeap >= 0
        ? chalk.green(`-${mbStr(deltaHeap)}`)
        : chalk.red(`+${mbStr(Math.abs(deltaHeap))}`);

    log.system(
        `${label ? `[GC ${label}] ` : '[GC] '}` +
        `heap: ${chalk.yellow(mbStr(depois.heapUsed))}/${chalk.white(mbStr(depois.heapTotal))} ` +
        `| RSS: ${chalk.cyan(mbStr(depois.rss))} ` +
        `| liberado: heap ${sinal} ${deltaStr}` +
        (deltaRss !== 0
            ? ` / RSS ${deltaRss >= 0 ? chalk.green('▼') : chalk.red('▲')} ${deltaRss >= 0 ? chalk.green('-') : chalk.red('+')}${mbStr(Math.abs(deltaRss))}`
            : ''),
        meta
    );

    return deltaHeap;
}

function calcularDataLimite() {
    const agora = toBrasiliaDate();
    agora.setDate(agora.getDate() - DIAS_PARA_FINALIZAR);
    return agora;
}

async function fetchAllThreadMessages(thread) {
    const all = [];
    let lastId;
    thread.messages.cache.clear();
    while (true) {
        const batch = await thread.messages.fetch({ limit: 100, cache: false, ...(lastId ? { before: lastId } : {}) });
        if (!batch || batch.size === 0) break;
        const values = Array.from(batch.values());
        all.push(...values);
        lastId = values[values.length - 1].id;
        if (batch.size < 100) break;
    }
    all.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    return all;
}

class ZipBatcher {
    
    
    
    
    constructor(maxBytes, onFlush, meta = {}) {
        this.maxBytes     = maxBytes;
        this.onFlush      = onFlush;
        this.meta         = meta;
        this.currentBatch = [];
        this.currentSize  = 0;
        this.partIndex    = 0;
    }

    // conteudo: Buffer (HTML, avatar, lista de links) ou { caminho, tamanho } (anexo no disco).
    async add(name, conteudo) {
        const tamanho = Buffer.isBuffer(conteudo) ? conteudo.length : conteudo.tamanho;
        if (tamanho > this.maxBytes) {
            log.warn(
                `Arquivo "${name}" (${mbStr(tamanho)}) excede o limite de upload deste servidor ` +
                `(${mbStr(this.maxBytes)}) mesmo sozinho — descartado do arquivamento.`,
                this.meta
            );
            return;
        }

        if (this.currentSize + tamanho > this.maxBytes && this.currentBatch.length > 0) {
            await this._flush();
        }
        this.currentBatch.push(Buffer.isBuffer(conteudo) ? { name, content: conteudo } : { name, caminho: conteudo.caminho });
        this.currentSize += tamanho;
    }

    async _flush() {
        if (this.currentBatch.length === 0) return;

        const items = this.currentBatch;
        this.currentBatch = [];
        this.currentSize  = 0;

        await this.onFlush(items, this.partIndex++);
    }

    async finalize() {
        await this._flush();
    }
}

async function enviarParteComSplit(items, meta, ctx) {
    if (items.length === 0) return;

    ctx.contador.valor++;
    const numeroParte = ctx.contador.valor;
    const partLabel   = `**[ARQUIVAMENTO AUTOMATICO - PARTE ${numeroParte}]**`;

    // O ZIP é montado no disco (pasta temporária da denúncia), não na memória.
    marcarAtividade(`AutoFinalizador: montando ZIP com ${items.length} arquivo(s) da denúncia ${meta.denunciaId}`);
    const caminhoZip = path.join(ctx.pasta, `parte-${numeroParte}-${Date.now()}.zip`);
    const tamanhoZip = await zipParaArquivo(items, caminhoZip);
    marcarAtividade(`AutoFinalizador: enviando ZIP de ${mbStr(tamanhoZip)} da denúncia ${meta.denunciaId}`);

    let zipAttachment = new AttachmentBuilder(caminhoZip, {
        name: `${ctx.baseFileName}_PARTE_${numeroParte}.zip`,
    });

    try {
        for (const logsChannel of ctx.logsChannels) {
            const sent = await comRetry(
                () => logsChannel.send({ content: partLabel, files: [zipAttachment] }),
                {
                    label: `enviar parte ${numeroParte} do ZIP`,
                    meta,
                    isRetryable: err => !isErroEntidadeGrandeDemais(err),
                }
            );
            if (!ctx.estado.logMessages.has(logsChannel.id)) {
                ctx.estado.logMessages.set(logsChannel.id, sent);
            }
        }
        ctx.estado.partsEnviadas++;
    } catch (err) {
        if (isErroEntidadeGrandeDemais(err) && items.length > 1) {
            ctx.contador.valor--; 
            log.warn(
                `Parte ${numeroParte} (${items.length} arquivo(s), ${mbStr(tamanhoZip)}) excedeu o limite de ` +
                `upload deste servidor — dividindo em partes menores e tentando novamente.`,
                meta
            );
            zipAttachment = null;
            await fsp.rm(caminhoZip, { force: true }).catch(() => {});

            const meio = Math.ceil(items.length / 2);
            await enviarParteComSplit(items.slice(0, meio), meta, ctx);
            await runGcComLog(`pós-split-${numeroParte}`, meta);
            await enviarParteComSplit(items.slice(meio), meta, ctx);
            return;
        }

        if (isErroEntidadeGrandeDemais(err)) {
            log.warn(
                `Arquivo "${items[0]?.name}" (${mbStr(tamanhoZip)}) sozinho excede o limite de upload ` +
                `deste servidor — descartado do arquivamento.`,
                meta
            );
        } else {
            log.warn(`Falha ao enviar parte ${numeroParte} após tentativas: ${err.message}`, meta);
        }
        ctx.estado.houveErroCritico = true;
    }

    for (const item of items) item.content = null;
    zipAttachment = null;
    await fsp.rm(caminhoZip, { force: true }).catch(() => {});
    await runGcComLog(`pós-parte-${numeroParte}`, meta);
}

// Cada denúncia tem uma pasta temporária para os anexos e o ZIP; ela some no fim.
async function finalizarDenuncia(client, denuncia, signal = null) {
    let pasta = null;
    try {
        pasta = await criarPastaTemp();
        return await finalizarDenunciaNaPasta(client, denuncia, signal, pasta);
    } finally {
        await apagarPasta(pasta);
    }
}

async function finalizarDenunciaNaPasta(client, denuncia, signal, pasta) {
    let guild     = null;
    let guildName = '';
    let houveErroCritico = false;
    let totalMensagens        = 0;
    let anexosBaixados        = 0;
    let avataresBaixados      = 0;
    let duracaoProcessamento  = 0;
    try {
        if (!denuncia.guildId) {
            log.warn(`Denúncia ignorada: guildId ausente`, { guildName: 'Desconhecido' });
            return false;
        }

        const [config, fetchedGuild] = await Promise.all([
            getCachedConfig(denuncia.guildId),
            Promise.resolve(client.guilds.cache.get(denuncia.guildId)),
        ]);

        guild     = fetchedGuild;
        guildName = guild ? guild.name : 'Servidor desconhecido';

        const meta = {
            guildName,
            denunciaId: String(denuncia._id),
            threadId:   denuncia.threadId || undefined,
            channelId:  denuncia.channelId || undefined,
        };

        
        
        
        const logChannelIds = [...new Set([
            config?.channels?.cloud,
            config?.channels?.backup,
        ].filter(Boolean))];
        if (logChannelIds.length === 0) {
            log.error(
                `Canal de log não configurado para este servidor — denúncia será finalizada SEM exportação de anexos. ` +
            `Configure "channels.cloud" nas configurações do servidor para habilitar a exportação completa.`,
                meta
            );
            try {
                await Denuncia.findByIdAndUpdate(denuncia._id, {
                    status:                      'finalizada',
                    dataAtualizacao:             new Date(),
                    'ultimaEdicao.motivoEdicao': `Finalizado automaticamente após ${DIAS_PARA_FINALIZAR} dias — SEM exportação, pois o servidor não possui canal de log configurado`,
                    'ultimaEdicao.data':         new Date(),
                });
            } catch (err) {
                log.error(`Falha ao atualizar status no banco (fallback sem canal de log): ${err.message}`, meta);
            }
            return false;
        }

        const logsChannels = (await Promise.all(logChannelIds.map(channelId => buscarCanal(client, channelId))))
            .filter(channel => channel?.isTextBased?.());
        if (logsChannels.length === 0) {
            log.error(`Nenhum canal de arquivamento encontrado: ${logChannelIds.join(', ')}`, meta);
            return false;
        }

        let falhaPassageira = null;
        const buscar = (id, label) => comRetry(() => client.channels.fetch(id, { cache: false }), { label, meta, isRetryable: e => !canalSumiu(e) })
            .catch(e => {
                if (!canalSumiu(e)) falhaPassageira ||= e;
                log.warn(`Erro ao ${label} após tentativas: ${e.message}`, meta);
                return null;
            });
        const [thread, channel] = await Promise.all([
            denuncia.threadId ? buscar(denuncia.threadId, 'buscar thread') : Promise.resolve(null),
            denuncia.channelId ? buscar(denuncia.channelId, 'buscar canal') : Promise.resolve(null),
        ]);
        // Rede caiu (ex.: EAI_AGAIN): não finaliza sem exportar; a denúncia volta no próximo ciclo.
        if (falhaPassageira) {
            log.warn(`Discord inacessível agora (${falhaPassageira.code || falhaPassageira.message}) — denúncia NÃO finalizada; tenta de novo no próximo ciclo.`, meta);
            return false;
        }

        if (thread?.isThread?.()) {
            if (thread.archived) {
                try {
                    await thread.setArchived(false);
                    log.info(`Tópico desarquivado: ${denuncia._id}`, meta);
                } catch (err) {
                    log.warn(`Falha ao desarquivar tópico — denúncia será reavaliada no próximo ciclo: ${err.message}`, meta);
                    return false;
                }
            }

            if (['reivindicada', 'reivindicacao', 'analise'].includes(String(denuncia.status).toLowerCase())) {
                let sucessoRecusaAuto = true;
                try {
                    await Denuncia.findByIdAndUpdate(denuncia._id, {
                        status: 'recusada',
                        dataAtualizacao: new Date(),
                        'ultimaEdicao.motivoEdicao': `Recusada automaticamente após ${DIAS_PARA_FINALIZAR} dias sem resolução`,
                        'ultimaEdicao.data': new Date(),
                    });
                    const recentMessages = await thread.messages.fetch({ limit: 10 }).catch(() => new Map());
                    const jaEnviada = Array.from(recentMessages.values()).some(m =>
                        m.content?.includes('❌ Denúncia recusada automaticamente após tempo limite sem resolução.')
                    );
                    if (!jaEnviada) {
                        await comRetry(
                            () => thread.send('❌ Denúncia recusada automaticamente após o tempo limite sem resolução. Caso deseje recorrer, abra um ticket no suporte.'),
                            { label: 'enviar mensagem de recusa automática', meta }
                        );
                    }
                    thread.messages.cache.clear();
                    await thread.setLocked(true).catch(() => { sucessoRecusaAuto = false; });
                    await thread.setArchived(true).catch(() => { sucessoRecusaAuto = false; });
                    if (guild) guild.channels.cache.delete(thread.id);
                    // Os tópicos espelho fecham junto com o da denúncia.
                    await fecharEspelhos(client, denuncia._id, 'Denúncia recusada automaticamente.');
                    if (sucessoRecusaAuto) log.success(`Denúncia ${denuncia._id} recusada automaticamente.`, meta);
                } catch (err) {
                    log.error(`Erro ao recusar automaticamente: ${err.message}`, meta);
                    sucessoRecusaAuto = false;
                }
                return sucessoRecusaAuto;
            }

            const processStart = Date.now();

            const sortedMessages = await fetchAllThreadMessages(thread).catch(e => {
                log.warn(`Erro ao buscar mensagens: ${e.message}`, meta);
                return [];
            });

            totalMensagens = sortedMessages.length;
            log.info(`Tópico lido: ${chalk.white.bold(totalMensagens)} mensagem(ns) recuperada(s) em ${msStr(Date.now() - processStart)}`, meta);

            const avatarNameByUserId  = new Map();
            const attachmentNameByUrl = new Map();
            for (const msg of sortedMessages) {
                if (!avatarNameByUserId.has(msg.author.id)) {
                    avatarNameByUserId.set(msg.author.id, safeFileName(`avatar_${msg.author.id}.png`));
                }
                for (const attachment of msg.attachments.values()) {
                    if (!attachmentNameByUrl.has(attachment.url)) {
                        attachmentNameByUrl.set(attachment.url, safeFileName(`${msg.id}_${attachment.id}_${attachment.name || 'arquivo'}`));
                    }
                }
            }

            const authorIds  = [...new Set(sortedMessages.map(m => m.author.id))];
            const membersMap = new Map();
            for (const id of authorIds) {
                const member = await thread.guild.members.fetch({ user: id, cache: false }).catch(() => null);
                membersMap.set(id, member);
            }

            const executorTag  = 'Sistema Automatico';
            const baseFileName = safeFileName(`denuncia_${denuncia.messageId}_${denuncia.acusado}`);
            const statusMeta   = makeStatusMeta(denuncia.status);
            let zipHtmlContent = await generateHtmlString(
                thread, denuncia, executorTag, true,
                sortedMessages, avatarNameByUserId, attachmentNameByUrl, membersMap
            );

            let htmlAttachment;
            {
                const previewHtml = buildPreviewHtml(zipHtmlContent, attachmentNameByUrl);
                htmlAttachment = new AttachmentBuilder(Buffer.from(previewHtml, 'utf8'), {
                    name: `${baseFileName}_PREVIEW.html`,
                });
            }

            
            
            
            
            const estadoEnvio = { logMessages: new Map(), partsEnviadas: 0, houveErroCritico: false };
            const channelBatchers = logsChannels.map((logsChannel) => {
                const contadorPartes = { valor: 0 };
                const maxUploadBytes = getGuildUploadLimitBytes(logsChannel.guild || guild);
                const batcher = new ZipBatcher(maxUploadBytes, async (items) => {
                    await enviarParteComSplit(items, meta, {
                        logsChannels: [logsChannel],
                        pasta,
                        baseFileName,
                        contador: contadorPartes,
                        estado: estadoEnvio,
                    });
                }, meta);
                return { logsChannel, maxUploadBytes, batcher };
            });

            const htmlBuffer = Buffer.from(zipHtmlContent, 'utf8');
            for (const { batcher } of channelBatchers) {
                await batcher.add(`${baseFileName}.html`, htmlBuffer);
            }
            zipHtmlContent = null;

            let downloadedBytes  = 0;
            const anexosNaoArquivadosPorCanal = new Map(
                channelBatchers.map(({ logsChannel }) => [logsChannel.id, []])
            );
            for (const msg of sortedMessages) {
                if (signal?.aborted) { log.warn('Download de anexos abortado: timeout global do ciclo', meta); break; }
                if (downloadedBytes >= EXPORT.MAX_TOTAL_DOWNLOAD_BYTES) break;
                for (const attachment of msg.attachments.values()) {
                    if (signal?.aborted) break;
                    if (downloadedBytes >= EXPORT.MAX_TOTAL_DOWNLOAD_BYTES) break;
                    try {
                        const bytesRestantes = EXPORT.MAX_TOTAL_DOWNLOAD_BYTES - downloadedBytes;
                        
                        const limiteEfetivo  = Math.min(EXPORT.MAX_SINGLE_DOWNLOAD_BYTES, bytesRestantes);
                        // Vídeo grande não é baixado: fica o link da mensagem (não expira, o
                        // tópico é só arquivado), economizando rede da hospedagem.
                        const anexo = { nome: attachment.name || 'arquivo', url: msg.url || attachment.url, tamanho: attachment.size || 0 };
                        if (attachment.size && attachment.size > limiteEfetivo) {
                            for (const { logsChannel } of channelBatchers) anexosNaoArquivadosPorCanal.get(logsChannel.id).push(anexo);
                            log.info(`Anexo grande (${mbStr(attachment.size)}) fica como link da mensagem: ${anexo.nome}`, meta);
                            continue;
                        }
                        marcarAtividade(`AutoFinalizador: baixando "${anexo.nome}" (${mbStr(attachment.size || 0)}) da denúncia ${meta.denunciaId}`);
                        const caminho = path.join(pasta, `anexo-${anexosBaixados}-${attachment.id || Date.now()}`);
                        const resultado = await baixarParaArquivo(attachment.url, caminho, { timeout: EXPORT.FETCH_TIMEOUT_MS, signal, maxBytes: limiteEfetivo });
                        if (!resultado.ok) {
                            if (resultado.tooLarge) {
                                for (const { logsChannel } of channelBatchers) anexosNaoArquivadosPorCanal.get(logsChannel.id).push(anexo);
                                log.info(`Anexo grande fica como link da mensagem: ${anexo.nome}`, meta);
                            }
                            continue;
                        }
                        downloadedBytes += resultado.bytes;
                        for (const { logsChannel, maxUploadBytes, batcher } of channelBatchers) {
                            if (resultado.bytes > maxUploadBytes) {
                                anexosNaoArquivadosPorCanal.get(logsChannel.id).push(anexo);
                                continue;
                            }
                            await batcher.add(`anexos/${attachmentNameByUrl.get(attachment.url)}`, { caminho, tamanho: resultado.bytes });
                        }
                        anexosBaixados++;
                    } catch (err) {
                        log.warn(`Falha ao baixar attachment: ${err.message}`, meta);
                    }
                }
            }

            for (const [uid, avatarName] of avatarNameByUserId.entries()) {
                if (signal?.aborted) { log.warn('Download de avatares abortado: timeout global do ciclo', meta); break; }
                if (downloadedBytes >= EXPORT.MAX_TOTAL_DOWNLOAD_BYTES) break;
                try {
                    const user = await client.users.fetch(uid, { cache: false }).catch(() => null);
                    if (!user) continue;
                    const urlAvatar = user.displayAvatarURL({ extension: 'png', size: EXPORT.AVATAR_SIZE });
                    let buf = avatarGuardado(urlAvatar);
                    if (!buf) {
                        const resultado = await fetchBufferComTimeout(urlAvatar, AVATAR_TIMEOUT_MS, signal, EXPORT.MAX_SINGLE_DOWNLOAD_BYTES);
                        if (!resultado.ok) continue;
                        buf = resultado.buffer;
                        guardarAvatar(urlAvatar, buf);
                    }
                    downloadedBytes += buf.length;
                    avataresBaixados++;
                    for (const { batcher, maxUploadBytes } of channelBatchers) {
                        if (buf.length <= maxUploadBytes) {
                            await batcher.add(`anexos/${avatarName}`, buf);
                        }
                    }
                    buf = null;
                    client.users.cache.delete(uid);
                } catch (err) {
                    log.warn(`Falha ao baixar avatar: ${err.message}`, meta);
                }
            }

            log.info(
                `Downloads concluídos: ${chalk.white.bold(anexosBaixados)} anexo(s) + ${chalk.white.bold(avataresBaixados)} avatar(es) ` +
                `= ${chalk.yellow(mbStr(downloadedBytes))} transferidos`,
                meta
            );
            logMemoria(`pós-download ${denuncia._id}`);

            for (const { logsChannel, batcher } of channelBatchers) {
                const anexosNaoArquivados = anexosNaoArquivadosPorCanal.get(logsChannel.id);
                if (anexosNaoArquivados.length > 0) {
                    const linksAnexos = [
                        `Anexos grandes não incluídos no ZIP da denúncia ${denuncia.messageId}`,
                        'Os arquivos abaixo são grandes demais para o ZIP e ficaram como link da mensagem no tópico da denúncia (o link não expira):',
                        '',
                        ...anexosNaoArquivados.flatMap((anexo, index) => [
                            `${index + 1}. ${anexo.nome}`,
                            anexo.url,
                            '',
                        ]),
                    ].join('\n');
                    await batcher.add(
                        `${baseFileName}_ANEXOS_GRANDES.txt`,
                        Buffer.from(linksAnexos, 'utf8')
                    );
                }
            }

            for (const { batcher } of channelBatchers) {
                await batcher.finalize();
            }

            for (const { logsChannel } of channelBatchers) {
                const anexosNaoArquivados = anexosNaoArquivadosPorCanal.get(logsChannel.id);
                if (anexosNaoArquivados.length > 0) {
                    // O Discord aceita até 2000 caracteres por mensagem: os links vão em
                    // quantas mensagens precisar (cada link do CDN tem uns 250).
                    const mensagens = [];
                    let atual = '⚠️ **Anexos grandes não incluídos no ZIP deste canal**\nFicaram como link da mensagem no tópico da denúncia (o link não expira):';
                    for (const anexo of anexosNaoArquivados) {
                        const item = `📎 **${String(anexo.nome).slice(0, 100)}**${anexo.tamanho ? ` (${mbStr(anexo.tamanho)})` : ''}\n${String(anexo.url).slice(0, 1800)}`;
                        if (atual.length + item.length + 2 > 2000) { mensagens.push(atual); atual = item; } else atual += `\n\n${item}`;
                    }
                    mensagens.push(atual);
                    for (const content of mensagens) {
                        await logsChannel.send({ content, allowedMentions: { parse: [] } })
                            .catch(error => log.warn(`Falha ao enviar links de anexos grandes: ${error.message}`, meta));
                    }
                }
            }

            houveErroCritico = houveErroCritico || estadoEnvio.houveErroCritico;

            duracaoProcessamento = Date.now() - processStart;

            thread.messages.cache.clear();
            sortedMessages.length = 0;
            membersMap.clear();
            avatarNameByUserId.clear();
            attachmentNameByUrl.clear();

            for (const id of authorIds) {
                if (guild) guild.members.cache.delete(id);
            }

            await runGcComLog('pós-batcher', meta);

            if (estadoEnvio.logMessages.size > 0) {
                try {
                    const denunciaMsgLink = `https://discord.com/channels/${denuncia.guildId}/${denuncia.channelId}/${denuncia.messageId}`;
                    const threadLink      = denuncia.threadId
                        ? `https://discord.com/channels/${denuncia.guildId}/${denuncia.threadId}` : null;

                    const linksHtml = [
                        `[🔗 Mensagem Original](${denunciaMsgLink})`,
                        threadLink ? `[🧵 Tópico Arquivado](${threadLink})` : null,
                    ].filter(Boolean).join(' • ');

                    const logEmbed = new EmbedBuilder()
                        .setColor(statusMeta.color)
                        .setAuthor({
                            name:    `📦 Denúncia Finalizada e Arquivada — ${guildName}`,
                            iconURL: guild?.iconURL({ extension: 'png', size: EXPORT.GUILD_ICON_SIZE }) || undefined,
                        })
                        .setThumbnail(guild?.iconURL({ extension: 'png', size: EXPORT.GUILD_ICON_SIZE }) || '')
                        .setDescription(
                            `> **Denúncia #${denuncia.messageId}** processada e arquivada automaticamente pelo sistema após ` +
                            `${DIAS_PARA_FINALIZAR} dias sem resolução manual.\n\n` +
                            `🗓️ **Criada em:** <t:${Math.floor(new Date(denuncia.dataCriacao).getTime() / 1000)}:f>\n` +
                            `📝 **Motivo:** ${denuncia.motivo || 'N/A'}\n` +
                            `👤 **Denunciante:** ${denuncia.denunciante || 'N/A'} (ID: \`${denuncia.criadoPor || 'N/A'}\`)\n` +
                            `🎯 **Acusado:** ${denuncia.acusado || 'N/A'}\n` +
                            (denuncia.provas ? `📎 **Provas:**\n${String(denuncia.provas).split('\n').map(p => `- ${p}`).join('\n')}\n` : '') +
                            (denuncia.motivoAceite ? `🟢 **Motivo do Aceite (Staff):** ${denuncia.motivoAceite}\n` : '') +
                            `\n${linksHtml}`
                        )
                        .addFields(
                            { name: '📌 Status Final',            value: `\`${statusMeta.label}\` (era \`${String(denuncia.status).toUpperCase()}\`)`, inline: false },
                            { name: '🏷️ ID da Denúncia',          value: `\`${denuncia._id}\``,                                inline: true },
                            { name: '💬 ID da Mensagem',           value: `\`${denuncia.messageId}\``,                          inline: true },
                            { name: '🌐 Servidor',                 value: `${guildName}\n\`${denuncia.guildId}\``,              inline: true },
                            { name: '📨 Mensagens Processadas',    value: `${totalMensagens}`,                                  inline: true },
                            { name: '📎 Anexos Baixados',          value: `${anexosBaixados}`,                                  inline: true },
                            { name: '🖼️ Avatares Baixados',        value: `${avataresBaixados}`,                               inline: true },
                            { name: '💾 Total Transferido',        value: mbStr(downloadedBytes),                              inline: true },
                            { name: '🗜️ Partes ZIP Enviadas',      value: `${estadoEnvio.partsEnviadas}`,                       inline: true },
                            { name: '⏱️ Tempo de Processamento',   value: msStr(duracaoProcessamento),                         inline: true },
                            { name: '📅 Data de Finalização',      value: `<t:${Math.floor(Date.now() / 1000)}:f>`,            inline: false }
                        )
                        .setFooter({
                            text:    `Sistema Althea • AutoFinalizador v1 • Prazo: ${DIAS_PARA_FINALIZAR} dias`,
                            iconURL: 'https://cdn-icons-png.flaticon.com/512/1828/1828640.png',
                        })
                        .setTimestamp();

                    for (const [channelId, logMessage] of estadoEnvio.logMessages) {
                        try {
                            await comRetry(
                                () => logMessage.edit({ embeds: [logEmbed] }),
                                { label: `editar embed de log (${channelId})`, meta: { ...meta, channelId } }
                            );
                        } catch (err) {
                            log.error(`Falha ao editar embed no canal ${channelId}: ${err.message}`, { ...meta, channelId });
                        }
                    }
                } catch (err) {
                    log.error(`Falha ao editar embed de log: ${err.message}`, meta);
                }
            }

            if (logsChannels.length > 0) {
                try {
                    for (const logsChannel of logsChannels) {
                        await logsChannel.send({
                            content: `**[PRÉ-VISUALIZAÇÃO]** ${thread.name} — Denúncia \`${denuncia._id}\` (Status: \`${statusMeta.label}\`)`,
                            files:   [htmlAttachment],
                        });
                    }
                } catch (err) {
                    log.warn(`Falha ao enviar preview: ${err.message}`, meta);
                }
            }

            const denunciante = await client.users.fetch(String(denuncia.criadoPor), { cache: false }).catch(() => null);
            // Enquanto o Discord estiver bloqueando as DMs do bot, não insiste.
            if (denunciante && !dmPausada()) {
                try {
                    const denunciaMsgLinkDm = `https://discord.com/channels/${denuncia.guildId}/${denuncia.channelId}/${denuncia.messageId}`;
                    const threadLinkDm = denuncia.threadId
                        ? `https://discord.com/channels/${denuncia.guildId}/${denuncia.threadId}` : null;
                    await denunciante.send({
                        embeds: [new EmbedBuilder()
                            .setColor(statusMeta.color)
                            .setTitle(`Denuncia Arquivada - Status: ${statusMeta.label}`)
                            .setDescription(
                                `Sua denuncia sobre **${denuncia.acusado}** foi finalizada automaticamente apos ${DIAS_PARA_FINALIZAR} dias sem resolucao.\n\n` +
                                `[🔗 Mensagem Original](${denunciaMsgLinkDm})` +
                                (threadLinkDm ? `\n[🧵 Tópico Encerrado](${threadLinkDm})` : '')
                            )
                            .addFields({ name: 'Motivo Registrado', value: String(denuncia.motivo || 'N/A') })
                            .setFooter({
                                text:    `${guildName} • Sistema Althea`,
                                iconURL: guild?.iconURL({ extension: 'png', size: EXPORT.GUILD_ICON_SIZE }) || undefined,
                            })
                            .setTimestamp()
                        ],
                        files: [htmlAttachment],
                    });
                } catch (err) {
                    registrarErroDeDM(err);
                    if (!CODIGOS_ESPERADOS.includes(err?.code)) log.warn(`Falha ao notificar denunciante: ${err.message}`, meta);
                }
                client.users.cache.delete(String(denuncia.criadoPor));
            }

            if (htmlAttachment) {
                htmlAttachment.attachment = null;
                htmlAttachment = null;
            }

            try {
                const recentMessages = await thread.messages.fetch({ limit: 10 }).catch(() => new Map());
                const jaEnviada = Array.from(recentMessages.values()).some(m =>
                    m.content?.includes('🚨 Denúncia Finalizada e Arquivada.')
                );
                if (!jaEnviada) {
                    await comRetry(
                        () => thread.send(`🚨 Denúncia Finalizada e Arquivada.\n\nCaso precise de reanálise ou queira recorrer da decisão, por favor, abra um TICKET no canal de suporte. Este tópico será trancado.`),
                        { label: 'enviar mensagem de arquivamento', meta }
                    );
                }
                thread.messages.cache.clear();
            } catch (err) {
                log.warn(`Falha ao enviar mensagem no tópico: ${err.message}`, meta);
            }

            await thread.setLocked(true).catch(err => {
                log.warn(`Falha ao trancar tópico: ${err.message}`, meta);
                houveErroCritico = true;
            });
            await thread.setArchived(true).catch(err => {
                log.warn(`Falha ao arquivar tópico: ${err.message}`, meta);
                houveErroCritico = true;
            });

            if (guild) guild.channels.cache.delete(thread.id);

            const logMessage = estadoEnvio.logMessages.values().next().value;
            if (logMessage) {
                try {
                    await Denuncia.findByIdAndUpdate(denuncia._id, {
                        logMessageId: logMessage.id,
                        $push: {
                            historico: {
                                acao:      'FINALIZADA_AUTOMATICAMENTE',
                                staffId:   'sistema',
                                data:      new Date(),
                                detalhes:  { messageLink: logMessage.url },
                            },
                        },
                    });
                } catch (err) {
                    log.warn(`Falha ao atualizar histórico no banco: ${err.message}`, meta);
                }
            }
        } else if (denuncia.threadId) {
            log.warn(
                `Tópico ${denuncia.threadId} não encontrado ou inacessível — denúncia será finalizada SEM exportação de anexos e SEM notificação ao denunciante.`,
                meta
            );
        } else {
            log.info(
                `Denúncia sem tópico vinculado — finalizando apenas com atualização de status (sem exportação/notificação por DM).`,
                meta
            );
        }

        if (channel?.isTextBased?.() && denuncia.messageId) {
            try {
                const mainMsg = await channel.messages.fetch(denuncia.messageId);
                if (mainMsg) {
                    const novoTexto = mainMsg.content.replace(
                        /\u27B1 \*\*Status\*\*: `[^`]*`/,
                        `\u27B1 **Status**: \`Finalizado 📦\``
                    );
                    if (novoTexto !== mainMsg.content) await mainMsg.edit({ content: novoTexto });
                }
            } catch (err) {
                // Mensagem apagada (10008): não há o que editar.
                if (err?.code !== 10008) log.warn(`Falha ao editar mensagem principal: ${err.message}`, meta);
            }
            channel.messages.cache.clear();
        }

        try {
            await Denuncia.findByIdAndUpdate(denuncia._id, {
                status:                         'finalizada',
                dataAtualizacao:                new Date(),
                'ultimaEdicao.motivoEdicao':    `Finalizado automaticamente apos ${DIAS_PARA_FINALIZAR} dias`,
                'ultimaEdicao.data':            new Date(),
            });
            log.success(`Status atualizado para 'finalizada': ${denuncia._id}`, meta);
            // Os tópicos espelho (armazém e registro) fecham junto com o da denúncia.
            await fecharEspelhos(client, denuncia._id, 'Denúncia finalizada automaticamente.');
        } catch (err) {
            log.warn(`Falha ao atualizar status no banco: ${err.message}`, meta);
            houveErroCritico = true;
        }

        if (houveErroCritico) {
            log.warn(
                `Denuncia ${denuncia._id} finalizada com falhas em etapas críticas — verifique os avisos acima.`,
                meta
            );
        } else {
            log.success(
                `Denúncia finalizada com sucesso — ` +
                `Denunciante: ${chalk.white(denuncia.denunciante || 'N/A')} | ` +
                `Acusado: ${chalk.white(denuncia.acusado || 'N/A')} | ` +
                `Mensagens: ${chalk.white(totalMensagens ?? 0)} | ` +
                `Anexos: ${chalk.white(anexosBaixados ?? 0)} | ` +
                `Duração: ${chalk.white(msStr(duracaoProcessamento ?? 0))}`,
                meta
            );
        }
        return !houveErroCritico;
    } catch (error) {
        log.error(`Erro ao finalizar ${denuncia._id}: ${error.message}`, { guildName, denunciaId: String(denuncia._id) });
        return false;
    }
}

let cicloContador = 0;

// Denúncia que falha espera cada vez mais antes de tentar de novo: 30 min, 2 h e depois 6 h.
// Sem isso, uma falha que se repete (ex.: o erro do ZIP) baixava os mesmos vídeos a cada
// 3 minutos, por horas, e a hospedagem pausou o bot pelo tráfego.
const ESPERAS_APOS_FALHA_MS = [30 * 60 * 1000, 2 * 60 * 60 * 1000, 6 * 60 * 60 * 1000];
const esperaAposFalha = new Map(); // denunciaId → { falhas, proximaEm }

function registrarFalha(denunciaId, agora = Date.now()) {
    const falhas = (esperaAposFalha.get(denunciaId)?.falhas || 0) + 1;
    const espera = ESPERAS_APOS_FALHA_MS[Math.min(falhas, ESPERAS_APOS_FALHA_MS.length) - 1];
    if (esperaAposFalha.size > 1000) esperaAposFalha.delete(esperaAposFalha.keys().next().value);
    esperaAposFalha.set(denunciaId, { falhas, proximaEm: agora + espera });
    return espera;
}

const emEspera = (agora = Date.now()) => [...esperaAposFalha.entries()].filter(([, e]) => e.proximaEm > agora).map(([id]) => id);

async function verificarEFinalizarDenuncias(client, signal = null) {
    const cicloId     = ++cicloContador;
    const cicloInicio = Date.now();
    const cicloMeta   = { cicloId };

    logMemoria('início do ciclo');

    const dataLimite = calcularDataLimite();
    const filtroFila = {
        dataCriacao: { $lte: dataLimite },
        guildId:     { $exists: true, $nin: [null, ''] },
        status:      { $in: STATUS_FINALIZAVEIS },
    };
    const naFila = await Denuncia.countDocuments(filtroFila).catch(() => 0);
    const lote   = loteDaFila(naFila);
    // As que falharam há pouco ficam de fora até a hora da próxima tentativa.
    const esperando = emEspera();
    const denuncias  = await Denuncia.find(esperando.length ? { ...filtroFila, _id: { $nin: esperando } } : filtroFila)
    .sort({ dataCriacao: 1 })
    .limit(lote)
    .lean();

    if (!denuncias || denuncias.length === 0) {
        log.info(`Nenhuma denúncia elegível encontrada (limite: criadas até ${dataLimite.toLocaleDateString('pt-BR')})`, cicloMeta);
        return { finalizadas: 0, erros: 0 };
    }

    log.info(`${chalk.yellow.bold(denuncias.length)} denuncia(s) para finalização nesta rodada.`, cicloMeta);

    let finalizadas = 0;
    let erros       = 0;

    for (let i = 0; i < denuncias.length; i++) {
        if (signal?.aborted) {
            log.warn('Ciclo abortado por timeout global, interrompendo processamento do lote.', cicloMeta);
            break;
        }
        // Memória alta: não baixa mais vídeos agora (a hospedagem mata o bot acima do limite).
        if (!await memoriaLivreParaTrabalhoPesado()) {
            log.warn(`Memória alta (${textoDaMemoria()}): o resto do lote fica para o próximo ciclo.`, cicloMeta);
            break;
        }

        const denuncia = denuncias[i];
        const itemMeta = { ...cicloMeta, denunciaId: String(denuncia._id) };
        marcarAtividade(`AutoFinalizador: denúncia ${denuncia._id}`);
        const inicio   = Date.now();
        log.info(
            `[${i + 1}/${denuncias.length}] Iniciando finalização — ` +
            `Acusado: ${chalk.white(denuncia.acusado)} | ` +
            `Denunciante: ${chalk.white(denuncia.denunciante)} | ` +
            `Status atual: ${chalk.white(String(denuncia.status).toUpperCase())}`,
            itemMeta
        );
        try {
            const sucesso = await finalizarDenuncia(client, denuncia, signal);
            const duracao = Date.now() - inicio;
            if (sucesso) {
                finalizadas++;
                esperaAposFalha.delete(String(denuncia._id));
                log.success(`Finalizada em ${chalk.white(msStr(duracao))}`, itemMeta);
            } else {
                erros++;
                const espera = registrarFalha(String(denuncia._id));
                log.error(`Falha ao finalizar após ${chalk.white(msStr(duracao))} — nova tentativa em ${msStr(espera)}`, itemMeta);
            }
        } catch (err) {
            erros++;
            const duracao = Date.now() - inicio;
            const espera = registrarFalha(String(denuncia._id));
            log.error(`Erro inesperado após ${msStr(duracao)} — ${err.message} — nova tentativa em ${msStr(espera)}`, itemMeta);
        }
        marcarAtividade('');
        await runGcComLog('pós-denuncia', itemMeta);
        if (i < denuncias.length - 1) await sleep(DELAY_ENTRE_ITENS_MS);
    }

    const duracaoCiclo = Date.now() - cicloInicio;
    log.info(
        `Ciclo concluído em ${chalk.white(msStr(duracaoCiclo))} — ` +
        `${chalk.green.bold(finalizadas)} finalizada(s), ${chalk.red.bold(erros)} com erro, de ${denuncias.length} processada(s).`,
        cicloMeta
    );
    return { finalizadas, erros };
}

let consecutiveErrors        = 0;
const MAX_CONSECUTIVE_ERRORS = 5;
let autoFinalizadorLock      = false;

function iniciarAutoFinalizador(client) {
    log.system(
        `Serviço iniciado — ` +
        `intervalo: ${chalk.white.bold(msStr(INTERVALO_CICLO_MS))} | ` +
        `prazo p/ finalização: ${chalk.white.bold(DIAS_PARA_FINALIZAR + ' dias')} | ` +
        `timeout do ciclo: ${chalk.white.bold(msStr(TIMEOUT_GLOBAL_CICLO_MS))} | ` +
        `lote máximo: ${chalk.white.bold(LOTE_MAXIMO)}. Primeira execução em 30s.`
    );

    const executar = async () => {
        if (autoFinalizadorLock) {
            log.warn('Execução anterior ainda em andamento — ciclo atual será ignorado para evitar sobreposição.');
            return;
        }
        autoFinalizadorLock = true;
        try {
            await criarCicloComTimeout(
                (signal) => verificarEFinalizarDenuncias(client, signal),
                TIMEOUT_GLOBAL_CICLO_MS,
                'AutoFinalizador'
            );
            if (consecutiveErrors > 0) {
                log.success(`Ciclo normalizado após ${consecutiveErrors} falha(s) consecutiva(s) anterior(es).`);
            }
            consecutiveErrors = 0;
        } catch (e) {
            consecutiveErrors++;
            log.error(`Falha no ciclo (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS} tentativas consecutivas): ${e.message}`);
            if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                log.error(`Limite de ${MAX_CONSECUTIVE_ERRORS} falhas consecutivas atingido — pausando o serviço por 5 minutos antes de tentar novamente.`);
                autoFinalizadorLock = false;
                await sleep(5 * 60 * 1000);
                consecutiveErrors = 0;
                log.system('Pausa de segurança concluída — retomando execuções normais.');
                return;
            }
        }
        autoFinalizadorLock = false;
        log.info(`Próxima verificação agendada para daqui a ${msStr(INTERVALO_CICLO_MS)}.`);
    };

    // Pastas temporárias que sobraram de uma queda no meio de uma finalização.
    require('../utils/arquivosTemp').limparTempAntigos().then(n => { if (n) log.info(`${n} pasta(s) temporária(s) antiga(s) apagada(s).`); }).catch(() => {});
    // Pelo agendador: aparece na Saúde do site (última rodada, duração e erros).
    return agendar('autoFinalizador', executar, INTERVALO_CICLO_MS, { atrasoInicialMs: 30 * 1000 });
}

module.exports = { canalSumiu, iniciarAutoFinalizador, fetchBufferComTimeout, loteDaFila, avatarGuardado, guardarAvatar, registrarFalha, emEspera, ZipBatcher, enviarParteComSplit };