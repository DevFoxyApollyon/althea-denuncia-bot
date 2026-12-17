process.env.TZ = 'America/Sao_Paulo';
process.env.FORCE_COLOR = '3';
console.log('\x1b[36m' + '═'.repeat(60) + '\x1b[0m');
// Erros e avisos passam a ficar guardados para a tela "Saúde do bot" do site.
require('./utils/registroDeErros').instalarRegistroDeErros();
// Antes do discord.js carregar: a hospedagem às vezes mantém uma versão antiga no node_modules.
require('./utils/garantirDependencias').garantirDependencias();
require('dotenv').config();

const { log } = require('./utils/logger');
const { validarEnv } = require('./utils/env');

// Precisa rodar antes dos demais requires: os models abrem conexões ao carregar.
if (!validarEnv(log)) process.exit(1);

const { 
    Client, 
    GatewayIntentBits, 
    ActivityType,
    version: discordVersion
} = require('discord.js');
const chalk = require('chalk'); 
const packageJson = require('./package.json');

const commands = require('./utils/commands');
const { getConfig } = require('./utils/configCache');
const { registrarComandosSlash, registrarComandosNoServidor } = require('./commands/slash');
const { advancedMonitor } = require('./utils/advancedMonitoring');
const { setupRankJobs } = require('./jobs/rankJobs');
const { primaryConnection, secondaryConnection } = require('./utils/persistencia');
const { prepararRetencaoNoBanco } = require('./utils/retencaoDados');
const Config = require('./models/Config');
const { iniciarAutoFinalizador } = require('./jobs/autoFinalizador');
const { iniciarPoller } = require('./jobs/nicknamePoller');
const { iniciarLimpezaContasDuplicadas } = require('./jobs/Limparcontasduplicadas');
const { iniciarAvisoReivindicacao } = require('./jobs/avisoReivindicacao');
const { iniciarBackupDoBanco } = require('./jobs/backupBanco');
const { iniciarAlertaGamemode } = require('./jobs/alertaGamemode');
const { iniciarJobGamemode } = require('./services/ponteSamp/incertosGm');
const { limparDadosDoPc } = require('./services/ponteSamp/limpezaPc');
const { ponteLigada } = require('./services/ponteSamp/gestao');
const { iniciarLimpezaDeEspelhos } = require('./utils/espelhos');
const { registerMemberEvents } = require('./Handlers/memberEvents');
const { registerMessageEvents } = require('./Handlers/messageEvents');
const { registerInteractionEvents } = require('./Handlers/interactionEvents');
const { iniciarSite } = require('./site/servidor');

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildModeration
    ],
    sweepers: {
        messages: { interval: 3600, lifetime: 1800 },
        // Tópicos arquivados (milhares nos servidores) saem do cache depois de 4 h; o bot
        // busca de novo quando precisa.
        threads: { interval: 3600, lifetime: 14400 }
    },
    // O padrão do discord.js é desistir em 15 s. Vídeo grande (espelho dos tópicos, ZIP do
    // AutoFinalizador) com a rede da hospedagem limitada não sobe nesse tempo: dá 60 s.
    rest: { timeout: 60_000 }
});

let servidorDoSite = null;

registerMemberEvents(client, log);
registerMessageEvents(client, { log, getConfig });
registerInteractionEvents(client, log);
// Tópico de denúncia apagado: a denúncia sai da fila (não trava o bloqueio de pendências).
require('./utils/denunciasTravadas').registrarEventoDeTopicoApagado(client);
// Esperas curtas do Discord são normais (o discord.js espera sozinho): só as longas vão para o log.
client.rest.on('rateLimited', (info) => {
    if (info.timeToReset < 30_000) return;
    log.warn(`Limite do Discord: ${info.method} ${info.route} — aguardando ${Math.ceil(info.timeToReset / 1000)}s.`);
});

Promise.all([primaryConnection.asPromise(), secondaryConnection.asPromise()])
    .then(async () => {
        log.success('Bancos principal e secundário conectados.');
        client.login(process.env.DISCORD_TOKEN).catch(err => log.error('Login falhou: ' + err.message));

        // Os prazos de cada coleção (ver utils/retencaoDados.js) são aplicados em
        // segundo plano: percorrer os dois bancos leva tempo e o bot não precisa
        // esperar por isso para ficar online.
        (async () => {
            await prepararRetencaoNoBanco(primaryConnection.db);
            await prepararRetencaoNoBanco(secondaryConnection.db);
            await Config.createIndexes();
            log.success('Prazos de cada coleção aplicados; configurações e cadastros são permanentes.');
        })().catch(err => log.error('Não foi possível aplicar os prazos do banco: ' + err.message));
    })
    .catch((err) => {
        log.error('Erro Database: ' + err.message);
        process.exit(1);
    });

