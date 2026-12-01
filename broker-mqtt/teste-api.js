// ======================================================
// TESTE PONTA A PONTA: MQTT -> GATEWAY -> REDIS -> API
// ------------------------------------------------------
// Pré-requisitos rodando: broker.js, gateway.js, api.js
// e Redis. Simula o ESP32 publicando no broker e confere
// as respostas HTTP da API, inclusive o envio de comandos
// com confirmação. Usa dispositivos próprios
// de teste, removidos do Redis ao final.
//
//   node teste-api.js
// ======================================================

import { credenciaisDispositivo, exigirSegredo } from "./config.js";

import { spawn } from "node:child_process";

import mqtt from "mqtt";

// Chave das operações de controle (Entrega 9)
const API_TOKEN = exigirSegredo("API_TOKEN", { minimo: 16 });

import {
  KEYS,
  conectarRedis,
  fecharRedis
} from "./redis-store.js";

const BROKER =
  process.env.MQTT_URL || "mqtt://127.0.0.1:1883";

const API_URL =
  process.env.API_URL || "http://127.0.0.1:3000";

const DEVICE_ID = "api-teste-01";
const DEVICE_SO_PRESENCA = "api-teste-02";
const DEVICE_INEXISTENTE = "api-teste-inexistente";

const LEITURAS = 5;

// Segunda instância da API, apontada para um Redis que
// não existe, para testar a indisponibilidade.
const PORTA_SEM_REDIS = 3099;
const REDIS_FORA_DO_AR = "redis://127.0.0.1:6399";

// Outra instância em um canal que nenhum gateway assina,
// para testar o gateway fora do ar.
const PORTA_SEM_GATEWAY = 3098;
const CANAL_SEM_GATEWAY = "gateway:commands:sem-assinante";

// Prazo padrão do gateway (10 s) com folga
const PRAZO_CONFIRMACAO_MS =
  Number(process.env.COMMAND_TIMEOUT_MS || 10000) + 3000;

const esperar = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

let falhas = 0;

function verificar(descricao, condicao, detalhe = "") {

  if (!condicao) {
    falhas++;
  }

  console.log(
    `${condicao ? "[OK]   " : "[FALHA]"} ${descricao}` +
    (detalhe ? `  ->  ${detalhe}` : "")
  );
}

function titulo(texto) {

  console.log();
  console.log("========================================");
  console.log(` ${texto}`);
  console.log("========================================");
}

async function consultar(caminho, base = API_URL, opcoes = {}) {

  const resposta = await fetch(`${base}${caminho}`, opcoes);

  const contentType =
    resposta.headers.get("content-type") ?? "";

  return {
    status: resposta.status,
    contentType,
    location: resposta.headers.get("location"),
    corpo: await resposta.json()
  };
}

function enviarComando(deviceId, corpo, base = API_URL, tipo = "application/json") {

  return consultar(`/api/devices/${deviceId}/commands`, base, {
    method: "POST",
    headers: {
      "Content-Type": tipo,
      Authorization: `Bearer ${API_TOKEN}`
    },
    body: corpo
  });
}

async function aguardarStatusComando(deviceId, requestId, status, prazoMs) {

  const limite = Date.now() + prazoMs;

  let comando;

  do {
    await esperar(200);
    comando = await consultar(`/api/devices/${deviceId}/commands/${requestId}`);
  } while (
    comando.corpo.data?.status !== status &&
    Date.now() < limite
  );

  return comando;
}

function verificarErro(descricao, resposta, status, code) {

  verificar(
    descricao,
    resposta.status === status &&
      resposta.contentType.includes("application/json") &&
      resposta.corpo.error?.code === code &&
      typeof resposta.corpo.error?.message === "string",
    `HTTP ${resposta.status} ${resposta.corpo.error?.code}`
  );
}

async function limparDispositivos(redis) {

  for (const id of [DEVICE_ID, DEVICE_SO_PRESENCA]) {

    const comandos = await redis.zRange(KEYS.commands(id), 0, -1);

    await redis.del([
      ...comandos.map((requestId) => KEYS.command(id, requestId)),
      KEYS.commands(id),
      KEYS.state(id),
      KEYS.history(id),
      KEYS.presence(id),
      KEYS.heartbeat(id)
    ]);

    await redis.sRem(KEYS.devices(), id);
  }
}

