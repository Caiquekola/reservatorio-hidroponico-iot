// ======================================================
// CONFIGURAÇÃO E CREDENCIAIS (Entrega 9)
// ------------------------------------------------------
// Carrega o arquivo .env desta pasta para process.env.
// Variáveis já definidas no ambiente têm prioridade, o
// que permite sobrescrever qualquer valor no terminal.
//
// O .env fica fora do Git (.gitignore). O modelo com
// todas as variáveis é o .env.example.
//
// Este módulo deve ser o primeiro import de cada
// programa: os demais módulos leem process.env quando
// são carregados.
// ======================================================

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const PASTA = path.dirname(fileURLToPath(import.meta.url));

export const ENV_FILE =
  process.env.ENV_FILE || path.join(PASTA, ".env");

let carregado = false;

try {

  const valores = parseEnv(fs.readFileSync(ENV_FILE, "utf8"));

  for (const [nome, valor] of Object.entries(valores)) {
    if (process.env[nome] === undefined) {
      process.env[nome] = valor;
    }
  }

  carregado = true;

} catch (erro) {

  if (erro.code !== "ENOENT") {
    throw erro;
  }
}

export const ENV_CARREGADO = carregado;

// deviceId, usuário MQTT e requestId viram parte de
// tópicos e chaves do Redis: sem "/", "+", "#" ou ":".
export const ID_VALIDO = /^[A-Za-z0-9_.-]{1,64}$/;

// Lê um segredo obrigatório. Sem ele o programa não
// sobe: é melhor falhar na partida do que rodar aberto.
export function exigirSegredo(nome, { minimo = 8 } = {}) {

  const valor = process.env[nome];

  if (!valor || valor.length < minimo) {

    console.error(
      `Configuração ausente: ${nome} (mínimo de ${minimo} caracteres).`
    );

    console.error(
      carregado
        ? `Defina ${nome} em ${ENV_FILE}.`
        : `Copie .env.example para .env e preencha os valores (${ENV_FILE}).`
    );

    process.exit(1);
  }

  return valor;
}

export const MQTT_GATEWAY_USERNAME =
  process.env.MQTT_GATEWAY_USERNAME || "gateway";

// Credenciais MQTT do gateway (único cliente autorizado a
// publicar comandos).
export function credenciaisGateway() {
  return {
    username: MQTT_GATEWAY_USERNAME,
    password: exigirSegredo("MQTT_GATEWAY_PASSWORD")
  };
}

// Credenciais MQTT de um dispositivo: o usuário é o
// próprio deviceId, e o broker só o deixa usar os tópicos
// {deviceId}/...
export function credenciaisDispositivo(deviceId) {
  return {
    username: deviceId,
    password: exigirSegredo("MQTT_DEVICE_PASSWORD")
  };
}
