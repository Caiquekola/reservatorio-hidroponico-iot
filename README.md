# Reservatório Hidropônico IoT

Sistema IoT para **monitoramento do nível de um reservatório hidropônico** e **controle remoto de uma bomba d'água**, desenvolvido como projeto integrador.

## Visão geral

Um ESP32 com sensor ultrassônico mede a distância até a superfície da água e publica telemetria por MQTT. O mesmo ESP32 recebe comandos para ligar ou desligar a bomba. Nesta fase, a bomba é simulada por LEDs.

Um gateway em Node.js recebe as mensagens do broker, valida o conteúdo e grava estado atual, histórico e presença no Redis. Uma API HTTP/JSON em Node.js disponibiliza esses dados e serve o painel web, que mostra o monitoramento e envia comandos para a bomba.

## Problema

Em sistemas hidropônicos, a falta de solução nutritiva no reservatório pode interromper a circulação e prejudicar as plantas. A verificação manual também pode ser repetitiva e sujeita a atrasos.

## Objetivo

Desenvolver uma solução IoT capaz de:

- monitorar o nível da água do reservatório;
- enviar telemetria periodicamente;
- armazenar o estado atual e o histórico;
- indicar se o dispositivo está online ou offline;
- permitir o controle remoto da bomba;
- confirmar a execução dos comandos;
- tratar falhas básicas de conexão.

## Arquitetura

```text
Sensor ultrassônico
      ↓
    ESP32
      ↓ Wi-Fi / MQTT
 Broker MQTT (Aedes)
      ↓
Gateway Node.js
      ↓
    Redis
      ↓
API Node.js / Express
      ↓
 Sistema Web (HTML/CSS/JS)
```

### Fluxo de telemetria

```text
Sensor → ESP32 → Broker MQTT → Gateway → Redis → API → Sistema Web
```

### Fluxo de comando

```text
Sistema Web → API → Gateway → Broker MQTT → ESP32 → Bomba
```

### Fluxo de confirmação

```text
ESP32 → Broker MQTT ({id}/state) → Gateway → Redis → API → Sistema Web
```

## Tecnologias

| Camada | Tecnologia |
|---|---|
| Dispositivo | ESP32 |
| Programação embarcada | Arduino Framework (`PubSubClient`, `ArduinoJson`) |
| Conectividade | Wi-Fi |
| Mensageria | MQTT (broker Aedes em Node.js) |
| Formato das mensagens | JSON |
| Gateway | Node.js (`mqtt`) |
| Persistência | Redis (`redis` / node-redis v5) |
| API | Node.js + Express |
| Frontend | HTML, CSS e JavaScript (sem bibliotecas), servido pela API |
| Versionamento | Git e GitHub |

## Hardware

- 1 ESP32;
- 1 sensor ultrassônico de distância (ECHO no GPIO 4, TRIG no GPIO 21), com faixa válida de 20 a 600 cm;
- LED verde no GPIO 25, que acende quando a bomba está ligada;
- LED vermelho no GPIO 33, que acende quando a bomba está desligada;
- protoboard e cabos;
- fonte de alimentação compatível.

> Com uma bomba real, use um módulo relé ou um driver adequado e uma fonte separada. Nunca ligue a carga diretamente ao ESP32.

## Situação das funcionalidades

- [x] conexão do ESP32 ao Wi-Fi;
- [x] reconexão automática ao Wi-Fi (a cada 10 s);
- [x] conexão e reconexão ao broker MQTT (a cada 5 s), com Last Will;
- [x] publicação periódica da telemetria (a cada 5 s);
- [x] recepção de comandos MQTT;
- [x] acionamento da bomba simulada (LEDs);
- [x] confirmação da execução do comando (tópico `state`);
- [x] gateway Node.js para validação das mensagens;
- [x] persistência do estado atual no Redis;
- [x] persistência do histórico;
- [x] registro de presença e último contato;
- [x] envio de comandos pelo gateway (terminal do gateway);
- [x] confirmação de comandos no Redis (`enviado` → `executado` / `sem_confirmacao`);
- [x] envio de comandos pela API;
- [x] API HTTP/JSON de consulta (estado, histórico e presença);
- [x] painel web (estado, histórico, presença e controle da bomba);
- [x] indicador online/offline no painel;
- [ ] autenticação básica;
- [ ] conversão da distância em percentual de nível.

## Tópicos MQTT

O identificador do dispositivo é o primeiro nível do tópico. Os tópicos atuais do dispositivo `irrigacao01` são:

| Tópico | Direção | Retido | Conteúdo |
|---|---|---|---|
| `irrigacao01/telemetry` | ESP32 → gateway | não | Leitura do sensor (JSON) |
| `irrigacao01/command` | gateway/cliente → ESP32 | não | Comando para a bomba (JSON) |
| `irrigacao01/state` | ESP32 → gateway | sim | Confirmação do estado da bomba (JSON) |
| `irrigacao01/availability` | ESP32/broker → gateway | sim | `online` ou `offline` (texto; `offline` é o Last Will) |

