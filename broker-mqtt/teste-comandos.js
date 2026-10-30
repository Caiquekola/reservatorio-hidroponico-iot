// ======================================================
// TESTE PONTA A PONTA: COMANDO -> ESP32 -> CONFIRMAÇÃO
// ------------------------------------------------------
// Pré-requisitos rodando: broker.js e Redis.
// O teste inicia o gateway.js e o dispositivo simulado
// (publisher.js) como processos filhos, envia comandos
// pelo terminal do gateway e confere o Redis antes e
// depois de cada confirmação.
//
//   node teste-comandos.js
//
// Saídas completas: logs/teste-gateway.txt e
// logs/teste-dispositivo.txt
// ======================================================

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import {
  KEYS,
  STATUS_COMANDO,
  conectarRedis,
  fecharRedis,
  consultarEstado,
  consultarComando,
  consultarComandos,
  consultarPresenca
} from "./redis-store.js";

const DEVICE_ID = "irrigacao01";

const TIMEOUT_MS = 4000;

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


// ------------------------------------------------------
// Processos filhos com saída capturada
// ------------------------------------------------------

function iniciar(nome, script, env = {}) {

  const arquivo = path.resolve("logs", `teste-${nome}.txt`);

  const saida = fs.createWriteStream(arquivo);

  const proc = spawn(process.execPath, [script], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"]
  });

  proc.texto = "";

  const coletar = (dados) => {
    proc.texto += dados.toString();
    saida.write(dados);
  };

  proc.stdout.on("data", coletar);
  proc.stderr.on("data", coletar);

  proc.enviar = (linha) => proc.stdin.write(`${linha}\n`);

  // Espera um trecho aparecer na saída a partir de "desde"
  proc.aguardar = async (trecho, desde = 0, limiteMs = 15000) => {

    const inicio = Date.now();

    while (Date.now() - inicio < limiteMs) {

      const posicao = proc.texto.indexOf(trecho, desde);

      if (posicao >= 0) {
        return posicao + trecho.length;
      }

      await esperar(20);
    }

    throw new Error(`"${trecho}" não apareceu na saída de ${nome}`);
  };

  return proc;
}

const redis = await conectarRedis({
  log: { log() {}, warn() {}, error: console.error }
});

const gateway = iniciar("gateway", "gateway.js", {
  COMMAND_TIMEOUT_MS: String(TIMEOUT_MS)
});

const dispositivo = iniciar("dispositivo", "publisher.js");

try {

  titulo("1) INICIANDO GATEWAY E DISPOSITIVO SIMULADO");

  await gateway.aguardar("Aguardando mensagens...");
  console.log("-> gateway conectado ao broker e ao Redis");

  await dispositivo.aguardar("Assinado: irrigacao01/command");
  console.log("-> dispositivo assinou irrigacao01/command");

  await gateway.aguardar("requestId startup");
  await esperar(300);

  const inicial = await consultarEstado(redis, DEVICE_ID);
  console.log(`-> estado inicial confirmado: actuatorState=${inicial?.actuatorState}`);

  await executarComando(true);
  await executarComando(false);


  // ----------------------------------------------------
  // Dispositivo cai: o comando fica só "enviado"
  // ----------------------------------------------------

  titulo("4) DISPOSITIVO OFFLINE: COMANDO SEM CONFIRMAÇÃO");

  let marca = gateway.texto.length;

  dispositivo.enviar("cair");
  await gateway.aguardar("Status: OFFLINE", marca);
  await esperar(200);

  const presenca = await consultarPresenca(redis, DEVICE_ID);
  console.log(`-> Last Will recebido: presença=${presenca?.status}`);

  marca = gateway.texto.length;
  gateway.enviar("on");

  const fimPublicacao =
    await gateway.aguardar("COMANDO PUBLICADO", marca);

  const requestId = extrairRequestId(gateway.texto, marca);
  console.log(`-> gateway publicou "on" (requestId ${requestId}) com o dispositivo fora do ar`);

  await gateway.aguardar("COMANDO SEM CONFIRMAÇÃO", fimPublicacao, TIMEOUT_MS + 3000);
  await esperar(200);

  const comando = await consultarComando(redis, DEVICE_ID, requestId);
  const estado = await consultarEstado(redis, DEVICE_ID);

  mostrarRedis(requestId, comando, estado);

  verificar(
    "Comando sem confirmação ficou como sem_confirmacao",
    comando?.status === STATUS_COMANDO.semConfirmacao && comando.confirmedAt === undefined,
    `status=${comando?.status}`
  );

  verificar(
    "Estado da bomba continua o último CONFIRMADO (desligada), não o pedido",
    estado?.actuatorState === false &&
      estado?.desiredState === true &&
      estado?.commandStatus === STATUS_COMANDO.semConfirmacao,
    `actuatorState=${estado?.actuatorState}, desiredState=${estado?.desiredState}, commandStatus=${estado?.commandStatus}`
  );


  // ----------------------------------------------------
  // Resumo
  // ----------------------------------------------------

  titulo(`5) ÚLTIMOS COMANDOS (ZRANGE ${KEYS.commands(DEVICE_ID)} 0 2 REV)`);

  const ultimos = await consultarComandos(redis, DEVICE_ID, 3);

  console.table(
    ultimos.map((c) => ({
      requestId: c.requestId,
      pedido: c.value ? "ON" : "OFF",
      status: c.status,
      confirmado: c.confirmedState === undefined ? "-" : (c.confirmedState ? "ON" : "OFF"),
      latenciaMs: c.latencyMs ?? "-"
    }))
  );

} catch (error) {

  falhas++;
  console.error(`[FALHA] ${error.message}`);

} finally {

  titulo(
    falhas === 0
      ? "RESULTADO: TODAS AS VERIFICAÇÕES PASSARAM"
      : `RESULTADO: ${falhas} VERIFICAÇÃO(ÕES) FALHARAM`
  );

  gateway.kill();
  dispositivo.kill();
  await fecharRedis(redis);
}

