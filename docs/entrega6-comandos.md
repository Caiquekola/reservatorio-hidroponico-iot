# Entrega 6: Comunicação bidirecional e confirmação de comandos

Nesta entrega o gateway Node.js passa a **enviar comandos** ao ESP32 pelo MQTT e a **acompanhar a confirmação** de cada um no Redis. O estado da bomba gravado no Redis só muda quando o dispositivo confirma que acionou o atuador, o que separa um comando **apenas enviado** de um comando **efetivamente executado**.

## 1. Fluxo

```text
gateway.js ──(1) {id}/command──▶ broker ──▶ ESP32
   │                                          │ (2) aciona a bomba (LEDs)
   │                                          │ (3) publica confirmação
gateway.js ◀──(4) {id}/state ──── broker ◀────┘
   │
   └─(5) Redis: comando "executado" + actuatorState confirmado
```

1. O operador digita `on` ou `off` no terminal do gateway. O gateway grava o comando no Redis como `enviado` e publica em `irrigacao01/command` (QoS 1).
2. O ESP32 (`WifiMQQT.ino`, função `onMqttMessage`) valida `action`, `target` e `value`, e aciona os LEDs.
3. Depois do `digitalWrite`, o ESP32 publica em `irrigacao01/state` (retido) o estado real da bomba com o **mesmo `requestId`**.
4. O gateway recebe a confirmação e procura o comando pelo `requestId`.
5. O comando passa para `executado` e `actuatorState` recebe o estado confirmado. Se nada chegar no prazo (`COMMAND_TIMEOUT_MS`, padrão 10 s), o comando fica `sem_confirmacao` e `actuatorState` **não muda**.

## 2. Mensagens

Comando (gateway → ESP32), tópico `irrigacao01/command`:

```json
{ "action": "set", "target": "bomba", "value": true, "requestId": "cmd-1793328130117" }
```

Confirmação (ESP32 → gateway), tópico `irrigacao01/state`:

```json
{ "deviceId": "irrigacao01", "actuator": "bomba_simulada", "state": true, "requestId": "cmd-1793328130117" }
```

O gateway agora exige `requestId` na confirmação. O ESP32 rejeita comandos sem `value` booleano. Antes, um comando sem `value` desligava a bomba.

## 3. Modelo no Redis

| Chave | Tipo | Conteúdo |
|---|---|---|
| `device:{id}:command:{requestId}` | HASH | Ciclo de vida do comando: `value`, `status`, `sentAt`, `confirmedState`, `confirmedAt`, `latencyMs`, `timeoutAt` |
| `device:{id}:commands` | SORTED SET | Índice de `requestId` por horário de envio (mantém os 200 últimos, `COMMANDS_MAX`) |
| `device:{id}:state` | HASH | Ganha os campos do comando (abaixo) |

Campos do atuador em `device:{id}:state`:

| Campo | Quem grava | Significado |
|---|---|---|
| `actuatorState` | **somente o dispositivo** (`state` e `telemetry`) | Estado **confirmado** da bomba |
| `desiredState` | gateway, ao enviar | Estado **pedido** no último comando |
| `commandStatus` | gateway | `enviado`, `executado`, `divergente` ou `sem_confirmacao` |
| `pendingRequestId` | gateway | Comando aguardando confirmação (removido ao confirmar) |
| `lastConfirmedRequestId` | gateway, ao confirmar | Último comando confirmado |

Status de um comando:

| Status | Quando |
|---|---|
| `enviado` | Publicado pelo gateway, sem confirmação ainda |
| `executado` | ESP32 confirmou com o mesmo `requestId` e o estado pedido |
| `divergente` | ESP32 confirmou o `requestId`, mas com outro estado |
| `sem_confirmacao` | Prazo esgotado sem confirmação. Uma confirmação atrasada ainda muda para `executado` |

Confirmações retidas que voltam quando o gateway reinicia não reprocessam o comando (`jaConfirmado`). A confirmação `startup`, publicada pelo ESP32 ao conectar, atualiza `actuatorState` sem casar com nenhum comando.

## 4. Arquivos alterados

| Arquivo | Mudança |
|---|---|
| `broker-mqtt/gateway.js` | Comandos `on`/`off`/`estado` pelo terminal, publicação em `{id}/command`, prazo de confirmação e correlação por `requestId` |
| `broker-mqtt/redis-store.js` | `registrarComandoEnviado`, `salvarEstadoAtuador` (com correlação), `marcarSemConfirmacao`, `consultarComando(s)` |
| `broker-mqtt/publisher.js` | Dispositivo simulado passa a assinar `{id}/command`, acionar a bomba e confirmar (mesma lógica do firmware) |
| `broker-mqtt/consulta.js` | Nova consulta `comandos` |
| `broker-mqtt/teste-comandos.js` | Teste ponta a ponta com 10 verificações |
| `WifiMQQT/WifiMQQT.ino` | Valida `value` booleano antes de acionar e registra o `requestId` no serial |

## 5. Como executar

Em `broker-mqtt`, com o Redis no ar (`docker compose up -d`):

```bash
npm run broker
```

```bash
npm run gateway
```

Ligue o ESP32 (ou rode `npm run publisher`). No terminal do gateway, digite `on`, `off` ou `estado`. Para conferir:

```bash
npm run consulta -- irrigacao01 comandos 5
```

Teste automático (precisa só do broker e do Redis, e não pode haver outro gateway rodando):

```bash
npm run teste-comandos
```

## 6. Evidências (`EvidenciasEtapas/Etapa6/`)

| Arquivo | Conteúdo |
|---|---|
| `01-teste-comandos.txt` | Saída do teste: Redis antes e depois de cada confirmação, 10/10 verificações |
| `02-gateway.txt` | Terminal do gateway: comando publicado, confirmação, latência e prazo esgotado |
| `03-dispositivo-simulado.txt` | Dispositivo recebendo o comando, acionando e confirmando |
| `04-broker.txt` | Broker: `command` saindo do gateway e `state` saindo do dispositivo |
| `05-redis-cli.txt` | Chaves de comando e estado lidas direto no `redis-cli` |
| `06-consulta-comandos.txt`, `07-consulta-estado.txt` | Saída do `consulta.js` |
| `print-01` a `print-09` (`.png`) | Prints das saídas acima |
| `Relatorio-Entrega6.pdf` | Relatório da entrega com os prints |

> As evidências foram geradas com o dispositivo simulado (`publisher.js`), que reproduz a lógica do `onMqttMessage` do firmware. O simulador espera 1 s antes de confirmar (`ACTUATOR_DELAY_MS`), para que o estado `enviado` apareça no Redis. Com o ESP32 físico, a confirmação chega em poucos milissegundos.
