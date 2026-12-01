// Primeiro import: carrega o .env antes dos demais módulos
import {
  ID_VALIDO,
  credenciaisGateway
} from "./config.js";

import mqtt from "mqtt";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import {
  COMMANDS_CHANNEL,
  REDIS_URL,
  conectarRedis,
  assinarPedidosDeComando,
  salvarTelemetria,
  salvarEstadoAtuador,
  salvarDisponibilidade,
  registrarComandoEnviado,
  marcarSemConfirmacao,
  consultarEstado,
  STATUS_COMANDO,
  fecharRedis
} from "./redis-store.js";

const BROKER =
  process.env.MQTT_URL || "mqtt://127.0.0.1:1883";

const CLIENT_ID = "gateway-node-iot3";

// Dispositivo usado quando o comando não informa um
const DEVICE_ID_PADRAO =
  process.env.DEVICE_ID || "irrigacao01";

// Prazo para o dispositivo confirmar um comando
const COMMAND_TIMEOUT_MS =
  Number(process.env.COMMAND_TIMEOUT_MS || 10000);

// requestId -> timer do prazo de confirmação
const comandosPendentes = new Map();

// Tópicos assinados ("+" = qualquer deviceId)
const TOPIC_TELEMETRY = "+/telemetry";
const TOPIC_STATE = "+/state";
const TOPIC_AVAILABILITY = "+/availability";

const TOPICOS = [
  TOPIC_TELEMETRY,
  TOPIC_STATE,
  TOPIC_AVAILABILITY
];

const LOG_DIR = path.resolve("logs");

const LOG_VALIDAS =
  path.join(LOG_DIR, "mensagens-validas.log");

const LOG_INVALIDAS =
  path.join(LOG_DIR, "mensagens-invalidas.log");

const LOG_FALHAS_REDIS =
  path.join(LOG_DIR, "falhas-redis.log");

fs.mkdirSync(LOG_DIR, {
  recursive: true
});


// ======================================================
// CONEXÃO COM O REDIS
// ------------------------------------------------------
// A conexão é iniciada em segundo plano: se o Redis
// estiver fora do ar, o gateway continua recebendo e
// validando MQTT e registra a falha em log.
// ======================================================

const redis = await conectarRedis({
  aguardar: false
});

// Sem await: com o Redis fora do ar a assinatura fica
// aguardando a conexão, sem travar o gateway.
assinarPedidosDeComando(redis, tratarPedidoDaApi)
  .then(() => {
    console.log(`Canal de comandos da API assinado: ${COMMANDS_CHANNEL}`);
  })
  .catch((error) => {
    console.error(`Falha ao assinar comandos da API: ${error.message}`);
  });


// ======================================================
// CONEXÃO COM O BROKER MQTT
// ======================================================

// Credenciais do .env (Entrega 9): o broker só aceita
// comandos publicados com o usuário do gateway.
const client = mqtt.connect(BROKER, {
  clientId: CLIENT_ID,
  ...credenciaisGateway(),
  reconnectPeriod: 2000
});

client.on("reconnect", () => {
  console.warn("Reconectando ao broker MQTT...");
});

client.on("offline", () => {
  console.warn("!!! Broker MQTT indisponível: gateway offline, tentando reconectar.");
});

client.on("connect", () => {

  console.log("========================================");
  console.log(" GATEWAY MQTT + REDIS INICIADO");
  console.log("========================================");

  console.log(`Broker: ${BROKER}`);
  console.log(`Redis: ${REDIS_URL}`);
  console.log(`Client ID: ${CLIENT_ID}`);

  client.subscribe(
    TOPICOS,
    {
      qos: 1
    },
    (error) => {

      if (error) {
        console.error(
          "Erro ao assinar tópicos:",
          error.message
        );

        return;
      }

      TOPICOS.forEach((topico) => {
        console.log(`Tópico assinado: ${topico}`);
      });

      console.log(
        "Aguardando mensagens..."
      );

      console.log();
      console.log("Comandos do gateway (digite e tecle Enter):");
      console.log("  on  [deviceId]    -> ligar a bomba");
      console.log("  off [deviceId]    -> desligar a bomba");
      console.log("  estado [deviceId] -> estado salvo no Redis");
      console.log(`  (deviceId padrão: ${DEVICE_ID_PADRAO})`);
    }
  );
});