process.exit(falhas === 0 ? 0 : 1);


// ------------------------------------------------------
// Envia on/off pelo gateway e confere o Redis antes e
// depois da confirmação do dispositivo
// ------------------------------------------------------

async function executarComando(valor) {

  const nome = valor ? "on" : "off";

  titulo(`${valor ? "2" : "3"}) GATEWAY ENVIA "${nome}" -> DISPOSITIVO CONFIRMA`);

  const antes = await consultarEstado(redis, DEVICE_ID);

  const marca = gateway.texto.length;
  const marcaDispositivo = dispositivo.texto.length;

  gateway.enviar(nome);

  const fimPublicacao =
    await gateway.aguardar("COMANDO PUBLICADO", marca);

  const requestId = extrairRequestId(gateway.texto, marca);
  console.log(`-> gateway publicou em ${DEVICE_ID}/command (requestId ${requestId})`);

  // Antes da confirmação: só "enviado"
  const comandoEnviado = await consultarComando(redis, DEVICE_ID, requestId);
  const estadoEnviado = await consultarEstado(redis, DEVICE_ID);

  console.log();
  console.log("--- Redis ANTES da confirmação ---");
  mostrarRedis(requestId, comandoEnviado, estadoEnviado);

  verificar(
    "Comando registrado como enviado",
    comandoEnviado?.status === STATUS_COMANDO.enviado && comandoEnviado.value === valor,
    `status=${comandoEnviado?.status}, value=${comandoEnviado?.value}`
  );

  verificar(
    "actuatorState ainda não mudou (aguarda confirmação)",
    estadoEnviado?.actuatorState === antes?.actuatorState &&
      estadoEnviado?.desiredState === valor,
    `actuatorState=${estadoEnviado?.actuatorState}, desiredState=${estadoEnviado?.desiredState}`
  );

  await dispositivo.aguardar(`"requestId":"${requestId}"`, marcaDispositivo);
  console.log(`-> dispositivo recebeu o comando, acionou a bomba e publicou em ${DEVICE_ID}/state`);

  await gateway.aguardar("CONFIRMAÇÃO DE COMANDO", fimPublicacao);
  await esperar(200);

  // Depois da confirmação: "executado"
  const comandoConfirmado = await consultarComando(redis, DEVICE_ID, requestId);
  const estadoConfirmado = await consultarEstado(redis, DEVICE_ID);

  console.log();
  console.log("--- Redis DEPOIS da confirmação ---");
  mostrarRedis(requestId, comandoConfirmado, estadoConfirmado);

  verificar(
    "Comando marcado como executado com o mesmo requestId",
    comandoConfirmado?.status === STATUS_COMANDO.executado &&
      comandoConfirmado.confirmedState === valor,
    `status=${comandoConfirmado?.status}, confirmedState=${comandoConfirmado?.confirmedState}, latência=${comandoConfirmado?.latencyMs} ms`
  );

  verificar(
    "actuatorState no Redis = estado confirmado pelo dispositivo",
    estadoConfirmado?.actuatorState === valor &&
      estadoConfirmado.lastConfirmedRequestId === requestId &&
      estadoConfirmado.pendingRequestId === undefined,
    `actuatorState=${estadoConfirmado?.actuatorState}, lastConfirmedRequestId=${estadoConfirmado?.lastConfirmedRequestId}`
  );
}

function extrairRequestId(texto, desde) {

  return texto
    .slice(desde)
    .match(/"requestId":"(cmd-\d+)"/)[1];
}

function mostrarRedis(requestId, comando, estado) {

  console.log(`HGETALL ${KEYS.command(DEVICE_ID, requestId)}`);
  console.log(JSON.stringify(comando, null, 2));

  console.log(`HGETALL ${KEYS.state(DEVICE_ID)} (campos do atuador)`);
  console.log(JSON.stringify({
    actuatorState: estado?.actuatorState,
    desiredState: estado?.desiredState,
    commandStatus: estado?.commandStatus,
    pendingRequestId: estado?.pendingRequestId,
    lastConfirmedRequestId: estado?.lastConfirmedRequestId,
    actuatorUpdatedAt: estado?.actuatorUpdatedAt
  }, null, 2));
}
