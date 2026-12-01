// ======================================================
// TESTE DE INTEGRAÇÃO, SEGURANÇA E FALHAS (Entrega 9)
// ------------------------------------------------------
// Sobe um ambiente isolado e completo:
//
//   Redis (container Docker próprio, com senha)
//   broker.js  (autenticação + ACL)
//   gateway.js
//   api.js     (chave nas operações de controle)
//   ESP32 simulado (MQTT, Last Will, confirmação)
//
// e executa o plano de testes: telemetria ponta a ponta,
// consultas, comandos com confirmação, segurança
// (credenciais, ACL, chave da API, validação) e falhas
// com recuperação (queda do dispositivo, do broker, do
// gateway, do Redis e da API).
//
// Não usa o .env nem o Redis de desenvolvimento: as
// senhas são geradas a cada execução e as portas são
// outras, então pode rodar com o sistema normal no ar.
//
//   node teste-integracao.js
//
// Pré-requisito: Docker em execução (imagem redis:7-alpine).
// Saídas dos processos e resumo: logs/integracao/ ou a
// pasta indicada em EVIDENCIAS_DIR.
// ======================================================

import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import mqtt from "mqtt";

const PASTA = path.dirname(fileURLToPath(import.meta.url));

const EVIDENCIAS = path.resolve(
  process.env.EVIDENCIAS_DIR || path.join(PASTA, "logs", "integracao")
);

fs.mkdirSync(EVIDENCIAS, { recursive: true });

const executar = promisify(execFile);

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));


// ======================================================
// AMBIENTE ISOLADO
// ======================================================

const segredo = () => randomBytes(18).toString("base64url");

const PORTA_MQTT = 18830;
const PORTA_REDIS = 16390;
const PORTA_API = 13000;

const CONTAINER_REDIS = "redis-teste-integracao";

const DEVICE_ID = "irrigacao01";

const COMMAND_TIMEOUT_MS = 3000;
const PRESENCE_TTL_S = 5;
const INTERVALO_COMANDOS_MS = 1000;

const S = {
  redis: segredo(),
  gateway: segredo(),
  dispositivo: segredo(),
  api: segredo()
};

const MQTT_URL = `mqtt://127.0.0.1:${PORTA_MQTT}`;
const API_URL = `http://127.0.0.1:${PORTA_API}`;

// ENV_FILE inexistente: os processos não leem o .env de
// desenvolvimento, só o que está aqui.
const AMBIENTE = {
  ...process.env,
  ENV_FILE: path.join(EVIDENCIAS, "sem-env-de-desenvolvimento.env"),
  MQTT_PORT: String(PORTA_MQTT),
  MQTT_URL,
  MQTT_GATEWAY_USERNAME: "gateway",
  MQTT_GATEWAY_PASSWORD: S.gateway,
  MQTT_DEVICE_PASSWORD: S.dispositivo,
  REDIS_URL: `redis://:${S.redis}@127.0.0.1:${PORTA_REDIS}`,
  API_HOST: "127.0.0.1",
  API_PORT: String(PORTA_API),
  API_TOKEN: S.api,
  COMMAND_MIN_INTERVAL_MS: String(INTERVALO_COMANDOS_MS),
  DEVICE_ID,
  COMMAND_TIMEOUT_MS: String(COMMAND_TIMEOUT_MS),
  PRESENCE_TTL_S: String(PRESENCE_TTL_S)
};


// ======================================================
// REGISTRO DOS RESULTADOS
// ======================================================

const resultados = [];

let cenarioAtual = "";

function hora() {
  return new Date().toISOString().slice(11, 23);
}

function log(texto) {
  console.log(`[${hora()}] ${texto}`);
}

function cenario(id, titulo) {

  cenarioAtual = `${id}`;

  console.log();
  console.log("==========================================================");
  console.log(` ${id}. ${titulo}`);
  console.log("==========================================================");
}

function verificar(descricao, condicao, detalhe = "") {

  resultados.push({
    cenario: cenarioAtual,
    descricao,
    ok: Boolean(condicao),
    detalhe
  });

  console.log(
    `[${hora()}] ${condicao ? "[OK]   " : "[FALHA]"} ${descricao}` +
    (detalhe ? `  ->  ${detalhe}` : "")
  );
}

// Repete a consulta até a condição valer ou o prazo acabar
async function aguardar(consulta, condicao, prazoMs, intervaloMs = 250) {

  const limite = Date.now() + prazoMs;
  const inicio = Date.now();

  let valor;

  while (true) {

    try {
      valor = await consulta();
    } catch (erro) {
      valor = { erro };
    }

    if (condicao(valor)) {
      return { ok: true, valor, ms: Date.now() - inicio };
    }

    if (Date.now() >= limite) {
      return { ok: false, valor, ms: Date.now() - inicio };
    }

    await esperar(intervaloMs);
  }
}


// ======================================================
// PROCESSOS (broker, gateway, API)
// ======================================================

const processos = {};

