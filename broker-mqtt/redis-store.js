// ======================================================
// CAMADA DE PERSISTÊNCIA NO REDIS
// ------------------------------------------------------
// Centraliza a conexão com o Redis, a modelagem das
// chaves e as operações de gravação e consulta usadas
// pelo gateway e pelo script de consulta.
// ======================================================

// Carrega o .env (Entrega 9) antes de ler process.env
import "./config.js";

import { createClient } from "redis";

// Pode conter a senha do Redis (redis://:senha@host:porta)
const REDIS_URL_CONEXAO =
  process.env.REDIS_URL || "redis://127.0.0.1:6379";

// Versão para logs e telas, com a senha mascarada
export const REDIS_URL = REDIS_URL_CONEXAO.replace(
  /\/\/([^@/]*)@/,
  (_, credenciais) => `//${credenciais.includes(":") ? credenciais.split(":")[0] + ":***" : "***"}@`
);

// Quantidade máxima de leituras mantidas no histórico
// de cada dispositivo (as mais antigas são descartadas).
export const HISTORY_MAX =
  Number(process.env.HISTORY_MAX || 1000);

// Tempo (s) sem contato após o qual o dispositivo é
// considerado offline. O ESP32 publica a cada 5 s,
// então 30 s tolera a perda de algumas mensagens.
export const PRESENCE_TTL_S =
  Number(process.env.PRESENCE_TTL_S || 30);


// ======================================================
// MODELAGEM DAS CHAVES
// ------------------------------------------------------
// Padrão: device:{deviceId}:{tipo}
// O deviceId vem do tópico MQTT ({deviceId}/telemetry),
// o que permite distinguir cada dispositivo.
// ======================================================

export const KEYS = {
  // SET com todos os dispositivos já vistos
  devices: () => "devices",

  // HASH com a última telemetria + estado do atuador
  state: (id) => `device:${id}:state`,

  // SORTED SET (score = timestamp ms) com as leituras
  history: (id) => `device:${id}:history`,

  // HASH com status online/offline e último contato
  presence: (id) => `device:${id}:presence`,

  // STRING com TTL: existe enquanto o dispositivo
  // estiver se comunicando ("batimento")
  heartbeat: (id) => `device:${id}:heartbeat`,

  // SORTED SET (score = envio em ms) com os requestIds
  // dos comandos enviados ao dispositivo
  commands: (id) => `device:${id}:commands`,

  // HASH com o ciclo de vida de um comando
  command: (id, requestId) => `device:${id}:command:${requestId}`
};

// Quantidade máxima de comandos mantidos por dispositivo
export const COMMANDS_MAX =
  Number(process.env.COMMANDS_MAX || 200);

// Canal pub/sub pelo qual a API pede ao gateway que
// publique um comando no MQTT.
export const COMMANDS_CHANNEL =
  process.env.COMMANDS_CHANNEL || "gateway:commands";

// Ciclo de vida de um comando:
//   enviado         -> publicado pelo gateway, sem confirmação
//   executado       -> ESP32 confirmou o estado pedido
//   divergente      -> ESP32 confirmou, mas com outro estado
//   sem_confirmacao -> prazo esgotado sem confirmação
export const STATUS_COMANDO = {
  enviado: "enviado",
  executado: "executado",
  divergente: "divergente",
  semConfirmacao: "sem_confirmacao"
};


// ======================================================
// CONEXÃO
// ======================================================

// aguardar=false: inicia a conexão em segundo plano e
// devolve o cliente na hora (usado pelo gateway, que não
// deve parar de receber MQTT se o Redis estiver fora).
export async function conectarRedis({ log = console, aguardar = true } = {}) {

  const client = createClient({
    url: REDIS_URL_CONEXAO,
    socket: {
      // Reconexão com espera crescente, limitada a 5 s
      reconnectStrategy: (tentativas) =>
        Math.min(tentativas * 500, 5000)
    }
  });

  client.on("error", (error) => {
    log.error(`Erro Redis: ${error.message}`);
  });

  client.on("reconnecting", () => {
    log.warn("Reconectando ao Redis...");
  });

  client.on("ready", () => {
    log.log(`Redis conectado: ${REDIS_URL}`);
  });

  const conexao = client.connect();

  if (aguardar) {
    await conexao;
  } else {
    conexao.catch((error) => {
      log.error(`Falha ao conectar no Redis: ${error.message}`);
    });
  }

  return client;
}