client.once('clientReady', async (readyClient) => {
    log.system(`BOT ONLINE: ${chalk.white.bold(readyClient.user.username)}`);

    log.info(`${chalk.bold('Versão do Bot:')} ${chalk.green(packageJson.version)}`);
    log.info(`${chalk.bold('Node.js:')} ${chalk.green(process.version)}`);
    log.info(`${chalk.bold('Discord.js:')} ${chalk.green(`v${discordVersion}`)}`);

    const env = process.env.NODE_ENV ?? 'development';
    log.info(`${chalk.bold('Ambiente:')} ${chalk.green(env)}`);
    if (env !== 'production') log.warn('Bot rodando em modo DESENVOLVIMENTO.');

    log.info(`${chalk.bold('Iniciado em:')} ${chalk.green(new Date().toLocaleString('pt-BR'))}`);

    const memoryUsage = (process.memoryUsage().heapUsed / 1024 / 1024).toFixed(2);
    const uptime = Math.floor(process.uptime() / 60);
    log.info(`${chalk.bold('Memória utilizada:')} ${chalk.green(memoryUsage)} MB`);
    log.info(`${chalk.bold('Uptime:')} ${chalk.green(uptime > 0 ? uptime + 'min' : '< 1min')}`);

    const cmdList = Object.keys(commands).map(nome => '!' + nome).join(', ');
    log.info(`${chalk.bold('Comandos carregados:')} ${chalk.green(cmdList)}`);

    // Em segundo plano: com limite de requisições do Discord o registro pode
    // demorar minutos e não pode segurar o resto da inicialização (site, jobs).
    registrarComandosSlash(readyClient, log)
        .catch(err => log.error('Falha ao registrar os comandos de barra: ' + err.message));

    let totalMembers = 0;
    readyClient.guilds.cache.forEach(guild => {
        totalMembers += guild.memberCount || 0;
    });

    log.info(`${chalk.bold('Servidores ativos (' + readyClient.guilds.cache.size + '):')}`);
    readyClient.guilds.cache.forEach(guild => {
        console.log(`${chalk.gray('  > ')}${chalk.white(guild.name)} ${chalk.gray('ID: ' + guild.id)} ${chalk.gray('| ' + (guild.memberCount || 0) + ' membros')}`);
    });

    log.info(`${chalk.bold('Total de membros:')} ${chalk.green(totalMembers)}`);

    setTimeout(() => {
        const ping = readyClient.ws.ping;
        log.info(`${chalk.bold('Latência WebSocket:')} ${chalk.white.bold(ping)}ms`);
        console.log(chalk.cyan.bold('═'.repeat(60)));
    }, 5000);

    setupRankJobs(client);
    iniciarLimpezaDeEspelhos(client);

    setTimeout(async () => {
        iniciarLimpezaContasDuplicadas();
        await iniciarPoller(client);
        console.log(chalk.cyan.bold('═'.repeat(60) + '\n'));
    }, 15_000);

    iniciarAutoFinalizador(client);
    iniciarAvisoReivindicacao(client);
    // O responsável vê os tópicos privados (até os antigos) sem precisar entrar.
    Config.find({ guildId: { $in: [...readyClient.guilds.cache.keys()] } }).lean()
        .then(configs => Promise.all(configs.map(config => require('./commands/denuncia').liberarTopicosPrivadosNoServidor(client, config))))
        .catch(err => log.warn('Falha ao liberar os tópicos privados para o responsável: ' + err.message));
    iniciarBackupDoBanco(client); // cópia diária do banco principal no secundário (falhou: tenta de novo e avisa)
    iniciarAlertaGamemode(client); // avisa quando a gamemode para de buscar pedidos
    iniciarJobGamemode(client); // ponte com a gamemode: pedido sem resposta vira incerto e vai para o Log Admin
    require('./services/ponteSamp/eventosGm').iniciarEventosGm(client); // ALTHEA 2.0: efeitos no Discord do que a API em Rust gravou (só com PONTE_GM_RUST_URL)
    require('./utils/saudeBanco').iniciarAlertaBanco(client); // banco fora do ar por mais de 1 min: aviso no Log Admin
    // Memória alta aparece no log; perto do limite do plano, o bot reinicia sozinho de forma
    // limpa (a hospedagem religa) em vez de ser morto sem aviso.
    require('./utils/memoria').iniciarRegistroDeMemoria({ aoPassarDoLimite: () => gracefulShutdown('memória alta', 1) });
    // Batimento: se a execução anterior caiu sem avisar, o log e a Saúde do site mostram.
    require('./utils/batimento').iniciarBatimento({ log }).catch(() => {});
    // O PC da staff saiu da ponte: apaga os dados dele e passa o que ficou para a gamemode.
    if (ponteLigada()) limparDadosDoPc(client).catch(err => log.warn('Falha ao limpar os dados do PC da staff: ' + err.message));
    // Ban permanente que ficou em "já setado": vira "Banimento aplicado" no Relatório de punições.
    if (ponteLigada()) require('./services/ponteSamp/pedidosGm').fecharBansJaSetados(client).catch(err => log.warn('Falha ao fechar os bans permanentes já setados: ' + err.message));
    // Punição que ficou sem jogador (IDs separados por espaço ou vírgula no aceite): refaz.
    if (ponteLigada()) require('./services/ponteSamp/aceite').refazerSemJogador(client).catch(err => log.warn('Falha ao refazer as punições sem jogador: ' + err.message));
    servidorDoSite = iniciarSite(client, log);

    readyClient.user.setPresence({
        activities: [{
            name: "Foxyapollyon na Twitch",
            type: ActivityType.Streaming,
            url: "https://www.twitch.tv/foxyapollyon"
        }],
        status: 'online'
    });
});

