import { credenciaisDispositivo } from "./config.js";

import mqtt from "mqtt";
import readline from "node:readline";

const BROKER =
  process.env.MQTT_URL || "mqtt://127.0.0.1:1883";

const DEVICE_ID =
  process.env.DEVICE_ID || "irrigacao01";

const TOPIC =
  `${DEVICE_ID}/telemetry`;

const TOPIC_AVAILABILITY =
  `${DEVICE_ID}/availability`;

const TOPIC_STATE =
  `${DEVICE_ID}/state`;

const TOPIC_COMMAND =
  `${DEVICE_ID}/command`;

// Tempo simulado de acionamento da bomba antes da
// confirmação (permite observar o estado "enviado").
const ACTUATOR_DELAY_MS =
  Number(process.env.ACTUATOR_DELAY_MS || 1000);

const client =
  mqtt.connect(BROKER, {
    clientId:
      `publisher-${DEVICE_ID}`,

    // Mesmas credenciais do ESP32: usuário = deviceId
    ...credenciaisDispositivo(DEVICE_ID),

    // Igual ao ESP32: se a conexão cair, o broker
    // publica "offline" (Last Will) no tópico de
    // disponibilidade.
    will: {
      topic: TOPIC_AVAILABILITY,
      payload: "offline",
      qos: 1,
      retain: true
    }
  });

let bombaLigada = false;

let timerAuto = null;

let sequence = 0;

const rl =
  readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

client.on("connect", () => {

  console.log(
    "========================================"
  );

  console.log(
    " DISPOSITIVO MQTT CONECTADO"
  );

  console.log(
    "========================================"
  );

  console.log(
    `Device ID: ${DEVICE_ID}`
  );

  console.log(
    `Tópico: ${TOPIC}`
  );

  client.publish(
    TOPIC_AVAILABILITY,
    "online",
    { qos: 1, retain: true }
  );

  console.log(
    `Disponibilidade: online (${TOPIC_AVAILABILITY})`
  );

  // Igual ao ESP32: recebe comandos do gateway e
  // publica o estado inicial da bomba
  client.subscribe(TOPIC_COMMAND, { qos: 1 }, () => {
    console.log(`Assinado: ${TOPIC_COMMAND}`);

    publicarEstadoBomba(bombaLigada, "startup");
  });

  console.log();

  console.log(
    "Comandos:"
  );

  console.log(
    "send -> enviar telemetria"
  );

  console.log(
    "invalid -> enviar telemetria inválida"
  );

  console.log(
    "jsonbad -> enviar JSON malformado"
  );

  console.log(
    "auto -> liga/desliga envio automático a cada 5 s"
  );

  console.log(
    "on / off -> publica estado da bomba (tópico state)"
  );

  console.log(
    "cair -> derruba a conexão (dispara o Last Will)"
  );

  console.log();
});

// ------------------------------------------------------
// COMANDO RECEBIDO -> aciona a bomba -> confirma
// (mesma lógica do onMqttMessage do WifiMQQT.ino)
// ------------------------------------------------------

client.on("message", (topic, payload) => {

  if (topic !== TOPIC_COMMAND) {
    return;
  }

  console.log();
  console.log(">>> COMANDO MQTT RECEBIDO <<<");
  console.log(`Tópico: ${topic}`);
  console.log(`Payload: ${payload.toString()}`);

  let comando;

  try {
    comando = JSON.parse(payload.toString());
  } catch {
    console.log("JSON inválido: comando ignorado.");
    return;
  }

  if (comando.action !== "set" || comando.target !== "bomba") {
    console.log("Comando rejeitado: action/target inválido.");
    return;
  }

  if (typeof comando.value !== "boolean") {
    console.log("Comando rejeitado: value deve ser boolean.");
    return;
  }

  setTimeout(() => {

    bombaLigada = comando.value;

    console.log(
      `Bomba simulada: ${bombaLigada ? "LIGADA" : "DESLIGADA"} (após ${ACTUATOR_DELAY_MS} ms)`
    );

    publicarEstadoBomba(
      bombaLigada,
      comando.requestId || "sem-id"
    );

  }, ACTUATOR_DELAY_MS);
});