function iniciarProcesso(nome, script) {

  const arquivo = path.join(EVIDENCIAS, `${nome}.txt`);

  const saida = fs.createWriteStream(arquivo, { flags: "a" });

  saida.write(`\n######## ${new Date().toISOString()} ${nome} iniciado ########\n`);

  // cwd = pasta de evidências: o gateway grava os logs
  // dele (logs/*.log) ali, sem misturar com os de uso real.
  const proc = spawn(process.execPath, [path.join(PASTA, script)], {
    cwd: EVIDENCIAS,
    env: AMBIENTE,
    stdio: ["pipe", "pipe", "pipe"]
  });

  proc.texto = "";

  const coletar = (dados) => {
    proc.texto += dados.toString();
    saida.write(dados);
  };

  proc.stdout.on("data", coletar);
  proc.stderr.on("data", coletar);

  proc.on("exit", (codigo) => {
    saida.write(`\n######## ${new Date().toISOString()} ${nome} encerrado (código ${codigo}) ########\n`);
    saida.end();
  });

  processos[nome] = proc;

  return proc;
}

// Encerramento abrupto (simula queda do serviço)
async function derrubar(nome) {

  const proc = processos[nome];

  if (!proc || proc.exitCode !== null) {
    return;
  }

  const fim = new Promise((r) => proc.once("exit", r));

  proc.kill("SIGKILL");

  await fim;

  log(`${nome} derrubado (processo encerrado)`);
}

function portaAberta(porta) {

  return new Promise((resolve) => {

    const socket = net.connect(porta, "127.0.0.1");

    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });

    socket.once("error", () => resolve(false));
  });
}

async function iniciarBroker() {

  iniciarProcesso("broker", "broker.js");

  const pronto = await aguardar(() => portaAberta(PORTA_MQTT), Boolean, 10000, 100);

  if (!pronto.ok) {
    throw new Error("O broker não abriu a porta MQTT.");
  }

  log(`broker no ar (porta ${PORTA_MQTT})`);
}

async function iniciarGateway() {

  const proc = iniciarProcesso("gateway", "gateway.js");

  const pronto = await aguardar(
    () => proc.texto,
    (t) => typeof t === "string" &&
      t.includes("Aguardando mensagens") &&
      t.includes("Canal de comandos da API assinado"),
    15000,
    100
  );

  if (!pronto.ok) {
    throw new Error("O gateway não ficou pronto.");
  }

  log("gateway no ar (MQTT e canal de comandos assinados)");
}

async function iniciarApi() {

  iniciarProcesso("api", "api.js");

  const pronto = await aguardar(
    () => http("GET", "/api/health"),
    (r) => r.status === 200,
    15000,
    200
  );

  if (!pronto.ok) {
    throw new Error("A API não respondeu /api/health.");
  }

  log(`API no ar (${API_URL})`);
}


// ======================================================
// REDIS EM CONTAINER PRÓPRIO
// ======================================================

async function docker(...args) {
  const { stdout } = await executar("docker", args);
  return stdout.trim();
}

async function iniciarRedis() {

  await docker("rm", "-f", CONTAINER_REDIS).catch(() => {});

  await docker(
    "run", "-d",
    "--name", CONTAINER_REDIS,
    "-p", `127.0.0.1:${PORTA_REDIS}:6379`,
    "redis:7-alpine",
    "redis-server", "--appendonly", "yes", "--requirepass", S.redis
  );

  const pronto = await aguardar(
    () => docker("exec", CONTAINER_REDIS, "redis-cli", "--no-auth-warning", "-a", S.redis, "ping"),
    (r) => r === "PONG",
    20000,
    300
  );

  if (!pronto.ok) {
    throw new Error("O Redis de teste não respondeu.");
  }

  log(`Redis de teste no ar (container ${CONTAINER_REDIS}, porta ${PORTA_REDIS}, com senha)`);
}


// ======================================================
// HTTP
// ======================================================

async function http(metodo, caminho, { token, corpo, tipo = "application/json" } = {}) {

  const headers = {};

  if (corpo !== undefined) {
    headers["Content-Type"] = tipo;
  }

  if (token !== undefined) {
    headers.Authorization = `Bearer ${token}`;
  }

  try {

    const resposta = await fetch(`${API_URL}${caminho}`, {
      method: metodo,
      headers,
      body: corpo === undefined
        ? undefined
        : typeof corpo === "string" ? corpo : JSON.stringify(corpo)
    });

    let json = null;

    try {
      json = await resposta.json();
    } catch {
      // corpo vazio ou não JSON
    }

    return {
      status: resposta.status,
      headers: resposta.headers,
      corpo: json
    };

  } catch (erro) {

    return {
      status: 0,
      erro: erro.cause?.code ?? erro.message
    };
  }
}

const BASE = `/api/devices/${DEVICE_ID}`;

const estado = () => http("GET", `${BASE}/state`);
const presenca = () => http("GET", `${BASE}/presence`);
const historico = (limite = 5) => http("GET", `${BASE}/history?limit=${limite}`);

let ultimoPost = 0;

// Envia comando pela API respeitando o intervalo mínimo
async function comando(valor, token = S.api) {

  const falta = ultimoPost + INTERVALO_COMANDOS_MS + 100 - Date.now();

  if (falta > 0) {
    await esperar(falta);
  }

  ultimoPost = Date.now();

  return http("POST", `${BASE}/commands`, { token, corpo: { value: valor } });
}

function statusComando(requestId) {
  return http("GET", `${BASE}/commands/${requestId}`);
}