export async function fecharRedis(client) {

  if (typeof client.close === "function") {
    await client.close();
  } else {
    await client.quit();
  }
}


// ======================================================
// GRAVAÇÃO
// ======================================================

// Converte um objeto em campos string para o HASH.
// null é gravado como "null" para não perder a
// informação de "leitura inválida".
function paraHash(objeto) {

  const hash = {};

  for (const [campo, valor] of Object.entries(objeto)) {

    if (valor === undefined) {
      continue;
    }

    hash[campo] = String(valor);
  }

  return hash;
}

// Atualiza presença/último contato dentro de uma
// transação já aberta (MULTI).
function registrarContato(multi, deviceId, receivedAt, topic, status = "online") {

  multi.hSet(KEYS.presence(deviceId), {
    deviceId,
    status,
    lastSeen: receivedAt.toISOString(),
    lastSeenMs: String(receivedAt.getTime()),
    lastTopic: topic
  });

  multi.setEx(
    KEYS.heartbeat(deviceId),
    PRESENCE_TTL_S,
    receivedAt.toISOString()
  );
}

// Telemetria válida:
//   1) estado atual (HASH)          -> sobrescreve
//   2) histórico (SORTED SET)       -> acrescenta e limita
//   3) presença / último contato    -> atualiza
// Tudo em uma única transação MULTI/EXEC.
export async function salvarTelemetria(client, { topic, deviceId, mensagem, receivedAt = new Date() }) {

  const recebidoEm = receivedAt.toISOString();

  const estado = paraHash({
    deviceId,
    sensor: mensagem.sensor,
    valid: mensagem.valid,
    value: mensagem.value,
    unit: mensagem.unit,
    durationUs: mensagem.durationUs,
    sequence: mensagem.sequence,
    uptimeMs: mensagem.uptimeMs,
    wifiRssi: mensagem.wifiRssi,
    actuatorState: mensagem.actuatorState,
    updatedAt: recebidoEm,
    topic
  });

  const leitura = JSON.stringify({
    receivedAt: recebidoEm,
    sequence: mensagem.sequence,
    valid: mensagem.valid,
    value: mensagem.value,
    unit: mensagem.unit,
    wifiRssi: mensagem.wifiRssi,
    uptimeMs: mensagem.uptimeMs,
    actuatorState: mensagem.actuatorState ?? null
  });

  const multi = client.multi();

  multi.sAdd(KEYS.devices(), deviceId);

  multi.hSet(KEYS.state(deviceId), estado);

  multi.zAdd(KEYS.history(deviceId), {
    score: receivedAt.getTime(),
    value: leitura
  });

  // Mantém apenas as HISTORY_MAX leituras mais recentes
  multi.zRemRangeByRank(
    KEYS.history(deviceId),
    0,
    -(HISTORY_MAX + 1)
  );

  registrarContato(multi, deviceId, receivedAt, topic);

  await multi.exec();
}

// Comando publicado pelo gateway em {id}/command.
// Grava o comando como "enviado" e registra no estado
// o valor DESEJADO, sem alterar actuatorState, que só
// muda quando o dispositivo confirma.
export async function registrarComandoEnviado(client, { deviceId, comando, topic, sentAt = new Date() }) {

  const multi = client.multi();

  multi.sAdd(KEYS.devices(), deviceId);

  multi.hSet(KEYS.command(deviceId, comando.requestId), paraHash({
    requestId: comando.requestId,
    deviceId,
    action: comando.action,
    target: comando.target,
    value: comando.value,
    topic,
    status: STATUS_COMANDO.enviado,
    sentAt: sentAt.toISOString(),
    sentAtMs: sentAt.getTime()
  }));

  multi.zAdd(KEYS.commands(deviceId), {
    score: sentAt.getTime(),
    value: comando.requestId
  });

  multi.zRemRangeByRank(
    KEYS.commands(deviceId),
    0,
    -(COMMANDS_MAX + 1)
  );

  multi.hSet(KEYS.state(deviceId), paraHash({
    deviceId,
    desiredState: comando.value,
    pendingRequestId: comando.requestId,
    commandStatus: STATUS_COMANDO.enviado,
    commandSentAt: sentAt.toISOString()
  }));

  await multi.exec();
}