rl.on("line", (entrada) => {

  const comando =
    entrada
      .trim()
      .toLowerCase();

  if (comando === "send") {

    enviarTelemetriaValida();

  } else if (
    comando === "invalid"
  ) {

    enviarTelemetriaInvalida();

  } else if (
    comando === "jsonbad"
  ) {

    enviarJsonMalformado();

  } else if (
    comando === "auto"
  ) {

    alternarAutomatico();

  } else if (
    comando === "on" ||
    comando === "off"
  ) {

    publicarEstadoBomba(comando === "on");

  } else if (
    comando === "cair"
  ) {

    // Fecha o socket sem DISCONNECT
    client.options.reconnectPeriod = 0;
    client.stream.destroy();

    console.log(
      "Conexão derrubada. O broker deve publicar o Last Will (offline)."
    );

  } else {

    console.log(
      "Use: send, invalid, jsonbad, auto, on, off ou cair"
    );
  }
});

function enviarTelemetriaValida() {

  sequence++;

  const mensagem = {

    deviceId:
      DEVICE_ID,

    sensor:
      "ultrassonico",

    valid:
      true,

    durationUs:
      2915,

    // Distância simulada entre 20 e 80 cm
    value:
      Number((20 + Math.random() * 60).toFixed(1)),

    unit:
      "cm",

    sequence,

    uptimeMs:
      Date.now(),

    wifiRssi:
      -51,

    actuatorState:
      bombaLigada
  };

  publicar(mensagem);
}

function alternarAutomatico() {

  if (timerAuto) {

    clearInterval(timerAuto);
    timerAuto = null;

    console.log("Envio automático desligado.");
    return;
  }

  timerAuto = setInterval(
    enviarTelemetriaValida,
    5000
  );

  console.log("Envio automático ligado (5 s).");
}

function publicarEstadoBomba(
  estado,
  requestId = `manual-${Date.now()}`
) {

  bombaLigada = estado;

  const mensagem = {
    deviceId: DEVICE_ID,
    actuator: "bomba_simulada",
    state: estado,
    requestId
  };

  client.publish(
    TOPIC_STATE,
    JSON.stringify(mensagem),
    { qos: 1, retain: true },
    () => {
      console.log(
        `Estado publicado em ${TOPIC_STATE}: ${JSON.stringify(mensagem)}`
      );
    }
  );
}

function enviarTelemetriaInvalida() {

  sequence++;

  const mensagem = {

    deviceId:
      "dispositivo-incorreto",

    sensor:
      "ultrassonico",

    valid:
      true,

    value:
      "cinquenta",

    unit:
      "cm",

    sequence:
      -1,

    uptimeMs:
      Date.now(),

    wifiRssi:
      "forte"
  };

  publicar(mensagem);
}

function enviarJsonMalformado() {

  const mensagem =
    '{"deviceId":"irrigacao01","sensor":';

  client.publish(
    TOPIC,
    mensagem,
    {
      qos: 1
    },
    (error) => {

      if (error) {

        console.error(
          "Falha ao publicar:",
          error.message
        );

        return;
      }

      console.log();
      console.log(
        "Mensagem publicada."
      );

      console.log(
        `Tópico: ${TOPIC}`
      );
    }
  );
}

function publicar(mensagem) {

  const payload =
    JSON.stringify(mensagem);

  client.publish(
    TOPIC,
    payload,
    {
      qos: 1
    },
    (error) => {

      if (error) {

        console.error(
          "Falha ao publicar:",
          error.message
        );

        return;
      }

      console.log();
      console.log(
        "Mensagem publicada."
      );

      console.log(
        `Tópico: ${TOPIC}`
      );

      console.log(
        JSON.stringify(
          mensagem,
          null,
          2
        )
      );
    }
  );
}