async function comandoAteFim(valor) {

  const envio = await comando(valor);

  const requestId = envio.corpo?.data?.requestId;

  if (envio.status !== 202 || !requestId) {
    return { envio, final: null };
  }

  const final = await aguardar(
    () => statusComando(requestId),
    (r) => ["executado", "divergente", "sem_confirmacao"].includes(r.corpo?.data?.status),
    COMMAND_TIMEOUT_MS + 4000
  );

  return { envio, final: final.valor?.corpo?.data, ms: final.ms };
}


// ======================================================
// ESP32 SIMULADO
// ------------------------------------------------------
// Mesmo comportamento do WifiMQQT.ino: usuário MQTT =
// deviceId, Last Will "offline" retido, publica "online"
// ao conectar, telemetria a cada 1 s, valida o comando e
// confirma em {id}/state com o mesmo requestId.
// ======================================================

class Esp32Simulado {

  constructor(id) {
    this.id = id;
    this.bomba = false;
    this.sequencia = 0;
    this.confirmar = true;
    this.recebidos = [];
    this.conexoes = 0;
    this.inicio = Date.now();
  }

  conectar() {

    this.cliente = mqtt.connect(MQTT_URL, {
      clientId: `${this.id}-esp32-simulado`,
      username: this.id,
      password: S.dispositivo,
      reconnectPeriod: 1000,
      connectTimeout: 3000,
      will: {
        topic: `${this.id}/availability`,
        payload: "offline",
        qos: 1,
        retain: true
      }
    });

    this.cliente.on("connect", () => {

      this.conexoes++;

      this.cliente.publish(`${this.id}/availability`, "online", { qos: 1, retain: true });
      this.cliente.subscribe(`${this.id}/command`, { qos: 1 });
      this.publicarEstado("startup");
    });

    this.cliente.on("message", (topico, payload) => this.receber(payload));

    // Erros de conexão são esperados nos testes de queda
    this.cliente.on("error", () => {});

    this.timer = setInterval(() => this.telemetria(), 1000);

    return new Promise((resolve) => this.cliente.once("connect", resolve));
  }

  telemetria() {

    if (!this.cliente?.connected) {
      return;
    }

    this.sequencia++;

    this.cliente.publish(`${this.id}/telemetry`, JSON.stringify({
      deviceId: this.id,
      sensor: "ultrassonico",
      valid: true,
      value: Number((40 + (this.sequencia % 10) * 0.7).toFixed(1)),
      unit: "cm",
      sequence: this.sequencia,
      uptimeMs: Date.now() - this.inicio,
      wifiRssi: -55,
      actuatorState: this.bomba
    }));
  }

  receber(payload) {

    let cmd;

    try {
      cmd = JSON.parse(payload.toString());
    } catch {
      return;
    }

    this.recebidos.push(cmd);

    if (
      cmd.action !== "set" ||
      cmd.target !== "bomba" ||
      typeof cmd.value !== "boolean" ||
      !this.confirmar
    ) {
      return;
    }

    this.bomba = cmd.value;

    this.publicarEstado(cmd.requestId);
  }

  publicarEstado(requestId) {
    this.cliente.publish(`${this.id}/state`, JSON.stringify({
      deviceId: this.id,
      actuator: "bomba_simulada",
      state: this.bomba,
      requestId
    }), { qos: 1, retain: true });
  }

  // Queda sem DISCONNECT (como perder o Wi-Fi): o broker
  // publica o Last Will. Sem reconexão até recuperar.
  perderConexao() {
    this.cliente.options.reconnectPeriod = 0;
    this.cliente.stream.destroy();
  }

  recuperarConexao() {
    this.cliente.options.reconnectPeriod = 1000;
    this.cliente.reconnect();
  }

  encerrar() {
    clearInterval(this.timer);
    this.cliente?.end(true);
  }
}


// ======================================================
// CLIENTES MQTT AVULSOS (testes de segurança)
// ======================================================

function conectarAvulso(opcoes) {

  return new Promise((resolve) => {

    const cliente = mqtt.connect(MQTT_URL, {
      reconnectPeriod: 0,
      connectTimeout: 3000,
      ...opcoes
    });

    cliente.once("connect", () => resolve({ ok: true, cliente }));

    cliente.once("error", (erro) => {
      cliente.end(true);
      resolve({ ok: false, erro: erro.message, codigo: erro.code });
    });
  });
}

// Publica e espera o broker derrubar a conexão (ACL)
async function publicarNegado(cliente, topico, payload) {

  const fechou = new Promise((resolve) => {
    cliente.once("close", () => resolve(true));
    setTimeout(() => resolve(false), 3000);
  });

  cliente.publish(topico, payload, { qos: 1 }, () => {});

  return fechou;
}


// ======================================================
// PLANO DE TESTES
// ======================================================

const esp = new Esp32Simulado(DEVICE_ID);