client.on("message", (topic, payload, packet) => {

  console.log();
  console.log("========================================");
  console.log(" NOVA MENSAGEM MQTT");
  console.log("========================================");

  console.log(`Tópico: ${topic}`);

  const texto =
    payload.toString();

  const partes =
    topic.split("/");

  const tiposValidos = [
    "telemetry",
    "state",
    "availability"
  ];

  if (
    partes.length !== 2 ||
    !tiposValidos.includes(partes[1])
  ) {

    registrarInvalida({
      topic,
      payload: texto,
      erros: [
        "Estrutura de tópico inválida."
      ]
    });

    return;
  }

  const [deviceIdTopico, tipo] =
    partes;

  console.log(
    `Dispositivo identificado: ${deviceIdTopico}`
  );

  // ----------------------------------------------------
  // AVAILABILITY: texto simples "online" / "offline"
  // ----------------------------------------------------

  if (tipo === "availability") {

    tratarDisponibilidade(
      topic,
      deviceIdTopico,
      texto,
      packet.retain
    );

    return;
  }

  // ----------------------------------------------------
  // TELEMETRY e STATE: JSON
  // ----------------------------------------------------

  let mensagem;

  try {

    mensagem =
      JSON.parse(texto);

  } catch {

    registrarInvalida({
      topic,
      deviceId: deviceIdTopico,
      payload: texto,
      erros: [
        "Payload não contém JSON válido."
      ]
    });

    return;
  }

  const erros =
    tipo === "telemetry"
      ? validarTelemetria(mensagem, deviceIdTopico)
      : validarEstado(mensagem, deviceIdTopico);

  if (erros.length > 0) {

    registrarInvalida({
      topic,
      deviceId: deviceIdTopico,
      payload: mensagem,
      erros
    });

    return;
  }

  registrarValida(
    topic,
    deviceIdTopico,
    tipo,
    mensagem
  );

  if (tipo === "telemetry") {

    persistir(
      "telemetria",
      () => salvarTelemetria(redis, {
        topic,
        deviceId: deviceIdTopico,
        mensagem
      }),
      [
        `HSET  device:${deviceIdTopico}:state`,
        `ZADD  device:${deviceIdTopico}:history`,
        `HSET  device:${deviceIdTopico}:presence`,
        `SETEX device:${deviceIdTopico}:heartbeat`
      ]
    );

  } else {

    tratarConfirmacao(
      topic,
      deviceIdTopico,
      mensagem,
      packet.retain
    );
  }
});


// ======================================================
// ENVIO DE COMANDOS (gateway -> {id}/command)
// ------------------------------------------------------
// O comando é publicado com QoS 1 e gravado no Redis
// como "enviado". O estado da bomba (actuatorState) só
// muda quando o ESP32 confirma em {id}/state.
// ======================================================

const entrada = readline.createInterface({
  input: process.stdin
});

entrada.on("line", async (linha) => {

  const [acao = "", deviceId = DEVICE_ID_PADRAO] =
    linha.trim().split(/\s+/);

  const comando = acao.toLowerCase();

  if (comando === "") {
    return;
  }

  if (!ID_VALIDO.test(deviceId)) {
    console.log("deviceId inválido: use letras, números, '_', '-' ou '.'.");
    return;
  }

  if (comando === "on" || comando === "off") {
    await enviarComando(deviceId, comando === "on");
  } else if (comando === "estado") {
    await mostrarEstado(deviceId);
  } else {
    console.log("Use: on [deviceId], off [deviceId] ou estado [deviceId]");
  }
});

async function enviarComando(deviceId, valor) {

  if (!client.connected) {
    console.error("!!! Broker MQTT indisponível: comando não enviado.");
    return;
  }

  const topico = `${deviceId}/command`;

  const enviadoEm = new Date();

  const comando = {
    action: "set",
    target: "bomba",
    value: valor,
    requestId: `cmd-${enviadoEm.getTime()}`
  };

  // Grava antes de publicar: a confirmação do ESP32
  // pode chegar antes do fim da escrita no Redis.
  await persistir(
    "comando enviado",
    () => registrarComandoEnviado(redis, {
      deviceId,
      comando,
      topic: topico,
      sentAt: enviadoEm
    }),
    [
      `HSET  device:${deviceId}:command:${comando.requestId} status=${STATUS_COMANDO.enviado}`,
      `ZADD  device:${deviceId}:commands`,
      `HSET  device:${deviceId}:state desiredState=${valor} commandStatus=${STATUS_COMANDO.enviado}`
    ]
  );

  await publicarComando(deviceId, comando);
}

