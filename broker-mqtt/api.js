// ======================================================
// API HTTP/JSON DOS DISPOSITIVOS
// ------------------------------------------------------
// Disponibiliza ao sistema web os dados gravados pelo
// gateway no Redis e recebe comandos para a bomba:
//
//   GET /api/health
//   GET /api/devices/:deviceId/state
//   GET /api/devices/:deviceId/history
//   GET /api/devices/:deviceId/presence
//   POST /api/devices/:deviceId/commands
//   GET /api/devices/:deviceId/commands
//   GET /api/devices/:deviceId/commands/:requestId
//
// Também entrega o sistema web (pasta web/) em "/".
//
// Sucesso: { "data": { ... } }
// Erro:    { "error": { "code", "message" } }
// ======================================================

// Primeiro import: carrega o .env antes dos demais módulos
import { ID_VALIDO, exigirSegredo } from "./config.js";

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import express from "express";

import {
  HISTORY_MAX,
  REDIS_URL,
  conectarRedis,
  fecharRedis,
  dispositivoExiste,
  consultarEstado,
  consultarHistorico,
  consultarHistoricoPeriodo,
  contarHistorico,
  consultarPresenca,
  consultarComando,
  consultarComandos,
  registrarComandoEnviado,
  solicitarEnvioComando,
  marcarSemConfirmacao
} from "./redis-store.js";

// Por padrão só aceita conexões da própria máquina. Para
// abrir na rede local, defina API_HOST=0.0.0.0 no .env.
const API_HOST =
  process.env.API_HOST || "127.0.0.1";

const API_PORT =
  Number(process.env.API_PORT || 3000);

// Entrega 9: chave exigida nas operações de controle
// (POST /commands). As consultas continuam abertas.
const API_TOKEN = exigirSegredo("API_TOKEN", { minimo: 16 });

const HASH_TOKEN = createHash("sha256").update(API_TOKEN).digest();

// Intervalo mínimo entre dois comandos ao mesmo
// dispositivo: evita acionar a bomba em rajada.
const COMMAND_MIN_INTERVAL_MS =
  Number(process.env.COMMAND_MIN_INTERVAL_MS ?? 1000);

// deviceId -> horário (ms) do último comando aceito
const ultimoComando = new Map();

const LIMITE_PADRAO = 50;

const LIMITE_COMANDOS = 50;

// Pasta do sistema web, servida pela própria API: painel
// e API ficam na mesma origem, sem precisar de CORS.
const WEB_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "web"
);

// deviceId e requestId viram parte da chave do Redis,
// então ":" e outros separadores não são aceitos
// (ID_VALIDO vem de config.js).

const DATA_ISO = /^\d{4}-\d{2}-\d{2}(T.*)?$/;


// ======================================================
// CONEXÃO COM O REDIS
// ------------------------------------------------------
// Em segundo plano: a API sobe mesmo com o Redis fora do
// ar, responde 503 e volta a funcionar quando ele voltar.
// ======================================================

const redis = await conectarRedis({
  aguardar: false
});


// ======================================================
// ERROS
// ======================================================