// Pede ao gateway que publique um comando já registrado.
// Devolve quantos gateways receberam o pedido: 0 significa
// que nenhum está no ar e o comando não será publicado.
export async function solicitarEnvioComando(client, { deviceId, comando }) {

  return client.publish(
    COMMANDS_CHANNEL,
    JSON.stringify({ deviceId, comando })
  );
}

// Assinar exige uma conexão exclusiva. O cliente refaz a
// assinatura sozinho quando o Redis volta.
export async function assinarPedidosDeComando(client, aoReceber) {

  const assinante = client.duplicate();

  assinante.on("error", () => {
    // A conexão principal já registra as falhas do Redis
  });

  await assinante.connect();
  await assinante.subscribe(COMMANDS_CHANNEL, aoReceber);

  return assinante;
}

// Confirmação de estado do atuador (tópico {id}/state).
// Se o requestId corresponder a um comando enviado pelo
// gateway, o comando passa para "executado" (ou
// "divergente"). Devolve o resultado da correlação.
// Mensagens retidas (retain) são reentregues pelo broker
// quando o gateway reinicia: não indicam contato recente
// do dispositivo, que pode estar desligado.
export async function salvarEstadoAtuador(client, { topic, deviceId, mensagem, retained = false, receivedAt = new Date() }) {

  const chaveComando =
    KEYS.command(deviceId, mensagem.requestId);

  const comando =
    converterHash(await client.hGetAll(chaveComando));

  const correlacionado =
    comando.requestId === mensagem.requestId;

  // Confirmação retida reentregue (ex.: gateway
  // reiniciado) não deve reprocessar o comando.
  const jaConfirmado =
    correlacionado &&
    comando.status !== STATUS_COMANDO.enviado &&
    comando.status !== STATUS_COMANDO.semConfirmacao;

  // Estado retido já conhecido: mantém o horário da
  // confirmação original.
  const jaConhecido =
    retained &&
    await client.hGet(KEYS.state(deviceId), "lastRequestId") === mensagem.requestId;

  let status = null;
  let latenciaMs = null;

  const multi = client.multi();

  multi.sAdd(KEYS.devices(), deviceId);

  // Estado confirmado: vem sempre do dispositivo
  multi.hSet(KEYS.state(deviceId), paraHash({
    deviceId,
    actuator: mensagem.actuator,
    actuatorState: mensagem.state,
    lastRequestId: mensagem.requestId,
    actuatorUpdatedAt: jaConhecido ? undefined : receivedAt.toISOString()
  }));

  if (correlacionado && !jaConfirmado) {

    status =
      mensagem.state === comando.value
        ? STATUS_COMANDO.executado
        : STATUS_COMANDO.divergente;

    latenciaMs =
      receivedAt.getTime() - comando.sentAtMs;

    multi.hSet(chaveComando, paraHash({
      status,
      confirmedState: mensagem.state,
      confirmedAt: receivedAt.toISOString(),
      latencyMs: latenciaMs
    }));

    multi.hSet(KEYS.state(deviceId), paraHash({
      commandStatus: status,
      lastConfirmedRequestId: mensagem.requestId,
      commandConfirmedAt: receivedAt.toISOString()
    }));

    multi.hDel(KEYS.state(deviceId), "pendingRequestId");
  }

  if (!retained) {
    registrarContato(multi, deviceId, receivedAt, topic);
  }

  await multi.exec();

  return {
    correlacionado,
    jaConfirmado,
    status,
    latenciaMs,
    valorPedido: correlacionado ? comando.value : null
  };
}

// Prazo de confirmação esgotado: só altera o comando se
// ele ainda estiver "enviado". Devolve true se marcou.
export async function marcarSemConfirmacao(client, { deviceId, requestId, at = new Date() }) {

  const chaveComando =
    KEYS.command(deviceId, requestId);

  const status =
    await client.hGet(chaveComando, "status");

  if (status !== STATUS_COMANDO.enviado) {
    return false;
  }

  const multi = client.multi();

  multi.hSet(chaveComando, {
    status: STATUS_COMANDO.semConfirmacao,
    timeoutAt: at.toISOString()
  });

  // Só mexe no estado se ainda for o comando pendente
  const pendente =
    await client.hGet(KEYS.state(deviceId), "pendingRequestId");

  if (pendente === requestId) {
    multi.hSet(KEYS.state(deviceId), {
      commandStatus: STATUS_COMANDO.semConfirmacao
    });
  }

  await multi.exec();

  return true;
}