// Pedido da API: o comando já está gravado no Redis, e
// aqui ele só é conferido e publicado no MQTT.
async function tratarPedidoDaApi(texto) {

  let pedido;

  try {
    pedido = JSON.parse(texto);
  } catch {
    pedido = null;
  }

  const comando = pedido?.comando;

  // Conferido de novo aqui (defesa em profundidade): um
  // deviceId com "/" ou "+" mudaria o tópico publicado.
  if (
    typeof pedido?.deviceId !== "string" ||
    !ID_VALIDO.test(pedido.deviceId) ||
    typeof comando?.requestId !== "string" ||
    !ID_VALIDO.test(comando.requestId) ||
    Object.keys(comando).length !== 4 ||
    comando.action !== "set" ||
    comando.target !== "bomba" ||
    typeof comando.value !== "boolean"
  ) {

    registrarInvalida({
      topic: COMMANDS_CHANNEL,
      payload: texto,
      erros: [
        "Pedido de comando da API inválido."
      ]
    });

    return;
  }

  console.log();
  console.log(">>> COMANDO RECEBIDO DA API <<<");
  console.log(`Device ID: ${pedido.deviceId}`);
  console.log(`requestId: ${comando.requestId}`);

  await publicarComando(pedido.deviceId, comando);
}

// Comando já registrado como "enviado": inicia o prazo
// de confirmação e publica no MQTT.
async function publicarComando(deviceId, comando) {

  const topico = `${deviceId}/command`;

  const valor = comando.value;

  const timer = setTimeout(
    () => tratarSemConfirmacao(deviceId, comando.requestId),
    COMMAND_TIMEOUT_MS
  );

  comandosPendentes.set(comando.requestId, timer);

  // Publicar desconectado deixaria o comando na fila e a
  // bomba seria acionada minutos depois, quando o broker
  // voltasse. O prazo acima marca sem_confirmacao.
  if (!client.connected) {
    console.error("!!! Broker MQTT indisponível: comando não publicado.");
    return;
  }

  try {

    await client.publishAsync(
      topico,
      JSON.stringify(comando),
      { qos: 1 }
    );

  } catch (error) {

    console.error(`!!! Falha ao publicar comando: ${error.message}`);
    return;
  }

  console.log();
  console.log("========================================");
  console.log(" COMANDO PUBLICADO PELO GATEWAY");
  console.log("========================================");
  console.log(`Tópico: ${topico}`);
  console.log(`Payload: ${JSON.stringify(comando)}`);
  console.log(
    `Bomba: ${valor ? "LIGAR" : "DESLIGAR"} | aguardando confirmação (${COMMAND_TIMEOUT_MS / 1000} s)`
  );
}

async function tratarSemConfirmacao(deviceId, requestId) {

  comandosPendentes.delete(requestId);

  console.log();
  console.log(">>> COMANDO SEM CONFIRMAÇÃO <<<");
  console.log(`Device ID: ${deviceId}`);
  console.log(`requestId: ${requestId}`);
  console.log(
    `Nenhuma confirmação em ${COMMAND_TIMEOUT_MS / 1000} s: estado da bomba NÃO alterado.`
  );

  await persistir(
    "prazo do comando",
    () => marcarSemConfirmacao(redis, { deviceId, requestId }),
    [
      `HSET  device:${deviceId}:command:${requestId} status=${STATUS_COMANDO.semConfirmacao}`
    ]
  );
}

// Confirmação publicada pelo ESP32 após acionar a bomba
async function tratarConfirmacao(
  topic,
  deviceId,
  mensagem,
  retained
) {

  const timer =
    comandosPendentes.get(mensagem.requestId);

  if (timer) {
    clearTimeout(timer);
    comandosPendentes.delete(mensagem.requestId);
  }

  const resultado = await persistir(
    "estado do atuador",
    () => salvarEstadoAtuador(redis, {
      topic,
      deviceId,
      mensagem,
      retained
    }),
    [
      `HSET  device:${deviceId}:state actuatorState=${mensagem.state}`,

      // Mensagem retida não conta como contato
      ...(retained ? [] : [
        `HSET  device:${deviceId}:presence`,
        `SETEX device:${deviceId}:heartbeat`
      ])
    ]
  );

  if (!resultado) {
    return;
  }

  console.log();

  if (resultado.jaConfirmado) {

    console.log(
      `Confirmação ${mensagem.requestId} já processada` +
      (retained ? " (mensagem retida)" : "") +
      ": comando não alterado."
    );

  } else if (resultado.correlacionado) {

    console.log(">>> CONFIRMAÇÃO DE COMANDO <<<");
    console.log(`requestId: ${mensagem.requestId}`);
    console.log(
      `Pedido: ${resultado.valorPedido ? "LIGAR" : "DESLIGAR"} | confirmado: ${mensagem.state ? "LIGADA" : "DESLIGADA"}`
    );
    console.log(
      `Status: ${resultado.status.toUpperCase()} | latência: ${resultado.latenciaMs} ms`
    );
    console.log(`  HSET  device:${deviceId}:command:${mensagem.requestId} status=${resultado.status}`);
    console.log(`  HSET  device:${deviceId}:state commandStatus=${resultado.status}`);

  } else {

    console.log(
      `Estado informado pelo dispositivo (requestId ${mensagem.requestId}` +
      (retained ? ", mensagem retida" : "") +
      "): não corresponde a comando do gateway."
    );
  }
}