O gateway assina `+/telemetry`, `+/state` e `+/availability`, ou seja, aceita qualquer dispositivo, e publica em `{id}/command`.

### Telemetria: `irrigacao01/telemetry`

```json
{
  "deviceId": "irrigacao01",
  "sensor": "ultrassonico",
  "valid": true,
  "value": 42.3,
  "unit": "cm",
  "sequence": 128,
  "uptimeMs": 640000,
  "wifiRssi": -51,
  "actuatorState": false
}
```

- `value` é a **distância em cm** entre o sensor e a água. Quanto maior a distância, mais baixo está o nível.
- Leituras fora da faixa de 20 a 600 cm são enviadas com `"valid": false` e `"value": null`.
- `sequence` aumenta a cada envio e ajuda a perceber mensagens perdidas.

### Comando: `irrigacao01/command`

```json
{
  "action": "set",
  "target": "bomba",
  "value": true,
  "requestId": "cmd-1042"
}
```

O ESP32 aceita apenas `action = "set"` e `target = "bomba"`. Para desligar, envie `"value": false`.

### Confirmação: `irrigacao01/state`

```json
{
  "deviceId": "irrigacao01",
  "actuator": "bomba_simulada",
  "state": true,
  "requestId": "cmd-1042"
}
```

O `requestId` repete o do comando, o que liga a confirmação ao pedido original.

### Presença: `irrigacao01/availability`

Texto simples:

```text
online    ← publicado pelo ESP32 ao conectar
offline   ← publicado pelo broker (Last Will) se o ESP32 cair
```

## Modelo de dados no Redis

Implementado em `broker-mqtt/redis-store.js`. A documentação completa, com exemplos e evidências, está em [`docs/entrega5-redis.md`](docs/entrega5-redis.md).

As chaves seguem o padrão `device:{deviceId}:{tipo}`, e o `deviceId` vem do tópico MQTT.

| Chave | Tipo | Conteúdo |
|---|---|---|
| `devices` | SET | Índice de dispositivos conhecidos |
| `device:irrigacao01:state` | HASH | Estado atual: última leitura, estado da bomba e horário da atualização |
| `device:irrigacao01:history` | SORTED SET | Histórico de leituras (score = timestamp em ms), limitado às 1000 mais recentes |
| `device:irrigacao01:presence` | HASH | Status online/offline, último contato e último tópico |
| `device:irrigacao01:heartbeat` | STRING + TTL 30 s | Existe enquanto o dispositivo se comunica |
| `device:irrigacao01:commands` | SORTED SET | Índice dos comandos enviados (score = envio em ms) |
| `device:irrigacao01:command:{requestId}` | HASH | Ciclo de vida do comando: `enviado`, `executado`, `divergente` ou `sem_confirmacao` |

`actuatorState` só é gravado com o que o dispositivo confirma. O valor pedido fica em `desiredState` e a situação do último comando em `commandStatus`. Detalhes em [`docs/entrega6-comandos.md`](docs/entrega6-comandos.md).

O dispositivo é considerado **online** quando `presence.status = online` **e** a chave `heartbeat` ainda existe.

## API HTTP

Implementada em `broker-mqtt/api.js`. A documentação completa, com exemplos, erros e evidências, está em [`docs/entrega7-api.md`](docs/entrega7-api.md).

| Método | Endpoint | Descrição |
|---|---|---|
| GET | `/api/devices/irrigacao01/state` | Retorna o estado atual |
| GET | `/api/devices/irrigacao01/history` | Retorna o histórico (`limit`, `from`, `to`) |
| GET | `/api/devices/irrigacao01/presence` | Retorna presença e último contato |
| GET | `/api/health` | Retorna a situação da API e do Redis |
| POST | `/api/devices/irrigacao01/commands` | Envia comando para a bomba |
| GET | `/api/devices/irrigacao01/commands` | Lista os últimos comandos (`limit`) |
| GET | `/api/devices/irrigacao01/commands/{requestId}` | Retorna a situação de um comando |

As respostas são em JSON: `{ "data": ... }` em caso de sucesso e `{ "error": { "code", "message" } }` em caso de erro. Os códigos HTTP usados são 200, 202, 400, 404, 409, 500 e 503.

O `POST` responde 202 porque o comando é aceito antes de ser executado. A API pede o envio ao gateway pelo canal Redis `gateway:commands`, e o resultado sai em `GET .../commands/{requestId}`.

Exemplo de corpo para `POST /api/devices/irrigacao01/commands`:

```json
{
  "value": true
}
```

## Estrutura do repositório

