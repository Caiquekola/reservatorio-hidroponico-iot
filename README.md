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

O diagrama final, com portas, papéis e proteções de cada camada, está em [`docs/entrega9-integracao.md`](docs/entrega9-integracao.md#1-arquitetura-final).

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
- [x] autenticação no broker MQTT (usuário e senha) e ACL por dispositivo;
- [x] chave de acesso para os comandos da API e do painel;
- [x] credenciais fora do código (`.env` e `secrets.h`), Redis com senha;
- [x] validação dos comandos em todas as camadas e limite de frequência;
- [x] teste automatizado de integração, segurança e falhas (68 verificações);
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

O broker exige usuário e senha e aplica uma ACL: o dispositivo entra com o usuário igual ao seu `deviceId` e só publica e assina os tópicos `{deviceId}/...`. Somente o usuário do gateway pode publicar em `{id}/command`.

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
| POST | `/api/devices/irrigacao01/commands` | Envia comando para a bomba (exige `Authorization: Bearer <API_TOKEN>`) |
| GET | `/api/devices/irrigacao01/commands` | Lista os últimos comandos (`limit`) |
| GET | `/api/devices/irrigacao01/commands/{requestId}` | Retorna a situação de um comando |

As respostas são em JSON: `{ "data": ... }` em caso de sucesso e `{ "error": { "code", "message" } }` em caso de erro. Os códigos HTTP usados são 200, 202, 400, 401, 404, 409, 429, 500 e 503.

O `POST` responde 202 porque o comando é aceito antes de ser executado. A API pede o envio ao gateway pelo canal Redis `gateway:commands`, e o resultado sai em `GET .../commands/{requestId}`.

Exemplo de `POST /api/devices/irrigacao01/commands` (o corpo aceita apenas `value`):

```bash
curl -X POST -H "Authorization: Bearer $API_TOKEN" -H "Content-Type: application/json"   -d "{\"value\": true}" http://127.0.0.1:3000/api/devices/irrigacao01/commands
```

## Estrutura do repositório

```text
reservatorio-hidroponico-iot/
├── WifiMQQT/
│   ├── WifiMQQT.ino            # firmware do ESP32 (Wi-Fi + MQTT + sensor + bomba)
│   └── secrets.example.h       # modelo das credenciais (copiar para secrets.h, fora do Git)
├── testaresp/
│   ├── testaresp.ino           # teste do Wi-Fi e do sensor (sem MQTT)
│   ├── Wifi.ino
│   └── secrets.example.h
├── broker-mqtt/
│   ├── .env.example            # modelo das variáveis e segredos (copiar para .env, fora do Git)
│   ├── config.js               # carrega o .env e as credenciais
│   ├── broker.js               # broker MQTT (Aedes) com autenticação e ACL
│   ├── gateway.js              # gateway: valida mensagens e grava no Redis
│   ├── redis-store.js          # chaves e operações do Redis
│   ├── api.js                  # API HTTP/JSON (também serve o painel web)
│   ├── web/                    # sistema web: index.html, styles.css, app.js
│   ├── consulta.js             # consulta estado, histórico e presença
│   ├── teste-persistencia.js   # teste ponta a ponta MQTT -> Redis
│   ├── teste-comandos.js       # teste ponta a ponta comando -> confirmação -> Redis
│   ├── teste-api.js            # teste ponta a ponta MQTT -> Redis -> API
│   ├── teste-integracao.js     # integração, segurança e falhas em ambiente isolado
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
│   ├── entrega9-integracao.md  # arquitetura final, segurança, plano de testes e demonstração
│   └── broker-mqtt.md          # explicação do broker Aedes
├── EvidenciasEtapas/
│   ├── Etapa3/                 # prints de broker, cliente e comandos
│   ├── Etapa5/                 # saídas da persistência no Redis
│   ├── Etapa6/                 # comandos e confirmações (prints e relatório)
│   ├── Etapa7/                 # consultas, comandos e erros da API (prints e relatório)
│   ├── Etapa8/                 # painel web (prints, logs e relatório)
│   └── Etapa9/                 # teste de integração, segurança e falhas (logs e resumo)
└── README.md
```

## Configuração

As credenciais ficam **fora do código e fora do Git**. Detalhes em [`docs/entrega9-integracao.md`](docs/entrega9-integracao.md#2-segurança-aplicada).

### ESP32 (`WifiMQQT/secrets.h`)

Copie `WifiMQQT/secrets.example.h` para `WifiMQQT/secrets.h` e preencha:

```cpp
#define WIFI_SSID     "SUA_REDE"
#define WIFI_PASSWORD "SUA_SENHA"
#define MQTT_HOST_IP  "IP_DO_COMPUTADOR_COM_O_BROKER"
#define MQTT_DEVICE_PASSWORD "mesmo valor do .env"
```

O usuário MQTT do ESP32 é o próprio `DEVICE_ID` (`irrigacao01`).

### Broker, gateway, API e testes (`broker-mqtt/.env`)

Copie `broker-mqtt/.env.example` para `broker-mqtt/.env` e troque os segredos. Para gerar um valor aleatório:

```bash
node -e "console.log(require(\"crypto\").randomBytes(24).toString(\"base64url\"))"
```

| Variável | Uso | Padrão |
|---|---|---|
| `MQTT_GATEWAY_USERNAME` / `MQTT_GATEWAY_PASSWORD` | Usuário do gateway (único que publica comandos) | `gateway` / obrigatória |
| `MQTT_DEVICE_PASSWORD` | Senha dos dispositivos (usuário = `deviceId`) | obrigatória |
| `MQTT_PORT` / `MQTT_URL` | Porta do broker / endereço usado pelos clientes | `1883` / `mqtt://127.0.0.1:1883` |
| `REDIS_PASSWORD` / `REDIS_URL` | Senha do Redis (aplicada pelo `docker-compose.yml`) / conexão | obrigatória / `redis://127.0.0.1:6379` |
| `API_TOKEN` | Chave dos comandos da API e do painel (mín. 16 caracteres) | obrigatória |
| `API_HOST` / `API_PORT` | Endereço da API | `127.0.0.1` / `3000` |
| `COMMAND_MIN_INTERVAL_MS` | Intervalo mínimo entre comandos ao mesmo dispositivo | `1000` |
| `DEVICE_ID` | Dispositivo padrão dos comandos do gateway e do simulador | `irrigacao01` |
| `COMMAND_TIMEOUT_MS` | Prazo para a confirmação do ESP32 | `10000` |
| `HISTORY_MAX` / `PRESENCE_TTL_S` | Tamanho do histórico / validade do heartbeat | `1000` / `30` |

Variáveis definidas no terminal têm prioridade sobre o `.env`. Se faltar um segredo obrigatório, o programa não sobe e informa qual é.

## Execução

Todos os comandos abaixo são executados dentro de `broker-mqtt`.

### 1. Dependências e configuração

```bash
cd broker-mqtt
npm install
cp .env.example .env   # depois troque os segredos
```

### 2. Redis

```bash
docker compose up -d   # usa REDIS_PASSWORD do .env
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
npm run teste-integracao                     # integração completa, segurança e falhas (ambiente isolado, exige Docker)
```

### 8. API

Em outro terminal:

```bash
npm run api
curl http://127.0.0.1:3000/api/devices/irrigacao01/state
```

### 9. Sistema web

Com a API rodando, abra **http://127.0.0.1:3000/** no navegador. Para ligar ou desligar a bomba, informe a chave (`API_TOKEN`) no campo **Chave de acesso**. O painel mostra presença, leitura atual, histórico (gráfico e tabela) e comandos recentes, e tem os botões **Ligar** e **Desligar**. A bomba só muda na tela depois que o ESP32 confirma o comando. Detalhes em [`docs/entrega8-web.md`](docs/entrega8-web.md).

## Etapas de desenvolvimento

| Etapa | Conteúdo | Situação |
|---|---|---|
| Entrega 3 | ESP32, Wi-Fi, broker MQTT, telemetria e comandos | concluída |
| Entrega 4 | Gateway Node.js: assinatura, validação e logs | concluída |
| Entrega 5 | Persistência no Redis: estado, histórico e presença | concluída |
| Entrega 6 | Comandos pelo gateway e confirmação no Redis | concluída |
| Entrega 7 | API HTTP/JSON: estado, histórico, presença, comandos e erros | concluída |
| Entrega 8 | Sistema web de monitoramento e controle | concluída |
| Entrega 9 | Integração final, segurança e testes de falha | concluída |

## Plano de testes

| Teste | Resultado esperado | Situação |
|---|---|---|
| ESP32 conecta ao Wi-Fi | Endereço IP exibido no monitor serial | ok |
| Wi-Fi é interrompido | ESP32 tenta reconectar automaticamente | ok (simulado no teste de integração; manual na demonstração) |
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
| Cliente MQTT sem senha ou com senha errada | Broker recusa a conexão | ok |
| Dispositivo tenta usar tópicos de outro | Broker nega (ACL) e encerra a conexão | ok |
| Dispositivo tenta publicar comando | Broker nega: só o gateway publica comandos | ok |
| Comando sem chave ou com chave errada | API responde 401 e nada chega ao ESP32 | ok |
| Comando com campos extras ou corpo grande | API responde 400 | ok |
| Comandos em rajada | API responde 429 | ok |
| Broker cai e volta | Gateway e ESP32 reconectam sozinhos | ok |
| API cai e volta | Telemetria continua sendo gravada | ok |

O plano completo, com o resultado de cada verificação (68/68), está em [`docs/entrega9-integracao.md`](docs/entrega9-integracao.md#4-plano-de-testes-executado).

## Segurança

- credenciais fora do código: `broker-mqtt/.env` e `WifiMQQT/secrets.h`, ambos no `.gitignore`, com os modelos `.env.example` e `secrets.example.h`;
- broker MQTT com usuário e senha e ACL por papel: cada dispositivo só usa `{deviceId}/...`, e só o gateway publica comandos;
- Redis com senha e porta acessível apenas na própria máquina;
- comandos da API protegidos por chave (`Authorization: Bearer`), conferida antes de qualquer consulta;
- validação dos comandos na API, no gateway e no ESP32, com limite de frequência;
- cabeçalhos de segurança no painel (CSP, `nosniff`, `X-Frame-Options`);
- senhas mascaradas nos logs.

> As credenciais do Wi-Fi que estavam nos `.ino` ainda aparecem no histórico do Git: troque a senha do hotspot.

## Limitações atuais

- apenas um reservatório;
- apenas um sensor principal;
- nível informado como distância (cm), ainda sem conversão para percentual;
- controle simples de ligar e desligar;
- MQTT e HTTP sem TLS (somente rede local);
- uma senha compartilhada pelos dispositivos e uma chave única para a API;
- automação baseada inicialmente em regras simples.

## Trabalhos futuros

- MQTTS e HTTPS (TLS), senha por dispositivo e usuários com login no painel;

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