async function main() {

  cenario("0", "PREPARAÇÃO DO AMBIENTE ISOLADO");

  await iniciarRedis();
  await iniciarBroker();
  await iniciarGateway();
  await iniciarApi();

  await esp.conectar();

  log("ESP32 simulado conectado com usuário = deviceId");


  // ----------------------------------------------------
  cenario("T01", "TELEMETRIA PONTA A PONTA (ESP32 -> MQTT -> GATEWAY -> REDIS -> API)");
  // ----------------------------------------------------

  const tel = await aguardar(estado, (r) => r.corpo?.data?.sequence >= 3, 10000);

  verificar(
    "Estado atual disponível na API com a última telemetria",
    tel.ok && tel.valor.corpo.data.deviceId === DEVICE_ID && tel.valor.corpo.data.unit === "cm",
    tel.ok ? `sequence=${tel.valor.corpo.data.sequence} value=${tel.valor.corpo.data.value} cm, em ${tel.ms} ms` : JSON.stringify(tel.valor)
  );

  const atraso = tel.ok
    ? Date.now() - new Date(tel.valor.corpo.data.updatedAt).getTime()
    : null;

  verificar(
    "Leitura recente (atualizada há menos de 3 s)",
    atraso !== null && atraso < 3000,
    `${atraso} ms`
  );

  const hist = await historico(5);

  const seqs = hist.corpo?.data?.items?.map((i) => i.sequence) ?? [];

  verificar(
    "Histórico consultável, do mais recente ao mais antigo",
    hist.status === 200 && seqs.length >= 3 && seqs.every((s, i) => i === 0 || seqs[i - 1] > s),
    `sequences ${seqs.join(", ")} (total ${hist.corpo?.data?.totalStored})`
  );

  const de = new Date(Date.now() - 60000).toISOString();

  const periodo = await http("GET", `${BASE}/history?from=${de}&limit=100`);

  verificar(
    "Histórico por período (from/to)",
    periodo.status === 200 && periodo.corpo.data.count >= 3,
    `${periodo.corpo?.data?.count} leituras no último minuto`
  );

  const pres = await presenca();

  verificar(
    "Presença online com último contato",
    pres.corpo?.data?.online === true && pres.corpo.data.secondsSinceLastSeen <= 2,
    `status=${pres.corpo?.data?.status}, lastSeen=${pres.corpo?.data?.lastSeen}`
  );


  // ----------------------------------------------------
  cenario("T02", "CONTROLE REMOTO DO ATUADOR COM CONFIRMAÇÃO DO ESP32");
  // ----------------------------------------------------

  const ligar = await comandoAteFim(true);

  verificar(
    "POST ligar com chave: 202 Accepted e status inicial 'enviado'",
    ligar.envio.status === 202 && ligar.envio.corpo.data.status === "enviado",
    `HTTP ${ligar.envio.status}, requestId ${ligar.envio.corpo?.data?.requestId}`
  );

  const recebido = esp.recebidos.at(-1);

  verificar(
    "ESP32 recebeu {action:set, target:bomba, value:true} com o mesmo requestId",
    recebido?.action === "set" && recebido.target === "bomba" &&
      recebido.value === true && recebido.requestId === ligar.envio.corpo?.data?.requestId,
    JSON.stringify(recebido)
  );

  verificar(
    "Comando confirmado pelo ESP32: status 'executado'",
    ligar.final?.status === "executado" && ligar.final.confirmedState === true,
    `latência ${ligar.final?.latencyMs} ms`
  );

  const ligada = await estado();

  verificar(
    "Estado atual mostra a bomba ligada (actuatorState confirmado)",
    ligada.corpo?.data?.actuatorState === true && ligada.corpo.data.commandStatus === "executado",
    `actuatorState=${ligada.corpo?.data?.actuatorState}, commandStatus=${ligada.corpo?.data?.commandStatus}`
  );

  const desligar = await comandoAteFim(false);

  verificar(
    "Desligar: confirmado e estado volta a false",
    desligar.final?.status === "executado" && esp.bomba === false &&
      (await estado()).corpo?.data?.actuatorState === false,
    `latência ${desligar.final?.latencyMs} ms`
  );

  const lista = await http("GET", `${BASE}/commands?limit=5`);

  verificar(
    "Histórico de comandos consultável",
    lista.status === 200 && lista.corpo.data.count >= 2,
    lista.corpo?.data?.items?.map((c) => `${c.value ? "on" : "off"}:${c.status}`).join(", ")
  );


  // ----------------------------------------------------
  cenario("S01", "SEGURANÇA: AUTENTICAÇÃO E ACL NO BROKER MQTT");
  // ----------------------------------------------------

  const anonimo = await conectarAvulso({ clientId: "anonimo" });

  verificar(
    "Conexão sem usuário e senha é recusada",
    !anonimo.ok,
    anonimo.erro
  );

  const senhaErrada = await conectarAvulso({
    clientId: "senha-errada",
    username: DEVICE_ID,
    password: "senha-errada"
  });

  verificar(
    "Dispositivo com senha errada é recusado",
    !senhaErrada.ok,
    senhaErrada.erro
  );

  const gatewayFalso = await conectarAvulso({
    clientId: "gateway-falso",
    username: "gateway",
    password: S.dispositivo
  });

  verificar(
    "Usuário 'gateway' com a senha dos dispositivos é recusado",
    !gatewayFalso.ok,
    gatewayFalso.erro
  );

  const intruso = await conectarAvulso({
    clientId: "intruso",
    username: "invasor01",
    password: S.dispositivo
  });

  let concedido;

  try {
    concedido = await intruso.cliente.subscribeAsync("+/telemetry", { qos: 1 });
  } catch (erro) {
    concedido = [{ qos: 128, erro: erro.message }];
  }

  verificar(
    "Dispositivo não pode assinar a telemetria de todos (+/telemetry)",
    concedido?.[0]?.qos === 128,
    `SUBACK qos=${concedido?.[0]?.qos}`
  );

  const antesInvasao = esp.recebidos.length;

  const derrubado = await publicarNegado(
    intruso.cliente,
    `${DEVICE_ID}/command`,
    JSON.stringify({ action: "set", target: "bomba", value: true, requestId: "invasao" })
  );

  await esperar(1000);

  verificar(
    "Dispositivo não pode publicar comando para outro (conexão encerrada)",
    derrubado && esp.recebidos.length === antesInvasao,
    `conexão encerrada=${derrubado}, comandos recebidos pelo ESP32: ${esp.recebidos.length - antesInvasao}`
  );

  intruso.cliente.end(true);

  const falsario = await conectarAvulso({
    clientId: "falsario",
    username: "invasor02",
    password: S.dispositivo
  });

  const seqAntes = (await estado()).corpo?.data?.sequence;

  const derrubado2 = await publicarNegado(
    falsario.cliente,
    `${DEVICE_ID}/telemetry`,
    JSON.stringify({
      deviceId: DEVICE_ID, sensor: "ultrassonico", valid: true, value: 999,
      unit: "cm", sequence: 999999, uptimeMs: 1, wifiRssi: -1
    })
  );

  falsario.cliente.end(true);

  const hist999 = await historico(20);

  verificar(
    "Telemetria forjada em nome de outro dispositivo é bloqueada",
    derrubado2 && !hist999.corpo?.data?.items?.some((i) => i.sequence === 999999),
    `conexão encerrada=${derrubado2}, sequence antes=${seqAntes}`
  );

  const proprio = await conectarAvulso({
    clientId: "esp-comando-proprio",
    username: "outro01",
    password: S.dispositivo
  });

  const derrubado3 = await publicarNegado(
    proprio.cliente,
    "outro01/command",
    JSON.stringify({ action: "set", target: "bomba", value: true, requestId: "x" })
  );

  proprio.cliente.end(true);

  verificar(
    "Dispositivo não pode publicar nem no próprio tópico de comando (só o gateway)",
    derrubado3,
    `conexão encerrada=${derrubado3}`
  );


  // ----------------------------------------------------
  cenario("S02", "SEGURANÇA: ACESSO ÀS OPERAÇÕES DE CONTROLE NA API");
  // ----------------------------------------------------

  const semChave = await http("POST", `${BASE}/commands`, { corpo: { value: true } });

  verificar(
    "POST /commands sem chave: 401 NAO_AUTORIZADO",
    semChave.status === 401 && semChave.corpo?.error?.code === "NAO_AUTORIZADO" &&
      semChave.headers.get("www-authenticate") === "Bearer",
    `HTTP ${semChave.status} ${semChave.corpo?.error?.code}`
  );

  const chaveErrada = await http("POST", `${BASE}/commands`, { token: "chave-errada-qualquer", corpo: { value: true } });

  verificar(
    "POST /commands com chave errada: 401",
    chaveErrada.status === 401,
    `HTTP ${chaveErrada.status} ${chaveErrada.corpo?.error?.code}`
  );

  const inexistente = await http("POST", "/api/devices/nao-existe/commands", { corpo: { value: true } });

  verificar(
    "Sem chave, nem a existência do dispositivo é revelada (401 antes do 404)",
    inexistente.status === 401,
    `HTTP ${inexistente.status}`
  );

  verificar(
    "ESP32 não recebeu nenhum comando das tentativas sem chave",
    esp.recebidos.every((c) => c.requestId !== "invasao") && esp.bomba === false,
    `bomba=${esp.bomba}`
  );

  const consultaAberta = await estado();

  verificar(
    "Consultas continuam sem chave (somente leitura)",
    consultaAberta.status === 200,
    `GET state -> HTTP ${consultaAberta.status}`
  );

  const painel = await fetch(`${API_URL}/`);

  verificar(
    "Painel servido com cabeçalhos de segurança (CSP, nosniff, frame DENY)",
    painel.status === 200 &&
      painel.headers.get("content-security-policy")?.includes("default-src 'self'") &&
      painel.headers.get("x-content-type-options") === "nosniff" &&
      painel.headers.get("x-frame-options") === "DENY",
    painel.headers.get("content-security-policy")
  );


  // ----------------------------------------------------
  cenario("S03", "SEGURANÇA: VALIDAÇÃO DOS COMANDOS");
  // ----------------------------------------------------

  const invalidos = [
    ["value como texto", { value: "true" }],
    ["value numérico", { value: 1 }],
    ["campo extra (tentar outro alvo)", { value: true, target: "valvula" }],
    ["campo extra (action)", { value: true, action: "reboot" }],
    ["corpo vazio", {}],
    ["lista em vez de objeto", [true]]
  ];

  for (const [nome, corpo] of invalidos) {

    const r = await http("POST", `${BASE}/commands`, { token: S.api, corpo });

    verificar(
      `Rejeita ${nome}: 400`,
      r.status === 400 && r.corpo?.error?.code === "PARAMETRO_INVALIDO",
      `HTTP ${r.status} ${r.corpo?.error?.code}`
    );
  }

  const jsonQuebrado = await http("POST", `${BASE}/commands`, { token: S.api, corpo: "{value" });

  verificar("Rejeita JSON malformado: 400", jsonQuebrado.status === 400, `HTTP ${jsonQuebrado.status}`);

  const grande = await http("POST", `${BASE}/commands`, {
    token: S.api,
    corpo: JSON.stringify({ value: true, lixo: "x".repeat(4000) })
  });

  verificar("Rejeita corpo acima de 1 KB: 400", grande.status === 400, `HTTP ${grande.status}`);

  const idInvalido = await http("POST", "/api/devices/irrigacao01%2Fcommand/commands", { token: S.api, corpo: { value: true } });

  verificar(
    "Rejeita deviceId com '/' (injeção de tópico): 400",
    idInvalido.status === 400,
    `HTTP ${idInvalido.status} ${idInvalido.corpo?.error?.code}`
  );

  verificar(
    "Nenhum comando inválido chegou ao ESP32",
    esp.recebidos.length === 2,
    `comandos recebidos no total: ${esp.recebidos.length}`
  );

  // Rajada: o segundo comando logo em seguida é recusado
  const r1 = await comando(true);
  const r2 = await http("POST", `${BASE}/commands`, { token: S.api, corpo: { value: false } });

  verificar(
    "Comandos em rajada: o segundo recebe 429 COMANDOS_FREQUENTES",
    r1.status === 202 && r2.status === 429 && r2.corpo?.error?.code === "COMANDOS_FREQUENTES",
    `1º HTTP ${r1.status}, 2º HTTP ${r2.status} (Retry-After ${r2.headers?.get("retry-after")})`
  );

  await aguardar(() => statusComando(r1.corpo.data.requestId), (r) => r.corpo?.data?.status === "executado", 5000);

  // Telemetria inválida publicada pelo próprio dispositivo
  const invalidasAntes = processos.gateway.texto.split("MENSAGEM INVÁLIDA").length;

  esp.cliente.publish(`${DEVICE_ID}/telemetry`, "{json quebrado");
  esp.cliente.publish(`${DEVICE_ID}/telemetry`, JSON.stringify({ deviceId: DEVICE_ID, sensor: "x", valid: true, value: "alto", unit: "cm", sequence: 900001, uptimeMs: 1, wifiRssi: -1 }));
  esp.cliente.publish(`${DEVICE_ID}/telemetry`, JSON.stringify({ deviceId: "outro", sensor: "x", valid: true, value: 1, unit: "cm", sequence: 900002, uptimeMs: 1, wifiRssi: -1 }));

  await esperar(1500);

  const histInvalida = await historico(10);

  const rejeitadas = processos.gateway.texto.split("MENSAGEM INVÁLIDA").length - invalidasAntes;

  verificar(
    "Gateway descarta telemetria inválida (JSON, tipo, deviceId divergente)",
    rejeitadas === 3 &&
      !histInvalida.corpo?.data?.items?.some((i) => i.sequence >= 900001) &&
      (await estado()).corpo.data.sequence < 900001,
    `${rejeitadas} rejeitadas, registradas em logs/mensagens-invalidas.log do gateway`
  );


  // ----------------------------------------------------
  cenario("F01", "FALHA: ESP32 PERDE A CONEXÃO (Wi-Fi) E VOLTA");
  // ----------------------------------------------------

  const antesQueda = (await estado()).corpo.data;

  esp.perderConexao();

  log("ESP32 simulado: conexão derrubada sem DISCONNECT");

  const offline = await aguardar(presenca, (r) => r.corpo?.data?.online === false, 8000);

  verificar(
    "Last Will marca o dispositivo como offline",
    offline.ok && offline.valor.corpo.data.reportedStatus === "offline",
    `em ${offline.ms} ms, offlineAt=${offline.valor?.corpo?.data?.offlineAt}`
  );

  const cmdOffline = await comando(false);

  verificar(
    "Comando para dispositivo offline: 409 DISPOSITIVO_OFFLINE",
    cmdOffline.status === 409 && cmdOffline.corpo?.error?.code === "DISPOSITIVO_OFFLINE",
    `HTTP ${cmdOffline.status}`
  );

  const estadoOffline = (await estado()).corpo.data;

  verificar(
    "Último estado confirmado da bomba é preservado",
    estadoOffline.actuatorState === antesQueda.actuatorState,
    `actuatorState=${estadoOffline.actuatorState}`
  );

  esp.recuperarConexao();

  const volta = await aguardar(presenca, (r) => r.corpo?.data?.online === true, 10000);

  verificar(
    "ESP32 reconecta sozinho e volta a ficar online",
    volta.ok,
    `em ${volta.ms} ms (conexões: ${esp.conexoes})`
  );

  const seqVolta = (await estado()).corpo.data.sequence;

  const telVolta = await aguardar(estado, (r) => r.corpo?.data?.sequence > seqVolta, 5000);

  verificar("Telemetria volta a chegar", telVolta.ok, `sequence ${seqVolta} -> ${telVolta.valor?.corpo?.data?.sequence}`);

  const cmdVolta = await comandoAteFim(false);

  verificar("Comando executado após a reconexão", cmdVolta.final?.status === "executado", `latência ${cmdVolta.final?.latencyMs} ms`);


  // ----------------------------------------------------
  cenario("F02", "FALHA: ESP32 NÃO CONFIRMA O COMANDO");
  // ----------------------------------------------------

  esp.confirmar = false;

  const semConf = await comandoAteFim(true);

  verificar(
    `Sem confirmação em ${COMMAND_TIMEOUT_MS / 1000} s: status 'sem_confirmacao'`,
    semConf.final?.status === "sem_confirmacao",
    `após ${semConf.ms} ms`
  );

  verificar(
    "actuatorState NÃO muda sem a confirmação",
    (await estado()).corpo?.data?.actuatorState === false,
    "bomba continua desligada no estado confirmado"
  );

  esp.confirmar = true;


  // ----------------------------------------------------
  cenario("F03", "FALHA: BROKER MQTT FICA INDISPONÍVEL E VOLTA");
  // ----------------------------------------------------

  await derrubar("broker");

  await esperar(1000);

  verificar(
    "Gateway continua em execução sem o broker",
    processos.gateway.exitCode === null,
    "processo ativo, tentando reconectar"
  );

  const semHeartbeat = await aguardar(presenca, (r) => r.corpo?.data?.online === false, (PRESENCE_TTL_S + 4) * 1000);

  verificar(
    `Sem contato por ${PRESENCE_TTL_S} s, o dispositivo aparece offline (heartbeat expira)`,
    semHeartbeat.ok,
    `reportedStatus=${semHeartbeat.valor?.corpo?.data?.reportedStatus}, status=${semHeartbeat.valor?.corpo?.data?.status}`
  );

  const cmdSemBroker = await comando(true);

  verificar(
    "Comando é bloqueado enquanto não há comunicação (409)",
    cmdSemBroker.status === 409,
    `HTTP ${cmdSemBroker.status}`
  );

  const consultaSemBroker = await estado();

  verificar(
    "Consultas continuam funcionando (dados no Redis)",
    consultaSemBroker.status === 200,
    `HTTP ${consultaSemBroker.status}`
  );

  const seqAntesBroker = consultaSemBroker.corpo.data.sequence;

  await iniciarBroker();

  const voltaBroker = await aguardar(presenca, (r) => r.corpo?.data?.online === true, 15000);

  verificar(
    "Gateway e ESP32 reconectam sozinhos e o dispositivo volta a online",
    voltaBroker.ok && processos.gateway.texto.includes("Reconectando ao broker MQTT"),
    `em ${voltaBroker.ms} ms após o broker voltar`
  );

  const telBroker = await aguardar(estado, (r) => r.corpo?.data?.sequence > seqAntesBroker, 5000);

  verificar("Telemetria volta a ser gravada", telBroker.ok, `sequence ${seqAntesBroker} -> ${telBroker.valor?.corpo?.data?.sequence}`);

  const cmdBroker = await comandoAteFim(true);

  verificar("Comando executado após a volta do broker", cmdBroker.final?.status === "executado", `latência ${cmdBroker.final?.latencyMs} ms`);


  // ----------------------------------------------------
  cenario("F04", "FALHA: GATEWAY FICA INDISPONÍVEL E VOLTA");
  // ----------------------------------------------------

  await derrubar("gateway");

  const cmdSemGateway = await comando(false);

  verificar(
    "Comando com o gateway fora: 503 GATEWAY_INDISPONIVEL",
    cmdSemGateway.status === 503 && cmdSemGateway.corpo?.error?.code === "GATEWAY_INDISPONIVEL",
    `HTTP ${cmdSemGateway.status} ${cmdSemGateway.corpo?.error?.code}`
  );

  verificar(
    "ESP32 não recebeu comando e a bomba continua como estava",
    esp.bomba === true,
    `bomba=${esp.bomba}`
  );

  const seqAntesGateway = (await estado()).corpo.data.sequence;

  await esperar(2000);

  await iniciarGateway();

  const telGateway = await aguardar(estado, (r) => r.corpo?.data?.sequence > seqAntesGateway + 2, 6000);

  verificar(
    "Gateway reiniciado volta a gravar a telemetria",
    telGateway.ok,
    `sequence ${seqAntesGateway} -> ${telGateway.valor?.corpo?.data?.sequence} (leituras durante a queda não são gravadas)`
  );

  const presGateway = await aguardar(presenca, (r) => r.corpo?.data?.online === true, 5000);

  verificar("Dispositivo segue online após o gateway voltar", presGateway.ok, "");

  const cmdGateway = await comandoAteFim(false);

  verificar("Comando executado após a volta do gateway", cmdGateway.final?.status === "executado", `latência ${cmdGateway.final?.latencyMs} ms`);


  // ----------------------------------------------------
  cenario("F05", "FALHA: REDIS FICA INDISPONÍVEL E VOLTA");
  // ----------------------------------------------------

  const totalAntesRedis = (await historico(1)).corpo.data.totalStored;

  await docker("stop", "-t", "1", CONTAINER_REDIS);

  log("Redis parado (docker stop)");

  const health503 = await aguardar(() => http("GET", "/api/health"), (r) => r.status === 503, 8000);

  verificar(
    "API detecta a queda: /api/health 503 REDIS_INDISPONIVEL",
    health503.ok && health503.valor.corpo?.error?.code === "REDIS_INDISPONIVEL",
    `em ${health503.ms} ms`
  );

  const estado503 = await estado();

  verificar("Consultas respondem 503 em JSON (sem travar)", estado503.status === 503, `HTTP ${estado503.status}`);

  const cmd503 = await comando(true);

  verificar("Comandos respondem 503 (nada é enviado sem registro)", cmd503.status === 503, `HTTP ${cmd503.status} ${cmd503.corpo?.error?.code}`);

  await esperar(2000);

  verificar(
    "Gateway e API continuam em execução e registram a falha",
    processos.gateway.exitCode === null && processos.api.exitCode === null &&
      /Erro Redis|Reconectando ao Redis|Falha/.test(processos.gateway.texto),
    "ver gateway.txt e logs/falhas-redis.log"
  );

  await docker("start", CONTAINER_REDIS);

  log("Redis iniciado novamente (docker start)");

  const health200 = await aguardar(() => http("GET", "/api/health"), (r) => r.status === 200, 20000);

  verificar("API volta sozinha: /api/health 200", health200.ok, `em ${health200.ms} ms`);

  const seqRedis = health200.ok ? (await estado()).corpo?.data?.sequence : null;

  const telRedis = await aguardar(estado, (r) => r.corpo?.data?.sequence > seqRedis, 8000);

  verificar("Gateway volta a gravar telemetria", telRedis.ok, `sequence ${seqRedis} -> ${telRedis.valor?.corpo?.data?.sequence}`);

  const totalDepoisRedis = (await historico(1)).corpo?.data?.totalStored;

  verificar(
    "Histórico anterior preservado (appendonly)",
    totalDepoisRedis >= totalAntesRedis,
    `${totalAntesRedis} leituras antes, ${totalDepoisRedis} depois`
  );

  const cmdRedis = await comandoAteFim(true);

  verificar("Comando executado após a volta do Redis", cmdRedis.final?.status === "executado", `latência ${cmdRedis.final?.latencyMs} ms`);


  // ----------------------------------------------------
  cenario("F06", "FALHA: API FICA INDISPONÍVEL E VOLTA");
  // ----------------------------------------------------

  const antesApi = (await historico(1)).corpo.data;

  await derrubar("api");

  const semApi = await http("GET", "/api/health");

  verificar("Sem a API, o painel não conecta (o painel mostra 'API indisponível')", semApi.status === 0, semApi.erro);

  await esperar(3000);

  await iniciarApi();

  const depoisApi = (await historico(1)).corpo.data;

  verificar(
    "Telemetria continuou sendo gravada durante a queda da API",
    depoisApi.totalStored > antesApi.totalStored,
    `${antesApi.totalStored} -> ${depoisApi.totalStored} leituras`
  );

  const cmdApi = await comandoAteFim(false);

  verificar("Comando executado após a volta da API", cmdApi.final?.status === "executado", `latência ${cmdApi.final?.latencyMs} ms`);


  // ----------------------------------------------------
  cenario("T03", "SISTEMA COMPLETO APÓS TODAS AS FALHAS");
  // ----------------------------------------------------

  const finalPres = await presenca();
  const finalEst = await estado();
  const finalHealth = await http("GET", "/api/health");

  verificar(
    "Tudo no ar: API, Redis, dispositivo online e bomba no estado confirmado",
    finalHealth.status === 200 && finalPres.corpo?.data?.online === true &&
      finalEst.corpo?.data?.actuatorState === esp.bomba,
    `bomba=${finalEst.corpo?.data?.actuatorState}, sequence=${finalEst.corpo?.data?.sequence}`
  );
}


