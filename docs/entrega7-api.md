# Entrega 7: API e consulta dos dados do dispositivo

Nesta entrega foi criada a **API HTTP/JSON** que liga o sistema web ao restante da solução. Ela disponibiliza os dados que o gateway grava no Redis:

- o **estado atual** do dispositivo;
- o **histórico** de telemetria;
- a **presença** e o último contato.

Além disso, a API recebe **comandos para a bomba** por `POST /commands` e permite acompanhar a confirmação de cada um.

## 1. Arquivos

| Arquivo | Função |
|---|---|
| `broker-mqtt/api.js` | API em Express: rotas, validação de parâmetros e tratamento de erros |
| `broker-mqtt/redis-store.js` | Funções do Redis, reaproveitadas das entregas anteriores, mais `dispositivoExiste` e o canal de comandos |
| `broker-mqtt/gateway.js` | Assina o canal de comandos da API e publica no MQTT |
| `broker-mqtt/teste-api.js` | Teste automático ponta a ponta com 42 verificações |
| `EvidenciasEtapas/Etapa7/` | Saídas reais das execuções (evidências) |

## 2. Arquitetura

```text
ESP32 → Broker MQTT → Gateway → Redis → API → Sistema Web
```

Nas consultas, a API apenas lê o Redis. Por isso continua respondendo com os dados já gravados mesmo que o broker ou o dispositivo estejam fora do ar.

Nos comandos, o caminho passa pelo gateway:

```text
Sistema Web → API → (Redis pub/sub) → Gateway → Broker MQTT → ESP32
ESP32 → Broker MQTT → Gateway → Redis → API → Sistema Web
```

A API não publica direto no MQTT porque é o gateway que controla o prazo e a correlação pelo `requestId`. Assim, comandos do terminal e da API seguem a mesma lógica de confirmação. O pedido vai pelo canal Redis `gateway:commands`.

## 3. Como executar

Dentro de `broker-mqtt`:

```bash
npm install
docker compose up -d   # Redis
npm run broker         # terminal 1
npm run gateway        # terminal 2
npm run api            # terminal 3
npm run publisher      # terminal 4: simulador; digite "auto" (ou ligue o ESP32)
```

| Variável | Padrão | Função |
|---|---|---|
| `API_PORT` | `3000` | Porta da API |
| `API_HOST` | `127.0.0.1` | Interface de rede. A API ainda não tem autenticação, então por padrão só aceita conexões da própria máquina |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Endereço do Redis |
| `COMMANDS_CHANNEL` | `gateway:commands` | Canal Redis entre a API e o gateway. Deve ser igual nos dois |

## 4. Formato das respostas

Toda resposta é JSON, inclusive em rotas inexistentes.

```json
{ "data": { } }
```

```json
{ "error": { "code": "DISPOSITIVO_NAO_ENCONTRADO", "message": "Dispositivo 'x' não encontrado." } }
```

O campo `code` é fixo e serve para o sistema web decidir o que fazer. O campo `message` é o texto para leitura.

## 5. Endpoints

| Método | Rota | Descrição |
|---|---|---|
| GET | `/api/devices/:deviceId/state` | Estado atual |
| GET | `/api/devices/:deviceId/history` | Histórico de telemetria |
| GET | `/api/devices/:deviceId/presence` | Presença e último contato |
| POST | `/api/devices/:deviceId/commands` | Envia comando para a bomba |
| GET | `/api/devices/:deviceId/commands/:requestId` | Situação de um comando |
| GET | `/api/health` | Situação da API e da conexão com o Redis |

### 5.1 Estado atual

`GET /api/devices/irrigacao01/state`

```json
{
  "data": {
    "deviceId": "irrigacao01",
    "sensor": "ultrassonico",
    "valid": true,
    "value": 59.1,
    "unit": "cm",
    "sequence": 2,
    "wifiRssi": -51,
    "actuatorState": false,
    "updatedAt": "2026-11-05T23:47:02.007Z"
  }
}
```

Exemplo resumido: a resposta traz todos os campos do HASH `device:{id}:state`, descritos nas entregas 5 e 6. Os valores voltam com o tipo correto (número, booleano e `null`), e não como texto, que é a forma em que o Redis os guarda.

O estado é a **última informação recebida**. Com o dispositivo offline ele continua disponível, então o painel deve consultar a presença para saber se o dado ainda é atual.

### 5.2 Histórico

`GET /api/devices/irrigacao01/history?limit=1`

| Parâmetro | Padrão | Descrição |
|---|---|---|
| `limit` | `50` | Quantidade máxima de leituras, de 1 até `HISTORY_MAX` (1000) |
| `from` | sem limite | Início do período, em ISO 8601 (`2026-11-05T14:30:00Z`) |
| `to` | agora, se `from` for informado | Fim do período, em ISO 8601 |

