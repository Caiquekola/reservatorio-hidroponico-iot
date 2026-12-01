// ======================================================
// BROKER MQTT (Aedes) COM AUTENTICAÇÃO E ACL
// ------------------------------------------------------
// Entrega 9: todo cliente precisa de usuário e senha, e
// cada um só usa os tópicos do seu papel.
//
//   gateway  (MQTT_GATEWAY_USERNAME / _PASSWORD)
//     publica:  {id}/command
//     assina:   +/telemetry, +/state, +/availability
//
//   dispositivo (usuário = deviceId, MQTT_DEVICE_PASSWORD)
//     publica:  {deviceId}/telemetry, /state, /availability
//     assina:   {deviceId}/command
//
// Assim um dispositivo não lê nem altera os dados de
// outro, e só o gateway (que registra e acompanha cada
// comando no Redis) consegue acionar a bomba.
// ======================================================

import {
  ID_VALIDO,
  MQTT_GATEWAY_USERNAME,
  exigirSegredo
} from "./config.js";

import { Aedes } from "aedes";
import { createHash, timingSafeEqual } from "node:crypto";
import net from "node:net";

const PORT = Number(process.env.MQTT_PORT || 1883);

// 0.0.0.0: o ESP32 está em outra máquina da rede local
const HOST = process.env.MQTT_BIND || "0.0.0.0";

const SENHA_GATEWAY = exigirSegredo("MQTT_GATEWAY_PASSWORD");
const SENHA_DISPOSITIVO = exigirSegredo("MQTT_DEVICE_PASSWORD");

const TOPICOS_DISPOSITIVO = ["telemetry", "state", "availability"];

const ASSINATURAS_GATEWAY = new Set(
  TOPICOS_DISPOSITIVO.map((tipo) => `+/${tipo}`)
);


// ======================================================
// AUTENTICAÇÃO
// ======================================================

// Compara pelo hash: tempo constante e sem depender do
// tamanho das senhas.
function mesmaSenha(recebida, esperada) {

  const a = createHash("sha256").update(recebida ?? "").digest();
  const b = createHash("sha256").update(esperada).digest();

  return timingSafeEqual(a, b);
}

function recusar(callback, motivo) {

  const erro = new Error(motivo);

  // 4 = "bad user name or password" (MQTT 3.1.1)
  erro.returnCode = 4;

  callback(erro, false);
}

function authenticate(client, username, password, callback) {

  const senha = password?.toString("utf8");

  if (username === MQTT_GATEWAY_USERNAME) {

    if (!mesmaSenha(senha, SENHA_GATEWAY)) {
      console.warn(`[AUTH] Recusado: senha inválida para '${username}' (cliente ${client.id})`);
      return recusar(callback, "senha inválida");
    }

    client.papel = "gateway";

  } else {

    if (typeof username !== "string" || !ID_VALIDO.test(username)) {
      console.warn(`[AUTH] Recusado: usuário ausente ou inválido (cliente ${client.id})`);
      return recusar(callback, "usuário inválido");
    }

    if (!mesmaSenha(senha, SENHA_DISPOSITIVO)) {
      console.warn(`[AUTH] Recusado: senha inválida para '${username}' (cliente ${client.id})`);
      return recusar(callback, "senha inválida");
    }

    client.papel = "dispositivo";
    client.deviceId = username;
  }

  callback(null, true);
}


// ======================================================
// AUTORIZAÇÃO (ACL)
// ======================================================

function podePublicar(client, topico) {

  const [id, tipo, ...resto] = topico.split("/");

  if (resto.length > 0 || !ID_VALIDO.test(id ?? "")) {
    return false;
  }

  if (client.papel === "gateway") {
    return tipo === "command";
  }

  return id === client.deviceId && TOPICOS_DISPOSITIVO.includes(tipo);
}

function podeAssinar(client, topico) {

  if (client.papel === "gateway") {

    if (ASSINATURAS_GATEWAY.has(topico)) {
      return true;
    }

    const [id, tipo, ...resto] = topico.split("/");

    return resto.length === 0 &&
      ID_VALIDO.test(id ?? "") &&
      TOPICOS_DISPOSITIVO.includes(tipo);
  }

  return topico === `${client.deviceId}/command`;
}

// Também vale para o Last Will: o Aedes autoriza o will
// antes de publicá-lo.
function authorizePublish(client, packet, callback) {

  if (podePublicar(client, packet.topic)) {
    return callback(null);
  }

  console.warn(
    `[ACL] Publicação negada: '${client.id}' (${client.papel} ${client.deviceId ?? ""}) em '${packet.topic}'`
  );

  // Erro: o Aedes encerra a conexão do cliente
  callback(new Error("publicação não autorizada"));
}

function authorizeSubscribe(client, sub, callback) {

  if (podeAssinar(client, sub.topic)) {
    return callback(null, sub);
  }

  console.warn(
    `[ACL] Assinatura negada: '${client.id}' (${client.papel} ${client.deviceId ?? ""}) em '${sub.topic}'`
  );

  // null: o SUBACK volta com código 128 (falha)
  callback(null, null);
}


// ======================================================
// SERVIDOR
// ======================================================

const aedes = await Aedes.createBroker({
  authenticate,
  authorizePublish,
  authorizeSubscribe
});

const server = net.createServer(aedes.handle);

server.listen(PORT, HOST, () => {
  console.log("=================================");
  console.log(" Broker MQTT iniciado");
  console.log(` Porta: ${PORT}`);
  console.log(" Autenticação: ativa (usuário e senha)");
  console.log(` Gateway: ${MQTT_GATEWAY_USERNAME}`);
  console.log("=================================");
});

aedes.on("client", (client) => {
  console.log(`Cliente conectado: ${client?.id} (${client?.papel}${client?.deviceId ? ` ${client.deviceId}` : ""})`);
});

aedes.on("clientDisconnect", (client) => {
  console.log(`Cliente desconectado: ${client?.id}`);
});

aedes.on("clientError", (client, erro) => {
  console.warn(`Erro do cliente ${client?.id}: ${erro.message}`);
});

aedes.on("subscribe", (subscriptions, client) => {
  console.log(`Cliente ${client?.id} assinou:`);

  subscriptions.forEach((subscription) => {
    console.log(`  ${subscription.topic}`);
  });
});

aedes.on("publish", (packet, client) => {
  if (!client) {
    return;
  }

  console.log();
  console.log("Mensagem recebida:");
  console.log(`Cliente: ${client.id}`);
  console.log(`Topico: ${packet.topic}`);
  console.log(`Payload: ${packet.payload.toString()}`);
});

function encerrar() {
  console.log("Encerrando broker...");
  server.close();
  aedes.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on("SIGINT", encerrar);
process.on("SIGTERM", encerrar);