async function mostrarEstado(deviceId) {

  if (!redis.isReady) {
    console.error("!!! Redis indisponível.");
    return;
  }

  const estado = await consultarEstado(redis, deviceId);

  console.log();
  console.log(`HGETALL device:${deviceId}:state`);
  console.log(JSON.stringify(estado, null, 2));
}


// ======================================================
// VALIDAÇÕES
// ======================================================

function validarTelemetria(
  mensagem,
  deviceIdTopico
) {

  const erros = [];

  if (
    typeof mensagem !== "object" ||
    mensagem === null ||
    Array.isArray(mensagem)
  ) {

    return [
      "A mensagem deve ser um objeto JSON."
    ];
  }

  validarDeviceId(mensagem, deviceIdTopico, erros);

  if (
    typeof mensagem.sensor !== "string" ||
    mensagem.sensor.trim() === ""
  ) {

    erros.push(
      "Campo sensor ausente ou inválido."
    );
  }

  if (
    typeof mensagem.valid !== "boolean"
  ) {

    erros.push(
      "Campo valid deve ser boolean."
    );
  }

  if (
    typeof mensagem.unit !== "string"
  ) {

    erros.push(
      "Campo unit ausente ou inválido."
    );
  }

  if (mensagem.valid === true) {

    if (
      typeof mensagem.value !== "number" ||
      !Number.isFinite(mensagem.value)
    ) {

      erros.push(
        "Quando valid=true, value deve ser numérico."
      );
    }
  }

  if (
    mensagem.valid === false &&
    mensagem.value !== null
  ) {

    erros.push(
      "Quando valid=false, value deve ser null."
    );
  }

  if (
    !Number.isInteger(mensagem.sequence) ||
    mensagem.sequence < 0
  ) {

    erros.push(
      "sequence deve ser inteiro >= 0."
    );
  }

  if (
    typeof mensagem.uptimeMs !== "number" ||
    mensagem.uptimeMs < 0
  ) {

    erros.push(
      "uptimeMs ausente ou inválido."
    );
  }

  if (
    typeof mensagem.wifiRssi !== "number"
  ) {

    erros.push(
      "wifiRssi ausente ou inválido."
    );
  }

  return erros;
}

// Mensagem publicada pelo ESP32 em {id}/state
// { deviceId, actuator, state, requestId }
function validarEstado(
  mensagem,
  deviceIdTopico
) {

  const erros = [];

  if (
    typeof mensagem !== "object" ||
    mensagem === null ||
    Array.isArray(mensagem)
  ) {

    return [
      "A mensagem deve ser um objeto JSON."
    ];
  }

  validarDeviceId(mensagem, deviceIdTopico, erros);

  if (
    typeof mensagem.actuator !== "string" ||
    mensagem.actuator.trim() === ""
  ) {

    erros.push(
      "Campo actuator ausente ou inválido."
    );
  }

  if (
    typeof mensagem.state !== "boolean"
  ) {

    erros.push(
      "Campo state deve ser boolean."
    );
  }

  if (
    typeof mensagem.requestId !== "string" ||
    mensagem.requestId.trim() === ""
  ) {

    erros.push(
      "Campo requestId ausente ou inválido."
    );
  }

  return erros;
}

function validarDeviceId(
  mensagem,
  deviceIdTopico,
  erros
) {

  if (
    typeof mensagem.deviceId !== "string" ||
    mensagem.deviceId.trim() === ""
  ) {

    erros.push(
      "Campo deviceId ausente ou inválido."
    );

  } else if (
    mensagem.deviceId !== deviceIdTopico
  ) {

    erros.push(
      "deviceId da mensagem não corresponde ao tópico."
    );
  }
}


// ======================================================
// DISPONIBILIDADE (online / offline / Last Will)
// ======================================================