// ======================================================
// EXECUÇÃO E RESUMO
// ======================================================

async function limpar() {

  esp.encerrar();

  for (const nome of Object.keys(processos)) {
    await derrubar(nome);
  }

  await docker("rm", "-f", CONTAINER_REDIS).catch(() => {});
}

function resumo() {

  const falhas = resultados.filter((r) => !r.ok);

  const porCenario = new Map();

  for (const r of resultados) {
    const atual = porCenario.get(r.cenario) ?? { ok: 0, total: 0 };
    atual.total++;
    if (r.ok) atual.ok++;
    porCenario.set(r.cenario, atual);
  }

  console.log();
  console.log("==========================================================");
  console.log(" RESUMO");
  console.log("==========================================================");

  for (const [c, { ok, total }] of porCenario) {
    console.log(`${c.padEnd(4)} ${ok}/${total} ${ok === total ? "OK" : "FALHA"}`);
  }

  console.log();
  console.log(`${resultados.length - falhas.length}/${resultados.length} verificações aprovadas.`);

  const linhas = [
    "| Cenário | Verificação | Resultado | Detalhe |",
    "|---|---|---|---|",
    ...resultados.map((r) =>
      `| ${r.cenario} | ${r.descricao} | ${r.ok ? "OK" : "**FALHA**"} | ${String(r.detalhe).replaceAll("|", "\\|")} |`
    )
  ];

  fs.writeFileSync(
    path.join(EVIDENCIAS, "resumo.md"),
    `# Resultado do teste de integração\n\nExecutado em ${new Date().toISOString()}: ` +
    `${resultados.length - falhas.length}/${resultados.length} verificações aprovadas.\n\n${linhas.join("\n")}\n`
  );

  console.log(`Resumo em ${path.join(EVIDENCIAS, "resumo.md")}`);

  return falhas.length;
}

let codigo = 0;

try {

  await main();

} catch (erro) {

  console.error();
  console.error(`ERRO NA EXECUÇÃO: ${erro.message}`);

  resultados.push({ cenario: cenarioAtual, descricao: "Execução", ok: false, detalhe: erro.message });

  codigo = 1;

} finally {

  await limpar();

  if (resumo() > 0) {
    codigo = 1;
  }
}

process.exit(codigo);