```json
{
  "data": {
    "deviceId": "irrigacao01",
    "count": 1,
    "totalStored": 28,
    "limit": 1,
    "from": null,
    "to": null,
    "items": [
      {
        "receivedAt": "2026-11-05T23:47:02.007Z",
        "sequence": 2,
        "valid": true,
        "value": 59.1,
        "unit": "cm",
        "wifiRssi": -51,
        "uptimeMs": 1793922212928,
        "actuatorState": false
      }
    ]
  }
}
```

- As leituras vêm **sempre da mais recente para a mais antiga**, com ou sem período. Quando o período tem mais leituras que `limit`, ficam as mais recentes.
- `count` é a quantidade devolvida e `totalStored` é o total guardado para o dispositivo.
- Leituras inválidas do sensor aparecem com `"valid": false` e `"value": null`.

No `+` de um fuso horário, use `%2B` na URL. Sem isso, ele é lido como espaço e a data é recusada com 400.

### 5.3 Presença e último contato

`GET /api/devices/irrigacao01/presence`

```json
{
  "data": {
    "deviceId": "irrigacao01",
    "online": false,
    "status": "offline",
    "reportedStatus": "offline",
    "lastSeen": "2026-11-05T23:47:12.008Z",
    "secondsSinceLastSeen": 9,
    "lastTopic": "irrigacao01/availability",
    "offlineAt": "2026-11-05T23:47:13.525Z",
    "heartbeatTtlS": 0
  }
}
```

| Campo | Significado |
|---|---|
| `online` / `status` | Resultado final: online só se o Redis indicar `online` **e** o heartbeat ainda existir |
| `reportedStatus` | Valor gravado no Redis, sem considerar o heartbeat |
| `lastSeen` | Último contato real. Pode ser `null` se só chegou uma mensagem retida |
| `secondsSinceLastSeen` | Segundos desde o último contato |
| `offlineAt` | Quando o Last Will chegou. É `null` enquanto o dispositivo não está offline |
| `heartbeatTtlS` | Segundos restantes do heartbeat |

**Por que existem dois campos de status:** se o dispositivo parar de comunicar e o Last Will não chegar, o Redis continua com `status=online`, mas o heartbeat expira em 30 s. Nesse caso a API responde `status: "offline"` e `reportedStatus: "online"`. O painel deve usar `online` ou `status`.

### 5.4 Saúde

`GET /api/health` faz um `PING` no Redis e responde 200 com `{ "data": { "status": "ok", "redis": "conectado", "uptimeS": 12 } }`, ou 503 se o Redis não responder.

### 5.5 Envio de comando

`POST /api/devices/irrigacao01/commands`, com `Content-Type: application/json`:

```json
{ "value": true }
```

Use `true` para ligar e `false` para desligar. A resposta é **202 Accepted**: o comando foi aceito, mas ainda não foi executado. O cabeçalho `Location` traz a rota para acompanhar o resultado.

```json
{
  "data": {
    "requestId": "cmd-1793924591814-c6cc",
    "deviceId": "irrigacao01",
    "action": "set",
    "target": "bomba",
    "value": true,
    "topic": "irrigacao01/command",
    "status": "enviado",
    "sentAt": "2026-11-06T00:23:11.814Z",
    "sentAtMs": 1793924591814
  }
}
```

### 5.6 Situação do comando

`GET /api/devices/irrigacao01/commands/{requestId}` devolve o mesmo registro, atualizado. Depois da confirmação, ele traz também `confirmedState`, `confirmedAt` e `latencyMs`.

| `status` | Significado |
|---|---|
| `enviado` | Aguardando a confirmação do dispositivo |
| `executado` | O dispositivo confirmou o estado pedido |
| `divergente` | O dispositivo confirmou outro estado |
| `sem_confirmacao` | O prazo de 10 s esgotou ou o gateway não recebeu o pedido |

O estado da bomba em `GET /state` (`actuatorState`) só muda quando o dispositivo confirma.

## 6. Códigos HTTP e erros

| HTTP | `code` | Quando acontece |
|---|---|---|
| 200 | | Consulta bem-sucedida |
| 202 | | Comando aceito e encaminhado ao gateway |
| 400 | `PARAMETRO_INVALIDO` | `deviceId`, `requestId`, `limit`, `from`, `to` ou `value` inválidos, ou `from` posterior a `to` |
| 400 | `REQUISICAO_INVALIDA` | URL ou JSON malformado |
| 404 | `DISPOSITIVO_NAO_ENCONTRADO` | O dispositivo não está no conjunto `devices` |
| 404 | `SEM_DADOS` | O dispositivo existe, mas ainda não tem estado ou presença gravados |
| 404 | `COMANDO_NAO_ENCONTRADO` | O `requestId` não existe |
| 404 | `ROTA_NAO_ENCONTRADA` | A rota não existe |
| 409 | `DISPOSITIVO_OFFLINE` | Comando para dispositivo offline |
| 500 | `ERRO_INTERNO` | Erro inesperado. O detalhe fica só no log da API |
| 503 | `REDIS_INDISPONIVEL` | O Redis está fora do ar ou a conexão caiu durante a consulta |
| 503 | `GATEWAY_INDISPONIVEL` | Nenhum gateway recebeu o pedido de comando |