function tratarDisponibilidade(
  topic,
  deviceId,
  texto,
  retained
) {

  let status =
    texto.trim().toLowerCase();

  // Aceita também {"status":"online"}
  if (status.startsWith("{")) {

    try {
      status = String(
        JSON.parse(texto).status
      ).toLowerCase();
    } catch {
      status = "";
    }
  }

  if (
    status !== "online" &&
    status !== "offline"
  ) {

    registrarInvalida({
      topic,
      deviceId,
      payload: texto,
      erros: [
        "Disponibilidade deve ser \"online\" ou \"offline\"."
      ]
    });

    return;
  }

  console.log();
  console.log(">>> DISPONIBILIDADE <<<");
  console.log(`Device ID: ${deviceId}`);
  console.log(
    `Status: ${status.toUpperCase()}` +
    (retained ? " (mensagem retida)" : "")
  );

  persistir(
    "disponibilidade",
    () => salvarDisponibilidade(redis, {
      topic,
      deviceId,
      status,
      retained
    }),
    [
      `HSET  device:${deviceId}:presence status=${status}`,
      status === "offline"
        ? `DEL   device:${deviceId}:heartbeat`
        : `SETEX device:${deviceId}:heartbeat`
    ]
  );
}


// ======================================================
// PERSISTÊNCIA COM TRATAMENTO DE FALHA
// ======================================================

async function persistir(
  descricao,
  operacao,
  comandos
) {

  if (!redis.isReady) {

    registrarFalhaRedis(
      descricao,
      "Redis indisponível no momento."
    );

    return null;
  }

  try {

    const resultado = await operacao();

    console.log(
      `Persistido no Redis (${descricao}):`
    );

    comandos.forEach((comando) => {
      console.log(`  ${comando}`);
    });

    return resultado ?? true;

  } catch (error) {

    registrarFalhaRedis(
      descricao,
      error.message
    );

    return null;
  }
}

function registrarFalhaRedis(
  descricao,
  motivo
) {

  console.error(
    `!!! Falha ao persistir ${descricao}: ${motivo}`
  );

  fs.appendFileSync(
    LOG_FALHAS_REDIS,
    JSON.stringify({
      at: new Date().toISOString(),
      operacao: descricao,
      motivo
    }) + "\n",
    "utf8"
  );
}


// ======================================================
// LOGS EM ARQUIVO
// ======================================================

function registrarValida(
  topic,
  deviceId,
  tipo,
  mensagem
) {

  const registro = {
    receivedAt:
      new Date().toISOString(),

    topic,
    deviceId,
    status: "VALIDA",
    data: mensagem
  };

  console.log();
  console.log(">>> MENSAGEM VÁLIDA <<<");

  console.log(
    `Device ID: ${deviceId}`
  );

  if (tipo === "telemetry") {

    console.log(
      `Sensor: ${mensagem.sensor}`
    );

    console.log(
      `Valor: ${
        mensagem.value === null
          ? "NULL"
          : mensagem.value
      } ${mensagem.unit}`
    );

    console.log(
      `Sequência: ${mensagem.sequence}`
    );

    console.log(
      `RSSI: ${mensagem.wifiRssi} dBm`
    );

  } else {

    console.log(
      `Atuador: ${mensagem.actuator} -> ${
        mensagem.state ? "LIGADO" : "DESLIGADO"
      }`
    );
  }

  fs.appendFileSync(
    LOG_VALIDAS,
    JSON.stringify(registro) + "\n",
    "utf8"
  );
}

function registrarInvalida({
  topic,
  deviceId = null,
  payload,
  erros
}) {

  const registro = {
    receivedAt:
      new Date().toISOString(),

    topic,
    deviceId,
    status: "INVALIDA",
    errors: erros,
    payload
  };

  console.log();
  console.log(">>> MENSAGEM INVÁLIDA <<<");

  erros.forEach((erro) => {
    console.log(`- ${erro}`);
  });

  fs.appendFileSync(
    LOG_INVALIDAS,
    JSON.stringify(registro) + "\n",
    "utf8"
  );

  console.log(
    "Registro salvo em logs/mensagens-invalidas.log (não persistido no Redis)"
  );
}

client.on("error", (error) => {

  console.error(
    "Erro MQTT:",
    error.message
  );
});


// ======================================================
// ENCERRAMENTO
// ======================================================

process.on("SIGINT", async () => {

  console.log();
  console.log("Encerrando gateway...");

  comandosPendentes.forEach((timer) => clearTimeout(timer));

  client.end();

  try {
    if (redis.isOpen) {
      await fecharRedis(redis);
    }
  } catch {
    // ignorado no encerramento
  }

  process.exit(0);
});
