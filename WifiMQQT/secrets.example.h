// ======================================================
// CREDENCIAIS DO ESP32 (modelo)
// ------------------------------------------------------
// Copie este arquivo para "secrets.h" na mesma pasta e
// preencha os valores. O secrets.h fica fora do Git
// (.gitignore), então senhas não vão para o GitHub.
// ======================================================

#pragma once

// Rede Wi-Fi
#define WIFI_SSID     "SUA_REDE"
#define WIFI_PASSWORD "SUA_SENHA"

// IP do computador que roda o broker (broker-mqtt/broker.js)
#define MQTT_HOST_IP  "192.168.0.10"

// Mesmo valor de MQTT_DEVICE_PASSWORD no broker-mqtt/.env.
// O usuario MQTT e o proprio DEVICE_ID (irrigacao01).
#define MQTT_DEVICE_PASSWORD "SENHA_DOS_DISPOSITIVOS"