// Disponibilidade (tópico {id}/availability):
// "online" ao conectar e "offline" via Last Will.
// Mensagens retidas (retain) atualizam apenas o status,
// pois não indicam contato recente do dispositivo.
export async function salvarDisponibilidade(client, { topic, deviceId, status, retained = false, receivedAt = new Date() }) {

  const multi = client.multi();

  multi.sAdd(KEYS.devices(), deviceId);

  if (status === "offline") {

    multi.hSet(KEYS.presence(deviceId), {
      deviceId,
      status: "offline",
      offlineAt: receivedAt.toISOString(),
      lastTopic: topic
    });

    multi.del(KEYS.heartbeat(deviceId));

  } else if (retained) {

    multi.hSet(KEYS.presence(deviceId), {
      deviceId,
      status
    });

  } else {

    registrarContato(multi, deviceId, receivedAt, topic, status);
  }

  await multi.exec();
}


// ======================================================
// CONSULTA
// ======================================================

// Converte os campos string do HASH de volta para
// tipos JavaScript (número, booleano e null).
function converterHash(hash) {

  const resultado = {};

  for (const [campo, texto] of Object.entries(hash)) {

    if (texto === "true" || texto === "false") {
      resultado[campo] = texto === "true";
    } else if (texto === "null") {
      resultado[campo] = null;
    } else if (texto !== "" && !Number.isNaN(Number(texto)) && !campo.endsWith("Id")) {
      resultado[campo] = Number(texto);
    } else {
      resultado[campo] = texto;
    }
  }

  return resultado;
}

export async function listarDispositivos(client) {

  const ids = await client.sMembers(KEYS.devices());

  return ids.sort();
}

export async function dispositivoExiste(client, deviceId) {

  return Boolean(
    await client.sIsMember(KEYS.devices(), deviceId)
  );
}

export async function consultarEstado(client, deviceId) {

  const hash = await client.hGetAll(KEYS.state(deviceId));

  if (Object.keys(hash).length === 0) {
    return null;
  }

  return converterHash(hash);
}

// Últimas N leituras (mais recentes primeiro)
export async function consultarHistorico(client, deviceId, limite = 10) {

  const itens = await client.zRange(
    KEYS.history(deviceId),
    0,
    limite - 1,
    { REV: true }
  );

  return itens.map((item) => JSON.parse(item));
}

// Leituras entre duas datas (mais antigas primeiro)
export async function consultarHistoricoPeriodo(client, deviceId, inicio, fim = new Date()) {

  const itens = await client.zRangeByScore(
    KEYS.history(deviceId),
    inicio.getTime(),
    fim.getTime()
  );

  return itens.map((item) => JSON.parse(item));
}

export async function consultarComando(client, deviceId, requestId) {

  const hash = await client.hGetAll(KEYS.command(deviceId, requestId));

  if (Object.keys(hash).length === 0) {
    return null;
  }

  return converterHash(hash);
}

// Últimos N comandos (mais recentes primeiro)
export async function consultarComandos(client, deviceId, limite = 10) {

  const ids = await client.zRange(
    KEYS.commands(deviceId),
    0,
    limite - 1,
    { REV: true }
  );

  const comandos = await Promise.all(
    ids.map((id) => consultarComando(client, deviceId, id))
  );

  return comandos.filter(Boolean);
}

export async function contarHistorico(client, deviceId) {

  return client.zCard(KEYS.history(deviceId));
}

// Presença: combina o HASH de presença com a existência
// da chave de heartbeat (TTL) para decidir se o
// dispositivo está realmente online.
export async function consultarPresenca(client, deviceId) {

  const [hash, ttl] = await Promise.all([
    client.hGetAll(KEYS.presence(deviceId)),
    client.ttl(KEYS.heartbeat(deviceId))
  ]);

  if (Object.keys(hash).length === 0) {
    return null;
  }

  const presenca = converterHash(hash);

  const batimentoAtivo = ttl > 0;

  presenca.heartbeatTtlS = batimentoAtivo ? ttl : 0;

  presenca.online =
    presenca.status === "online" && batimentoAtivo;

  if (presenca.lastSeenMs) {
    presenca.secondsSinceLastSeen = Math.round(
      (Date.now() - presenca.lastSeenMs) / 1000
    );
  }

  return presenca;
}