function conectarDispositivo(clientId, willTopic) {

  return new Promise((resolve, reject) => {

    const cliente = mqtt.connect(BROKER, {
      clientId,
      ...credenciaisDispositivo(willTopic.split("/")[0]),
      reconnectPeriod: 0,
      will: {
        topic: willTopic,
        payload: "offline",
        qos: 1
      }
    });

    cliente.once("connect", () => resolve(cliente));
    cliente.once("error", reject);
  });
}

async function iniciarApiAuxiliar(porta, env) {

  const processo = spawn(process.execPath, ["api.js"], {
    stdio: "ignore",
    env: {
      ...process.env,
      API_PORT: String(porta),
      ...env
    }
  });

  for (let tentativa = 0; tentativa < 50; tentativa++) {

    try {
      await fetch(`http://127.0.0.1:${porta}/api/health`);
      return processo;
    } catch {
      await esperar(100);
    }
  }

  processo.kill();

  throw new Error(`A API auxiliar da porta ${porta} não iniciou.`);
}


// ------------------------------------------------------
// Preparação
// ------------------------------------------------------

const redis = await conectarRedis({
  log: { log() {}, warn() {}, error: console.error }
});

await limparDispositivos(redis);

let dispositivo;
let dispositivoSoPresenca;
let apiSemRedis;
let apiSemGateway;

// O dispositivo simulado só confirma enquanto isto for true
let confirmarComandos = true;