Decisões adotadas:

- **Dispositivo inexistente × sem dados:** os dois usam 404, mas com `code` diferente, para o painel poder mostrar mensagens distintas. Exemplo de `SEM_DADOS`: um dispositivo que publicou só `availability` e ainda não enviou telemetria.
- **Histórico vazio não é erro:** o recurso é uma lista, então a resposta é 200 com `items: []`. O dispositivo inexistente continua dando 404.
- **`deviceId` e `requestId` restritos:** aceitam até 64 letras, números, `_`, `-` ou `.`. Como viram parte da chave do Redis, `:` não é aceito, o que impede montar chaves de outro tipo.
- **Redis fora do ar:** a API sobe mesmo sem o Redis e responde 503 na hora. Sem essa verificação, a consulta ficaria parada na fila do cliente Redis. Quando o Redis volta, a API se reconecta sozinha, e o gateway refaz a assinatura do canal de comandos.
- **Gateway fora do ar:** o `PUBLISH` do Redis informa quantos assinantes receberam o pedido. Se nenhum recebeu, a API responde 503 e o comando fica `sem_confirmacao`.
- **Dispositivo offline:** o comando é recusado com 409 em vez de ficar esperando um prazo que certamente vai esgotar.
- **Broker fora do ar:** o gateway não publica. Sem essa verificação, o cliente MQTT guardaria o comando na fila e a bomba seria acionada muito depois, quando o broker voltasse. O comando termina como `sem_confirmacao`.

## 7. Testes e evidências

`npm run teste-api` publica mensagens pelo broker como um dispositivo simulado, deixa o gateway gravar no Redis e confere as respostas HTTP, cobrindo assim o caminho completo. Usa dispositivos próprios (`api-teste-01` e `api-teste-02`), que são removidos do Redis ao final. Os testes de 503 sobem instâncias auxiliares da API, uma apontada para uma porta sem Redis e outra para um canal sem gateway.

Resultado: **42 verificações, 42 aprovadas**. O `teste-comandos.js` da Entrega 6 foi repetido depois da mudança no gateway e passou nas 10 verificações.

O relatório completo, com as 18 figuras, está em `EvidenciasEtapas/Etapa7/Relatorio-Entrega7.pdf`.

Os dados das consultas vieram do simulador `publisher.js`, não do ESP32 físico.

| Arquivo em `EvidenciasEtapas/Etapa7/` | Conteúdo |
|---|---|
| `00-teste-api.txt` | Saída do teste automático |
| `01-health.txt` | Saúde da API |
| `02-estado-atual.txt` | Consulta do estado atual |
| `03-historico.txt` | Histórico por quantidade e por período |
| `04-presenca-online.txt` | Presença com o dispositivo publicando |
| `04-presenca-offline.txt` | Presença depois da queda (Last Will) |
| `05-erros.txt` | Respostas 400 e 404 |
| `06-redis-indisponivel.txt` | `docker stop` do Redis com a API rodando (503), retorno a 200 após `docker start` e novo comando executado, sem reiniciar a API nem o gateway |
| `07-log-api.txt` | Log da API durante as consultas |
| `08-comando-executado.txt` | `POST` para ligar e desligar, de `enviado` até `executado` |
| `08-estado-depois-do-comando.txt` | Estado da bomba depois dos comandos |
| `09-comando-erros.txt` | Erros de comando: 400, 404, 503 (gateway fora do ar) e 409 (dispositivo offline) |
| `10-gateway.txt` | Log do gateway recebendo os pedidos da API |
| `11-dispositivo.txt` | Log do dispositivo simulado |
| `12-redis-cli.txt` | Conferência direta no Redis |
| `print-01` a `print-18` | Prints gerados a partir dessas saídas |

Para repetir as consultas:

```bash
curl -i http://127.0.0.1:3000/api/health
curl -i http://127.0.0.1:3000/api/devices/irrigacao01/state
curl -i "http://127.0.0.1:3000/api/devices/irrigacao01/history?limit=3"
curl -i http://127.0.0.1:3000/api/devices/irrigacao01/presence
curl -i http://127.0.0.1:3000/api/devices/nao-existe/state
curl -i -X POST -H "Content-Type: application/json" -d '{"value":true}' http://127.0.0.1:3000/api/devices/irrigacao01/commands
```

## 8. Limitações

- Sem autenticação, por isso o acesso fica restrito à própria máquina por padrão. A API não deve ficar exposta à rede sem proteger a rota de comandos.
- Se o gateway cair com um comando pendente, o prazo se perde e o comando continua como `enviado`.
- Sem CORS: um sistema web servido de outra origem vai precisar disso. Servido pela própria API, não vai.
- Se o Redis travar sem fechar a conexão, a consulta fica aguardando, pois não há tempo limite por consulta.