class ErroApi extends Error {

  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function parametroInvalido(mensagem) {
  return new ErroApi(400, "PARAMETRO_INVALIDO", mensagem);
}

function semDados(deviceId, tipo) {
  return new ErroApi(
    404,
    "SEM_DADOS",
    `O dispositivo '${deviceId}' ainda não tem ${tipo} registrado.`
  );
}


// ======================================================
// MIDDLEWARES
// ======================================================

function registrarRequisicao(req, res, next) {

  const inicio = Date.now();

  res.on("finish", () => {
    console.log(
      `${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - inicio} ms)`
    );
  });

  next();
}

// Authorization: Bearer <API_TOKEN>. Conferido antes de
// qualquer consulta ao Redis: quem não tem a chave não
// descobre nem se o dispositivo existe.
function exigirToken(req, res, next) {

  const [tipo, token] = (req.get("authorization") ?? "").split(" ");

  const hash = createHash("sha256").update(token ?? "").digest();

  if (tipo !== "Bearer" || !timingSafeEqual(hash, HASH_TOKEN)) {

    console.warn(
      `[AUTH] Comando recusado sem chave válida: ${req.method} ${req.originalUrl} (${req.ip})`
    );

    res.set("WWW-Authenticate", "Bearer");

    throw new ErroApi(
      401,
      "NAO_AUTORIZADO",
      "Chave de acesso ausente ou inválida para operações de controle."
    );
  }

  next();
}

// Cabeçalhos básicos de proteção do painel e da API
function cabecalhosSeguranca(req, res, next) {

  res.set({
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
  });

  next();
}

function validarDeviceId(req, res, next) {

  if (!ID_VALIDO.test(req.params.deviceId)) {
    throw parametroInvalido(
      "deviceId inválido: use até 64 letras, números, '_', '-' ou '.'."
    );
  }

  next();
}

// Responde na hora em vez de deixar a consulta na fila
// offline do cliente Redis até a conexão voltar.
function exigirRedis(req, res, next) {

  if (!redis.isReady) {
    throw new ErroApi(
      503,
      "REDIS_INDISPONIVEL",
      "Serviço de dados indisponível no momento."
    );
  }

  next();
}

async function exigirDispositivo(req, res, next) {

  const { deviceId } = req.params;

  if (!(await dispositivoExiste(redis, deviceId))) {
    throw new ErroApi(
      404,
      "DISPOSITIVO_NAO_ENCONTRADO",
      `Dispositivo '${deviceId}' não encontrado.`
    );
  }

  next();
}


// ======================================================
// PARÂMETROS DO HISTÓRICO
// ======================================================

function lerLimite(valor) {

  if (valor === undefined) {
    return LIMITE_PADRAO;
  }

  const limite = Number(valor);

  if (
    typeof valor !== "string" ||
    !/^\d+$/.test(valor) ||
    limite < 1 ||
    limite > HISTORY_MAX
  ) {
    throw parametroInvalido(
      `limit deve ser um inteiro entre 1 e ${HISTORY_MAX}.`
    );
  }

  return limite;
}

function lerData(valor, nome) {

  if (valor === undefined) {
    return null;
  }

  const data = new Date(valor);

  if (
    typeof valor !== "string" ||
    !DATA_ISO.test(valor) ||
    Number.isNaN(data.getTime())
  ) {
    throw parametroInvalido(
      `${nome} deve ser uma data ISO 8601, como 2026-11-05T14:30:00Z.`
    );
  }

  return data;
}


// ======================================================
// ROTAS DO DISPOSITIVO
// ======================================================

const rotasDispositivo = express.Router({
  mergeParams: true
});

rotasDispositivo.use(
  validarDeviceId,
  exigirRedis,
  exigirDispositivo
);

rotasDispositivo.get("/state", async (req, res) => {

  const { deviceId } = req.params;

  const estado = await consultarEstado(redis, deviceId);

  if (!estado) {
    throw semDados(deviceId, "estado");
  }

  res.json({ data: estado });
});

// ?limit=N                 -> últimas N leituras
// ?from=ISO&to=ISO&limit=N -> as N mais recentes do período
// Sempre da leitura mais recente para a mais antiga.
// Sem leituras: 200 com lista vazia.
rotasDispositivo.get("/history", async (req, res) => {

  const { deviceId } = req.params;

  const limite = lerLimite(req.query.limit);
  const de = lerData(req.query.from, "from");
  const ate = lerData(req.query.to, "to");

  if (de && ate && de > ate) {
    throw parametroInvalido("from não pode ser posterior a to.");
  }

  const porPeriodo = de || ate;

  const fim = ate ?? new Date();

  const leituras = porPeriodo
    ? (await consultarHistoricoPeriodo(redis, deviceId, de ?? new Date(0), fim))
        .reverse()
        .slice(0, limite)
    : await consultarHistorico(redis, deviceId, limite);

  res.json({
    data: {
      deviceId,
      count: leituras.length,
      totalStored: await contarHistorico(redis, deviceId),
      limit: limite,
      from: de?.toISOString() ?? null,
      to: porPeriodo ? fim.toISOString() : null,
      items: leituras
    }
  });
});

rotasDispositivo.get("/presence", async (req, res) => {

  const { deviceId } = req.params;

  const presenca = await consultarPresenca(redis, deviceId);

  if (!presenca) {
    throw semDados(deviceId, "presença");
  }

  res.json({
    data: {
      deviceId,
      online: presenca.online,

      // "status" considera o heartbeat. O Redis pode ainda
      // dizer "online" para um dispositivo que parou de
      // comunicar sem o Last Will chegar: esse valor bruto
      // fica em reportedStatus.
      status: presenca.online ? "online" : "offline",
      reportedStatus: presenca.status,

      lastSeen: presenca.lastSeen ?? null,
      secondsSinceLastSeen: presenca.secondsSinceLastSeen ?? null,
      lastTopic: presenca.lastTopic ?? null,
      // O campo nunca é apagado no Redis: fora do estado
      // offline, seria a data de uma queda antiga.
      offlineAt: presenca.status === "offline"
        ? presenca.offlineAt ?? null
        : null,
      heartbeatTtlS: presenca.heartbeatTtlS
    }
  });
});

// Quem publica no MQTT é o gateway, que controla o prazo
// e a confirmação. A API grava o comando e pede o envio.
// Responde 202: aceito, mas ainda não executado. O
// resultado sai em GET /commands/:requestId.
rotasDispositivo.post("/commands", express.json({ limit: "1kb" }), async (req, res) => {

  const { deviceId } = req.params;

  const corpo = req.body;

  const valor = corpo?.value;

  // Só "value" é aceito: action e target são fixados
  // aqui, e o cliente não escolhe o que será acionado.
  if (
    typeof corpo !== "object" ||
    corpo === null ||
    Array.isArray(corpo) ||
    Object.keys(corpo).length !== 1 ||
    typeof valor !== "boolean"
  ) {
    throw parametroInvalido(
      "O corpo deve ser JSON apenas com \"value\": true ou false."
    );
  }

  const presenca = await consultarPresenca(redis, deviceId);

  if (!presenca?.online) {
    throw new ErroApi(
      409,
      "DISPOSITIVO_OFFLINE",
      `O dispositivo '${deviceId}' está offline e não pode receber comandos.`
    );
  }

  const agora = Date.now();

  const decorrido = agora - (ultimoComando.get(deviceId) ?? 0);

  if (decorrido < COMMAND_MIN_INTERVAL_MS) {

    res.set("Retry-After", String(Math.ceil((COMMAND_MIN_INTERVAL_MS - decorrido) / 1000)));

    throw new ErroApi(
      429,
      "COMANDOS_FREQUENTES",
      `Aguarde ${COMMAND_MIN_INTERVAL_MS} ms entre comandos para o mesmo dispositivo.`
    );
  }

  ultimoComando.set(deviceId, agora);

  const enviadoEm = new Date(agora);

  // O sufixo evita repetir o id de dois pedidos no mesmo
  // milissegundo.
  const comando = {
    action: "set",
    target: "bomba",
    value: valor,
    requestId: `cmd-${enviadoEm.getTime()}-${randomBytes(2).toString("hex")}`
  };

  // Grava antes de pedir o envio: a confirmação pode
  // chegar antes de esta resposta sair.
  await registrarComandoEnviado(redis, {
    deviceId,
    comando,
    topic: `${deviceId}/command`,
    sentAt: enviadoEm
  });

  const gateways = await solicitarEnvioComando(redis, {
    deviceId,
    comando
  });

  if (gateways === 0) {

    await marcarSemConfirmacao(redis, {
      deviceId,
      requestId: comando.requestId
    });

    throw new ErroApi(
      503,
      "GATEWAY_INDISPONIVEL",
      "Gateway indisponível: o comando não foi enviado ao dispositivo."
    );
  }

  res
    .status(202)
    .location(`/api/devices/${deviceId}/commands/${comando.requestId}`)
    .json({
      data: await consultarComando(redis, deviceId, comando.requestId)
    });
});

// Últimos comandos, do mais recente para o mais antigo.
rotasDispositivo.get("/commands", async (req, res) => {

  const { deviceId } = req.params;

  const texto = req.query.limit ?? "10";
  const limite = Number(texto);

  if (
    typeof texto !== "string" ||
    !/^\d+$/.test(texto) ||
    limite < 1 ||
    limite > LIMITE_COMANDOS
  ) {
    throw parametroInvalido(
      `limit deve ser um inteiro entre 1 e ${LIMITE_COMANDOS}.`
    );
  }

  const comandos = await consultarComandos(redis, deviceId, limite);

  res.json({
    data: {
      deviceId,
      count: comandos.length,
      items: comandos
    }
  });
});

rotasDispositivo.get("/commands/:requestId", async (req, res) => {

  const { deviceId, requestId } = req.params;

  if (!ID_VALIDO.test(requestId)) {
    throw parametroInvalido("requestId inválido.");
  }

  const comando = await consultarComando(redis, deviceId, requestId);

  if (!comando) {
    throw new ErroApi(
      404,
      "COMANDO_NAO_ENCONTRADO",
      `Comando '${requestId}' não encontrado.`
    );
  }

  res.json({ data: comando });
});


// ======================================================
// APLICAÇÃO
// ======================================================

const app = express();

app.disable("x-powered-by");
app.set("json spaces", 2);

app.use(registrarRequisicao);
app.use(cabecalhosSeguranca);

app.get("/api/health", exigirRedis, async (req, res) => {

  await redis.ping();

  res.json({
    data: {
      status: "ok",
      redis: "conectado",
      uptimeS: Math.round(process.uptime())
    }
  });
});

// Controle da bomba: chave conferida antes das rotas
app.post("/api/devices/:deviceId/commands", exigirToken);

app.use("/api/devices/:deviceId", rotasDispositivo);

// Sistema web (Entrega 8)
app.use(express.static(WEB_DIR));

app.use((req) => {
  throw new ErroApi(
    404,
    "ROTA_NAO_ENCONTRADA",
    `Rota não encontrada: ${req.method} ${req.path}`
  );
});

// O Express exige os 4 parâmetros para reconhecer o
// tratador de erros.
app.use((erro, req, res, next) => {

  if (res.headersSent) {
    next(erro);
    return;
  }

  let resposta = erro;

  if (!(erro instanceof ErroApi)) {

    if (erro.status >= 400 && erro.status < 500) {

      // Ex.: URL malformada, rejeitada pelo Express
      resposta = new ErroApi(400, "REQUISICAO_INVALIDA", "Requisição inválida.");

    } else if (!redis.isReady) {

      // A conexão caiu durante a consulta
      resposta = new ErroApi(503, "REDIS_INDISPONIVEL", "Serviço de dados indisponível no momento.");

    } else {

      console.error(`Erro em ${req.method} ${req.originalUrl}:`, erro);

      resposta = new ErroApi(500, "ERRO_INTERNO", "Erro interno ao processar a requisição.");
    }
  }

  res.status(resposta.status).json({
    error: {
      code: resposta.code,
      message: resposta.message
    }
  });
});


// ======================================================
// INICIALIZAÇÃO E ENCERRAMENTO
// ======================================================

const servidor = app.listen(API_PORT, API_HOST, (erro) => {

  if (erro) {
    console.error(`Não foi possível iniciar a API: ${erro.message}`);
    process.exit(1);
  }

  console.log("========================================");
  console.log(" API HTTP INICIADA");
  console.log("========================================");
  console.log(`Endereço: http://${API_HOST}:${API_PORT}/api`);
  console.log(`Painel web: http://${API_HOST}:${API_PORT}/`);
  console.log(`Redis: ${REDIS_URL}`);
});

async function encerrar() {

  console.log();
  console.log("Encerrando API...");

  servidor.close();

  try {
    if (redis.isOpen) {
      await fecharRedis(redis);
    }
  } catch {
    // ignorado no encerramento
  }

  process.exit(0);
}

process.on("SIGINT", encerrar);
process.on("SIGTERM", encerrar);