```text
reservatorio-hidroponico-iot/
├── WifiMQQT/
│   └── WifiMQQT.ino            # firmware do ESP32 (Wi-Fi + MQTT + sensor + bomba)
├── testaresp/
│   ├── testaresp.ino           # teste do Wi-Fi e do sensor (sem MQTT)
│   └── Wifi.ino
├── broker-mqtt/
│   ├── broker.js               # broker MQTT (Aedes) na porta 1883
│   ├── gateway.js              # gateway: valida mensagens e grava no Redis
│   ├── redis-store.js          # chaves e operações do Redis
│   ├── api.js                  # API HTTP/JSON (também serve o painel web)
│   ├── web/                    # sistema web: index.html, styles.css, app.js
│   ├── consulta.js             # consulta estado, histórico e presença
│   ├── teste-persistencia.js   # teste ponta a ponta MQTT -> Redis
│   ├── teste-comandos.js       # teste ponta a ponta comando -> confirmação -> Redis
│   ├── teste-api.js            # teste ponta a ponta MQTT -> Redis -> API
│   ├── publisher.js            # dispositivo simulado (sem ESP32)
│   ├── cliente.js              # cliente para enviar comandos à bomba
│   ├── docker-compose.yml      # Redis local
│   ├── logs/                   # logs gerados em execução (fora do Git)
│   └── package.json
├── docs/
│   ├── entrega5-redis.md       # estrutura de chaves e evidências da Entrega 5
│   ├── entrega6-comandos.md    # comandos, confirmação e evidências da Entrega 6
│   ├── entrega7-api.md         # API, erros e evidências da Entrega 7
│   ├── entrega8-web.md         # sistema web e evidências da Entrega 8
│   └── broker-mqtt.md          # explicação do broker Aedes
├── EvidenciasEtapas/
│   ├── Etapa3/                 # prints de broker, cliente e comandos
│   ├── Etapa5/                 # saídas da persistência no Redis
│   ├── Etapa6/                 # comandos e confirmações (prints e relatório)
│   ├── Etapa7/                 # consultas, comandos e erros da API (prints e relatório)
│   └── Etapa8/                 # painel web (prints, logs e relatório)
└── README.md
```

## Configuração

### ESP32 (`WifiMQQT/WifiMQQT.ino`)

Antes de gravar o firmware, ajuste:

```cpp
const char* ssid = "SUA_REDE";
const char* senha = "SUA_SENHA";
const char* MQTT_HOST = "IP_DO_COMPUTADOR_COM_O_BROKER";
```

### Gateway (variáveis de ambiente opcionais)

| Variável | Padrão |
|---|---|
| `MQTT_URL` | `mqtt://127.0.0.1:1883` |
| `REDIS_URL` | `redis://127.0.0.1:6379` |
| `HISTORY_MAX` | `1000` |
| `PRESENCE_TTL_S` | `30` |
| `DEVICE_ID` | `irrigacao01` (destino padrão dos comandos) |
| `COMMAND_TIMEOUT_MS` | `10000` |

### API (variáveis de ambiente opcionais)

| Variável | Padrão |
|---|---|
| `API_PORT` | `3000` |
| `API_HOST` | `127.0.0.1` |
| `REDIS_URL` | `redis://127.0.0.1:6379` |

No PowerShell:

```powershell
$env:REDIS_URL="redis://127.0.0.1:6379"; npm run gateway
```

## Execução

Todos os comandos abaixo são executados dentro de `broker-mqtt`.

### 1. Dependências

```bash
cd broker-mqtt
npm install
```

### 2. Redis

```bash
docker compose up -d
```

Sem Docker, use o Redis no WSL (`sudo apt install redis-server && redis-server`) ou o Memurai.

### 3. Broker MQTT

```bash
npm run broker
```

### 4. Gateway

Em outro terminal:

```bash
npm run gateway
```

### 5. Dispositivo

Ligue o ESP32 com o `WifiMQQT.ino` gravado (Arduino IDE, placa ESP32, monitor serial em 115200). Sem a placa, use o simulador:

```bash
npm run publisher
```

Comandos do simulador: `send`, `auto`, `on`, `off`, `invalid`, `jsonbad`, `cair`.

### 6. Comandos para a bomba

No terminal do gateway, digite `on`, `off` ou `estado` (opcionalmente seguido do `deviceId`). O gateway publica em `{id}/command`, espera a confirmação em `{id}/state` e atualiza o Redis. O prazo de confirmação é `COMMAND_TIMEOUT_MS` (padrão 10 s).

### 7. Consulta e teste

```bash
npm run consulta -- irrigacao01              # estado + presença + histórico
npm run consulta -- irrigacao01 historico 20 # últimas 20 leituras
npm run consulta -- irrigacao01 periodo 10   # últimos 10 minutos
npm run consulta -- irrigacao01 comandos 5   # últimos comandos e status
npm run teste                                # teste ponta a ponta MQTT -> Redis
npm run teste-comandos                       # teste comando -> confirmação -> Redis
npm run teste-api                            # teste MQTT -> Redis -> API (exige a API rodando)
```