try {

  titulo("PREPARAÇÃO: DISPOSITIVO SIMULADO VIA MQTT");

  dispositivo = await conectarDispositivo(
    `${DEVICE_ID}-mqtt`,
    `${DEVICE_ID}/availability`
  );

  dispositivoSoPresenca = await conectarDispositivo(
    `${DEVICE_SO_PRESENCA}-mqtt`,
    `${DEVICE_SO_PRESENCA}/availability`
  );

  await dispositivo.subscribeAsync(`${DEVICE_ID}/command`, { qos: 1 });

  dispositivo.on("message", (topico, mensagem) => {

    if (!confirmarComandos) {
      return;
    }

    const comando = JSON.parse(mensagem.toString());

    dispositivo.publish(
      `${DEVICE_ID}/state`,
      JSON.stringify({
        deviceId: DEVICE_ID,
        actuator: "bomba_simulada",
        state: comando.value,
        requestId: comando.requestId
      }),
      { qos: 1 }
    );
  });

  const inicio = new Date();

  await dispositivo.publishAsync(`${DEVICE_ID}/availability`, "online", { qos: 1 });

  for (let i = 1; i <= LEITURAS; i++) {

    const valida = i !== LEITURAS;

    await dispositivo.publishAsync(
      `${DEVICE_ID}/telemetry`,
      JSON.stringify({
        deviceId: DEVICE_ID,
        sensor: "ultrassonico",
        valid: valida,
        value: valida ? 30 + i : null,
        unit: "cm",
        sequence: i,
        uptimeMs: i * 5000,
        wifiRssi: -50,
        actuatorState: false
      }),
      { qos: 1 }
    );

    await esperar(50);
  }

  await dispositivoSoPresenca.publishAsync(
    `${DEVICE_SO_PRESENCA}/availability`,
    "online",
    { qos: 1 }
  );

  await esperar(500);

  console.log(`${LEITURAS} leituras publicadas em ${DEVICE_ID}`);


  // ----------------------------------------------------
  titulo("1. CONSULTAS COM SUCESSO");
  // ----------------------------------------------------

  const saude = await consultar("/api/health");

  verificar(
    "GET /api/health informa Redis conectado",
    saude.status === 200 && saude.corpo.data?.redis === "conectado",
    `HTTP ${saude.status}`
  );

  const estado = await consultar(`/api/devices/${DEVICE_ID}/state`);

  verificar(
    "GET state devolve a última leitura",
    estado.status === 200 &&
      estado.contentType.includes("application/json") &&
      estado.corpo.data?.deviceId === DEVICE_ID &&
      estado.corpo.data?.sequence === LEITURAS,
    `HTTP ${estado.status}, sequence=${estado.corpo.data?.sequence}`
  );

  verificar(
    "GET state devolve tipos JSON (null e boolean, não texto)",
    estado.corpo.data?.value === null &&
      estado.corpo.data?.valid === false &&
      estado.corpo.data?.actuatorState === false,
    `value=${estado.corpo.data?.value}, valid=${estado.corpo.data?.valid}`
  );

  const historico = await consultar(`/api/devices/${DEVICE_ID}/history`);

  verificar(
    "GET history devolve todas as leituras, da mais recente à mais antiga",
    historico.status === 200 &&
      historico.corpo.data?.count === LEITURAS &&
      historico.corpo.data?.items
        .map((item) => item.sequence)
        .join() === "5,4,3,2,1",
    `HTTP ${historico.status}, count=${historico.corpo.data?.count}`
  );

  const limitado = await consultar(`/api/devices/${DEVICE_ID}/history?limit=2`);

  verificar(
    "GET history?limit=2 devolve só as 2 mais recentes",
    limitado.status === 200 &&
      limitado.corpo.data?.items.map((item) => item.sequence).join() === "5,4" &&
      limitado.corpo.data?.totalStored === LEITURAS,
    `count=${limitado.corpo.data?.count}, totalStored=${limitado.corpo.data?.totalStored}`
  );

  const de = encodeURIComponent(inicio.toISOString());

  const periodo = await consultar(
    `/api/devices/${DEVICE_ID}/history?from=${de}&limit=3`
  );

  verificar(
    "GET history?from&limit mantém a ordem e as mais recentes do período",
    periodo.status === 200 &&
      periodo.corpo.data?.items.map((item) => item.sequence).join() === "5,4,3",
    `sequences=${periodo.corpo.data?.items.map((item) => item.sequence)}`
  );

  const periodoAntigo = await consultar(
    `/api/devices/${DEVICE_ID}/history?to=2000-01-01T00:00:00Z`
  );

  verificar(
    "GET history em período sem leituras devolve 200 e lista vazia",
    periodoAntigo.status === 200 && periodoAntigo.corpo.data?.count === 0,
    `HTTP ${periodoAntigo.status}, count=${periodoAntigo.corpo.data?.count}`
  );

  const presenca = await consultar(`/api/devices/${DEVICE_ID}/presence`);

  verificar(
    "GET presence indica online e último contato",
    presenca.status === 200 &&
      presenca.corpo.data?.online === true &&
      presenca.corpo.data?.status === "online" &&
      typeof presenca.corpo.data?.lastSeen === "string",
    `online=${presenca.corpo.data?.online}, lastSeen=${presenca.corpo.data?.lastSeen}`
  );


  // ----------------------------------------------------
  titulo("2. COMANDOS");
  // ----------------------------------------------------

  const ligar = await enviarComando(DEVICE_ID, JSON.stringify({ value: true }));

  const idLigar = ligar.corpo.data?.requestId;

  verificar(
    "POST commands aceita o comando (202) e informa onde consultar",
    ligar.status === 202 &&
      typeof idLigar === "string" &&
      ligar.location === `/api/devices/${DEVICE_ID}/commands/${idLigar}`,
    `HTTP ${ligar.status}, requestId=${idLigar}`
  );

  const executado = await aguardarStatusComando(DEVICE_ID, idLigar, "executado", 3000);

  verificar(
    "GET commands/:id mostra o comando executado",
    executado.status === 200 &&
      executado.corpo.data?.status === "executado" &&
      executado.corpo.data?.confirmedState === true,
    `status=${executado.corpo.data?.status}, latência=${executado.corpo.data?.latencyMs} ms`
  );

  const ligada = await consultar(`/api/devices/${DEVICE_ID}/state`);

  verificar(
    "GET state mostra o estado confirmado pelo dispositivo",
    ligada.corpo.data?.actuatorState === true &&
      ligada.corpo.data?.commandStatus === "executado",
    `actuatorState=${ligada.corpo.data?.actuatorState}`
  );

  confirmarComandos = false;

  // Entrega 9: a API exige um intervalo mínimo entre
  // comandos ao mesmo dispositivo (429 antes disso).
  await esperar(Number(process.env.COMMAND_MIN_INTERVAL_MS ?? 1000) + 100);

  const semResposta = await enviarComando(DEVICE_ID, JSON.stringify({ value: false }));

  const expirado = await aguardarStatusComando(
    DEVICE_ID,
    semResposta.corpo.data?.requestId,
    "sem_confirmacao",
    PRAZO_CONFIRMACAO_MS
  );

  const inalterada = await consultar(`/api/devices/${DEVICE_ID}/state`);

  verificar(
    "Sem confirmação: comando expira e o estado da bomba não muda",
    expirado.corpo.data?.status === "sem_confirmacao" &&
      inalterada.corpo.data?.actuatorState === true &&
      inalterada.corpo.data?.desiredState === false,
    `status=${expirado.corpo.data?.status}, actuatorState=${inalterada.corpo.data?.actuatorState}`
  );

  confirmarComandos = true;

  verificarErro(
    "value que não é boolean",
    await enviarComando(DEVICE_ID, JSON.stringify({ value: "sim" })),
    400,
    "PARAMETRO_INVALIDO"
  );

  verificarErro(
    "Corpo sem value",
    await enviarComando(DEVICE_ID, "{}"),
    400,
    "PARAMETRO_INVALIDO"
  );

  verificarErro(
    "Corpo que não é application/json",
    await enviarComando(DEVICE_ID, JSON.stringify({ value: true }), API_URL, "text/plain"),
    400,
    "PARAMETRO_INVALIDO"
  );

  verificarErro(
    "JSON malformado",
    await enviarComando(DEVICE_ID, "{value"),
    400,
    "REQUISICAO_INVALIDA"
  );

  verificarErro(
    "POST commands em dispositivo inexistente",
    await enviarComando(DEVICE_INEXISTENTE, JSON.stringify({ value: true })),
    404,
    "DISPOSITIVO_NAO_ENCONTRADO"
  );

  verificarErro(
    "GET de comando inexistente",
    await consultar(`/api/devices/${DEVICE_ID}/commands/cmd-0`),
    404,
    "COMANDO_NAO_ENCONTRADO"
  );

  apiSemGateway = await iniciarApiAuxiliar(PORTA_SEM_GATEWAY, {
    COMMANDS_CHANNEL: CANAL_SEM_GATEWAY
  });

  const baseSemGateway = `http://127.0.0.1:${PORTA_SEM_GATEWAY}`;

  verificarErro(
    "Gateway fora do ar",
    await enviarComando(DEVICE_ID, JSON.stringify({ value: true }), baseSemGateway),
    503,
    "GATEWAY_INDISPONIVEL"
  );


  // ----------------------------------------------------
  titulo("3. PRESENÇA OFFLINE");
  // ----------------------------------------------------

  await redis.del(KEYS.heartbeat(DEVICE_ID));

  const semBatimento = await consultar(`/api/devices/${DEVICE_ID}/presence`);

  verificar(
    "Heartbeat expirado: offline, embora o Redis ainda diga online",
    semBatimento.corpo.data?.online === false &&
      semBatimento.corpo.data?.status === "offline" &&
      semBatimento.corpo.data?.reportedStatus === "online",
    `status=${semBatimento.corpo.data?.status}, reportedStatus=${semBatimento.corpo.data?.reportedStatus}`
  );

  dispositivo.stream.destroy();

  await esperar(500);

  const lastWill = await consultar(`/api/devices/${DEVICE_ID}/presence`);

  verificar(
    "Last Will: offline com offlineAt preenchido",
    lastWill.corpo.data?.reportedStatus === "offline" &&
      typeof lastWill.corpo.data?.offlineAt === "string",
    `offlineAt=${lastWill.corpo.data?.offlineAt}`
  );

  verificarErro(
    "POST commands com o dispositivo offline",
    await enviarComando(DEVICE_ID, JSON.stringify({ value: true })),
    409,
    "DISPOSITIVO_OFFLINE"
  );


  // ----------------------------------------------------
  titulo("4. ERROS: DISPOSITIVO E DADOS");
  // ----------------------------------------------------

  for (const recurso of ["state", "history", "presence"]) {

    verificarErro(
      `GET ${recurso} de dispositivo inexistente`,
      await consultar(`/api/devices/${DEVICE_INEXISTENTE}/${recurso}`),
      404,
      "DISPOSITIVO_NAO_ENCONTRADO"
    );
  }

  verificarErro(
    "GET state de dispositivo sem telemetria",
    await consultar(`/api/devices/${DEVICE_SO_PRESENCA}/state`),
    404,
    "SEM_DADOS"
  );

  const historicoVazio = await consultar(`/api/devices/${DEVICE_SO_PRESENCA}/history`);

  verificar(
    "GET history de dispositivo sem telemetria devolve lista vazia",
    historicoVazio.status === 200 && historicoVazio.corpo.data?.count === 0,
    `HTTP ${historicoVazio.status}, count=${historicoVazio.corpo.data?.count}`
  );


  // ----------------------------------------------------
  titulo("5. ERROS: REQUISIÇÃO");
  // ----------------------------------------------------

  const invalidas = [
    ["deviceId com ':'", "/api/devices/a:b/state"],
    ["limit=0", `/api/devices/${DEVICE_ID}/history?limit=0`],
    ["limit=abc", `/api/devices/${DEVICE_ID}/history?limit=abc`],
    ["limit acima do máximo", `/api/devices/${DEVICE_ID}/history?limit=100000`],
    ["limit repetido", `/api/devices/${DEVICE_ID}/history?limit=1&limit=2`],
    ["from inválido", `/api/devices/${DEVICE_ID}/history?from=ontem`],
    ["from numérico", `/api/devices/${DEVICE_ID}/history?from=1`],
    ["from depois de to", `/api/devices/${DEVICE_ID}/history?from=2026-02-01&to=2026-01-01`]
  ];

  for (const [descricao, caminho] of invalidas) {

    verificarErro(
      descricao,
      await consultar(caminho),
      400,
      "PARAMETRO_INVALIDO"
    );
  }

  verificarErro(
    "URL malformada",
    await consultar("/api/devices/%E0%A4%A/state"),
    400,
    "REQUISICAO_INVALIDA"
  );

  verificarErro(
    "Rota inexistente responde em JSON",
    await consultar("/api/nao-existe"),
    404,
    "ROTA_NAO_ENCONTRADA"
  );


  // ----------------------------------------------------
  titulo("6. ERROS: REDIS INDISPONÍVEL");
  // ----------------------------------------------------

  apiSemRedis = await iniciarApiAuxiliar(PORTA_SEM_REDIS, {
    REDIS_URL: REDIS_FORA_DO_AR
  });

  const baseSemRedis = `http://127.0.0.1:${PORTA_SEM_REDIS}`;

  for (const caminho of [
    "/api/health",
    `/api/devices/${DEVICE_ID}/state`,
    `/api/devices/${DEVICE_ID}/history`,
    `/api/devices/${DEVICE_ID}/presence`
  ]) {

    verificarErro(
      `GET ${caminho}`,
      await consultar(caminho, baseSemRedis),
      503,
      "REDIS_INDISPONIVEL"
    );
  }

  verificarErro(
    "POST commands",
    await enviarComando(DEVICE_ID, JSON.stringify({ value: true }), baseSemRedis),
    503,
    "REDIS_INDISPONIVEL"
  );

} finally {

  apiSemRedis?.kill();
  apiSemGateway?.kill();
  dispositivo?.end(true);
  dispositivoSoPresenca?.end(true);

  await esperar(300);

  await limparDispositivos(redis);
  await fecharRedis(redis);
}

titulo(falhas === 0 ? "RESULTADO: TODOS OS TESTES PASSARAM" : `RESULTADO: ${falhas} FALHA(S)`);

process.exit(falhas === 0 ? 0 : 1);