client.on('guildCreate', guild => {
    registrarComandosNoServidor(guild)
        .catch(err => log.warn(`Não foi possível registrar os comandos de barra em ${guild.name}: ${err.message}`));
});

client.on('error', err => log.error('Discord API Error: ' + err.message));

process.on('unhandledRejection', (reason) => {
    log.error('Rejeição não tratada: ' + (reason?.stack || reason));
    advancedMonitor.recordError(reason instanceof Error ? reason : new Error(String(reason)), 'unhandledRejection');
});

// Depois de uma exceção não capturada o estado do processo não é confiável:
// encerra com código de erro e deixa a hospedagem reiniciar o bot limpo.
process.on('uncaughtException', (error) => {
    log.error('ERRO CRÍTICO (encerrando para reiniciar): ' + (error?.stack || error));
    gracefulShutdown('uncaughtException', 1);
});

let encerrando = false;

async function gracefulShutdown(signal, exitCode = 0) {
    if (encerrando) return;
    encerrando = true;

    // Se alguma conexão travar ao fechar, não deixa o processo pendurado.
    setTimeout(() => process.exit(exitCode), 10_000).unref();

    log.warn(`Sinal ${signal} recebido. Encerrando bot com segurança...`);
    try {
        // Saída limpa marcada no banco: na volta, não conta como queda.
        await Promise.race([require('./utils/batimento').registrarSaida(signal), new Promise(r => setTimeout(r, 3000))]);
        servidorDoSite?.close();
        require('./utils/agendador').pararTodos();
        advancedMonitor.destroy();
        client.destroy();
        if (secondaryConnection.readyState === 1) {
            await secondaryConnection.close();
        }
        if (primaryConnection.readyState === 1) {
            await primaryConnection.close();
        }
        log.success('Bot encerrado com sucesso.');
    } catch (e) {
        log.error('Erro ao encerrar: ' + e.message);
    } finally {
        process.exit(exitCode);
    }
}

// A marca de saída vai para o arquivo na hora (síncrona): se a hospedagem encerrar o processo
// logo depois do sinal, o reinício não conta como queda.
process.on('SIGTERM', () => { require('./utils/batimento').marcarSaidaLocal('SIGTERM'); gracefulShutdown('SIGTERM'); });
process.on('SIGINT',  () => { require('./utils/batimento').marcarSaidaLocal('SIGINT'); gracefulShutdown('SIGINT'); });

module.exports = client;