### 8. API

Em outro terminal:

```bash
npm run api
curl http://127.0.0.1:3000/api/devices/irrigacao01/state
```

### 9. Sistema web

Com a API rodando, abra **http://127.0.0.1:3000/** no navegador. O painel mostra presença, leitura atual, histórico (gráfico e tabela) e comandos recentes, e tem os botões **Ligar** e **Desligar**. A bomba só muda na tela depois que o ESP32 confirma o comando. Detalhes em [`docs/entrega8-web.md`](docs/entrega8-web.md).

## Etapas de desenvolvimento

| Etapa | Conteúdo | Situação |
|---|---|---|
| Entrega 3 | ESP32, Wi-Fi, broker MQTT, telemetria e comandos | concluída |
| Entrega 4 | Gateway Node.js: assinatura, validação e logs | concluída |
| Entrega 5 | Persistência no Redis: estado, histórico e presença | concluída |
| Entrega 6 | Comandos pelo gateway e confirmação no Redis | concluída |
| Entrega 7 | API HTTP/JSON: estado, histórico, presença, comandos e erros | concluída |
| Entrega 8 | Sistema web de monitoramento e controle | concluída |
| Próximas | Testes finais e autenticação | pendente |

## Plano de testes

| Teste | Resultado esperado | Situação |
|---|---|---|
| ESP32 conecta ao Wi-Fi | Endereço IP exibido no monitor serial | ok |
| Wi-Fi é interrompido | ESP32 tenta reconectar automaticamente | implementado, falta evidência |
| Telemetria é publicada | Mensagem JSON recebida no tópico correto | ok |
| JSON inválido é enviado | Gateway rejeita e registra o erro | ok |
| Comando de ligar é enviado | Atuador liga | ok |
| Comando de desligar é enviado | Atuador desliga | ok |
| Comando é executado | Confirmação contém o mesmo `requestId` | ok |
| Gateway envia comando | Redis marca `enviado` e mantém `actuatorState` | ok |
| ESP32 confirma | Redis marca `executado` e atualiza `actuatorState` | ok |
| Dispositivo não confirma | Redis marca `sem_confirmacao` e não altera `actuatorState` | ok |
| Telemetria é recebida | Estado atual é atualizado no Redis | ok |
| Novas leituras chegam | Histórico mantém registros anteriores | ok |
| Dispositivo cai | Last Will marca o dispositivo como offline no Redis | ok |
| Redis fica indisponível | Gateway registra a falha e se reconecta | ok |
| Dispositivo para de comunicar | Interface mostra status offline e bloqueia comandos | ok |
| Comando é enviado pelo painel | Bomba só muda na tela após a confirmação do ESP32 | ok |
| Gateway reinicia com o dispositivo desligado | Painel continua offline | ok |
| API é consultada | Resposta HTTP contém dados válidos | ok |
| Dispositivo inexistente é consultado | API responde 404 em JSON | ok |
| Parâmetro inválido é enviado | API responde 400 em JSON | ok |
| Redis fica indisponível | API responde 503 e volta sozinha | ok |
| Comando é enviado pela API | API responde 202 e o comando chega a `executado` | ok |
| Comando para dispositivo offline | API responde 409 | ok |
| Gateway fica indisponível | API responde 503 ao comando | ok |

## Segurança

- não armazenar credenciais diretamente no código;
- utilizar `.env` e `.env.example`;
- validar todas as mensagens recebidas;
- limitar os valores aceitos nos comandos;
- proteger as rotas de controle;
- não publicar senhas ou tokens no GitHub;
- utilizar autenticação no broker quando disponível.

> Ponto em aberto: hoje as credenciais de Wi-Fi e MQTT do ESP32 estão no próprio `.ino`.

## Limitações atuais

- apenas um reservatório;
- apenas um sensor principal;
- nível informado como distância (cm), ainda sem conversão para percentual;
- controle simples de ligar e desligar;
- broker sem autenticação;
- automação baseada inicialmente em regras simples.

## Trabalhos futuros

- suporte a vários reservatórios;
- gráfico em tempo real com WebSocket ou SSE;
- alertas de nível crítico;
- modo automático para acionamento da bomba;
- configuração de limites pelo painel;
- notificações por e-mail ou aplicativo;
- registro de consumo e tempo de funcionamento da bomba;
- inclusão de sensores de pH e condutividade elétrica.

## Autor

**Nome:** Caíque Augusto  
**Curso/Turma:** Sistemas de Informação  
**Disciplina:** Tópicos Avançados em Robótica  
**Instituição:** IFMG  
**Professor:** Charles Garrocho
