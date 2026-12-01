# Entrega 9: Integração final, segurança e testes

Esta entrega fecha a solução: todas as camadas (ESP32, Wi-Fi, broker MQTT, gateway, Redis, API e sistema web) funcionam juntas, com proteção das credenciais, controle de acesso às operações de controle, validação dos comandos e um plano de testes automatizado que derruba e recupera cada serviço.

## 1. Arquitetura final

```mermaid
flowchart LR
    subgraph Campo["Campo (rede Wi-Fi local)"]
        S["Sensor ultrassônico<br/>(nível da água)"] --> E["ESP32<br/>WifiMQQT.ino"]
        E --> B1["Bomba (LEDs verde/vermelho)"]
    end

    subgraph Servidor["Computador servidor"]
        BR["Broker MQTT (Aedes)<br/>:1883<br/>usuário/senha + ACL"]
        GW["Gateway Node.js<br/>validação + prazo de confirmação"]
        R[("Redis 7<br/>senha + appendonly<br/>só 127.0.0.1")]
        API["API Express<br/>:3000<br/>chave Bearer no controle"]
    end

    U["Navegador<br/>painel web"]

    E <-- "MQTT (Wi-Fi)<br/>telemetry / state / availability<br/>command" --> BR
    BR <-- "MQTT<br/>+/telemetry +/state +/availability<br/>{id}/command" --> GW
    GW -- "estado, histórico,<br/>presença, comandos" --> R
    API -- "consultas" --> R
    API -- "pub/sub gateway:commands" --> GW
    U -- "HTTP JSON<br/>GET consultas<br/>POST comandos (com chave)" --> API
```

Versão em texto:

```text
                     Wi-Fi                 MQTT (usuário/senha + ACL)
Sensor → ESP32  ─────────────▶  Broker MQTT (Aedes :1883)  ◀────────────▶  Gateway Node.js
           ▲                         │                                          │  ▲
           │ {id}/command            │                                          │  │ pub/sub
           └─────────────────────────┘                                          ▼  │ gateway:commands
                                                                         Redis (senha) ◀── API Express (:3000)
                                                                                              ▲
                                                                     Navegador (painel) ──HTTP─┘
                                                                     GET: consultas | POST: comandos com chave
```

### Fluxos

| Fluxo | Caminho |
|---|---|
| Telemetria | Sensor → ESP32 → `irrigacao01/telemetry` → broker → gateway (valida) → Redis (`state`, `history`, `presence`) → API → painel |
| Comando | Painel (com chave) → `POST /commands` → API (valida, registra `enviado`) → Redis pub/sub → gateway → `irrigacao01/command` → ESP32 |
| Confirmação | ESP32 aciona a bomba → `irrigacao01/state` (mesmo `requestId`) → gateway → Redis (`executado`, `actuatorState`) → API → painel |
| Presença | ESP32 publica `online` ao conectar; o broker publica `offline` (Last Will) se a conexão cair; o heartbeat de 30 s no Redis cobre quedas sem Last Will |

### Componentes e portas

| Componente | Arquivo | Porta | Acesso |
|---|---|---|---|
| Firmware | `WifiMQQT/WifiMQQT.ino` | — | conecta no broker pela rede Wi-Fi |
| Broker MQTT | `broker-mqtt/broker.js` | 1883 | rede local, com usuário e senha |
| Gateway | `broker-mqtt/gateway.js` | — | cliente do broker e do Redis |
| Redis | `broker-mqtt/docker-compose.yml` | 6379 | somente `127.0.0.1`, com senha |
| API + painel | `broker-mqtt/api.js`, `broker-mqtt/web/` | 3000 | `127.0.0.1` por padrão (`API_HOST`) |

## 2. Segurança aplicada

### 2.1 Proteção das credenciais

| Onde | Antes | Agora |
|---|---|---|
| ESP32 (`WifiMQQT.ino`, `testaresp/*.ino`) | SSID, senha do Wi-Fi e IP do broker escritos no código | `secrets.h` (fora do Git) com modelo `secrets.example.h` |
| Broker, gateway, API, testes | valores fixos no código ou sem senha | arquivo `broker-mqtt/.env` (fora do Git) com modelo `.env.example`, carregado por `config.js` |
| Redis | sem senha, porta aberta em todas as interfaces | `requirepass` vindo do `.env` e porta presa a `127.0.0.1` |
| Logs | URL do Redis impressa como estava | senha mascarada (`redis://:***@127.0.0.1:6379`) |

- `config.js` lê o `.env` sem sobrescrever variáveis já definidas no terminal. Se faltar um segredo obrigatório, o programa **não sobe** e diz qual variável falta.
- O `.gitignore` cobre `.env`, `.env.*` (exceto `.env.example`) e `secrets.h`.
- **Atenção:** as credenciais do Wi-Fi que estavam nos `.ino` continuam no histórico do Git dos commits anteriores. A medida correta é **trocar a senha do ponto de acesso** (e não reutilizá-la). Os segredos do broker, do Redis e da API foram criados agora e nunca foram versionados.

### 2.2 Autenticação e autorização no broker MQTT

Todo cliente MQTT precisa de usuário e senha. A comparação é feita pelo hash SHA-256 com `timingSafeEqual`, em tempo constante. Depois da conexão, cada cliente só usa os tópicos do seu papel (ACL):

| Papel | Usuário | Pode publicar | Pode assinar |
|---|---|---|---|
| Gateway | `MQTT_GATEWAY_USERNAME` | `{id}/command` | `+/telemetry`, `+/state`, `+/availability` |
| Dispositivo | o próprio `deviceId` | `{deviceId}/telemetry`, `/state`, `/availability` (inclusive o Last Will) | `{deviceId}/command` |

Consequências:
- um dispositivo não lê os dados de outro nem forja telemetria em nome dele;
- **só o gateway publica comandos**, então todo acionamento da bomba passa pelo registro e pelo prazo de confirmação no Redis;
- uma publicação negada derruba a conexão do cliente, e uma assinatura negada recebe SUBACK 128;
- tentativas recusadas aparecem no log do broker com `[AUTH]` e `[ACL]`.

### 2.3 Restrição de acesso às operações de controle (API)

- `POST /api/devices/{id}/commands` exige `Authorization: Bearer <API_TOKEN>` (mínimo de 16 caracteres). Sem a chave, a resposta é **401 `NAO_AUTORIZADO`** com `WWW-Authenticate: Bearer`.
- A chave é conferida **antes** de qualquer consulta ao Redis, então quem não tem a chave não descobre nem se o dispositivo existe.
- As consultas (`GET`) continuam abertas, porque são somente leitura. A API só escuta em `127.0.0.1` por padrão.
- No painel, a chave é digitada no campo **"Chave de acesso"** do cartão da bomba e fica só no `sessionStorage` da aba. Ela não está no código do painel e some ao fechar o navegador.
- Cabeçalhos de proteção em todas as respostas: `Content-Security-Policy: default-src 'self'`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` e `Referrer-Policy: no-referrer`.

### 2.4 Validação dos comandos

A validação é feita em camadas, e cada camada recusa o que não reconhece:

| Camada | Regras |
|---|---|
| API | corpo JSON de no máximo 1 KB, com **apenas** o campo `value` booleano (`target`/`action` extras → 400); `deviceId` só com `[A-Za-z0-9_.-]{1,64}` (sem `/`, `+`, `#`); dispositivo precisa estar online (409); intervalo mínimo de `COMMAND_MIN_INTERVAL_MS` entre comandos (429 `COMANDOS_FREQUENTES`) |
| Gateway | confere de novo `deviceId`, `requestId`, `action = set`, `target = bomba`, `value` booleano e exatamente 4 campos antes de publicar; telemetria inválida vai para `logs/mensagens-invalidas.log` |
| Broker | ACL: só o gateway publica em `{id}/command` |
| ESP32 | JSON válido, `action = "set"`, `target = "bomba"`, `value` booleano e `requestId` de 1 a 64 caracteres; qualquer outra coisa é rejeitada sem acionar a bomba |

## 3. Tratamento de falhas e recuperação

| Falha | Comportamento | Recuperação |
|---|---|---|
| ESP32 perde o Wi-Fi | o broker publica o Last Will `offline`; API e painel mostram offline e bloqueiam comandos (409); o último estado confirmado da bomba é mantido | o firmware tenta o Wi-Fi a cada 10 s e o MQTT a cada 5 s; ao voltar, publica `online` e o estado atual |
| ESP32 não confirma | o comando fica `sem_confirmacao` após `COMMAND_TIMEOUT_MS`, e o `actuatorState` não muda | o próximo comando segue normalmente |
| Broker cai | o gateway continua rodando e tentando reconectar a cada 2 s; sem contato, o heartbeat expira e o dispositivo aparece offline; as consultas continuam funcionando | gateway e ESP32 reconectam sozinhos e reassinam os tópicos |
| Gateway cai | a API responde 503 `GATEWAY_INDISPONIVEL` ao comando (ninguém assina o canal) | ao reiniciar, recebe o `online` retido e volta a gravar |
| Redis cai | API responde 503 `REDIS_INDISPONIVEL` na hora, sem travar; o gateway registra a falha em `logs/falhas-redis.log` | reconexão automática (espera crescente até 5 s), e o `appendonly` preserva o histórico |
| API cai | o painel mostra "API indisponível" e mantém os últimos dados na tela | o gateway continua gravando no Redis, e nada se perde |

## 4. Plano de testes executado

### 4.1 Teste automatizado de integração

`broker-mqtt/teste-integracao.js` sobe um **ambiente isolado**: um Redis em container próprio na porta 16390, o broker na 18830 e a API na 13000, com senhas geradas a cada execução. Ele não usa o `.env` nem os dados de desenvolvimento. Inicia broker, gateway e API como processos e simula o ESP32 com o mesmo comportamento do firmware (usuário = `deviceId`, Last Will, telemetria a cada 1 s, confirmação com o mesmo `requestId`).

```bash
cd broker-mqtt
npm run teste-integracao     # requer Docker em execução
```

**Resultado: 68/68 verificações aprovadas** (`EvidenciasEtapas/Etapa9/00-teste-integracao.txt`).

| ID | Cenário | Resultado esperado | Resultado |
|---|---|---|---|
| T01 | Telemetria ponta a ponta | estado atual, histórico (limit e período) e presença na API, com atraso menor que 3 s | 5/5 OK |
| T02 | Controle remoto com confirmação | 202 → ESP32 recebe com o mesmo `requestId` → `executado` → `actuatorState` atualizado (ligar e desligar) | 6/6 OK |
| S01 | Autenticação e ACL no broker | anônimo, senha errada e "gateway falso" recusados; assinatura `+/telemetry` negada; comando, telemetria forjada e publicação no próprio `/command` bloqueados | 7/7 OK |
| S02 | Acesso ao controle na API | 401 sem chave ou com chave errada, 401 antes do 404, nenhum comando chega ao ESP32, consultas abertas, cabeçalhos de segurança | 6/6 OK |
| S03 | Validação dos comandos | 400 para texto, número, campos extras, corpo vazio, lista, JSON malformado, corpo maior que 1 KB e `deviceId` com `/`; 429 em rajada; telemetria inválida descartada pelo gateway | 12/12 OK |
| F01 | ESP32 perde a conexão | Last Will → offline, comando 409, estado preservado, reconexão automática, telemetria e comando voltam | 6/6 OK |
| F02 | ESP32 não confirma | `sem_confirmacao` em 3 s, `actuatorState` inalterado | 2/2 OK |
| F03 | Broker cai e volta | gateway segue no ar, heartbeat expira → offline, 409, consultas ok; gateway e ESP32 reconectam sozinhos, telemetria e comando voltam | 7/7 OK |
| F04 | Gateway cai e volta | 503 `GATEWAY_INDISPONIVEL`, bomba inalterada; ao voltar, grava e executa comandos | 5/5 OK |
| F05 | Redis cai e volta | 503 em health, consultas e comandos; serviços seguem no ar; volta sozinho, histórico preservado, comando executado | 8/8 OK |
| F06 | API cai e volta | painel sem conexão, telemetria continua sendo gravada, comando executado ao voltar | 3/3 OK |
| T03 | Sistema após todas as falhas | API, Redis e dispositivo online, bomba no estado confirmado | 1/1 OK |

A tabela com cada verificação e o detalhe medido (latências, sequences, códigos HTTP) está em `EvidenciasEtapas/Etapa9/04-resumo.md`.

### 4.2 Regressão dos testes das entregas anteriores

Executados com o broker autenticado e o Redis com senha:

| Teste | Resultado |
|---|---|
| `npm run teste` (MQTT → Redis, Entrega 5) | todas as verificações OK |
| `npm run teste-comandos` (comando → confirmação, Entrega 6) | todas as verificações OK |
| `npm run teste-api` (API, Entrega 7) | todas as verificações OK |

O `teste-api.js` passou a enviar a chave da API e a respeitar o intervalo mínimo entre comandos.

### 4.3 Testes manuais com o ESP32 real

Estes testes dependem do hardware e são feitos na demonstração, com o monitor serial aberto (115200):

| Teste | Procedimento | Resultado esperado |
|---|---|---|
| M1. Conexão autenticada | Ligar o ESP32 com o `secrets.h` correto | Serial: `Conectando ao MQTT... conectado!`; broker: `Cliente conectado: irrigacao01 (dispositivo irrigacao01)` |
| M2. Senha MQTT errada | Gravar com `MQTT_DEVICE_PASSWORD` diferente | Serial: `falhou. mqttClient.state() = 4` e `Broker recusou as credenciais`; broker: `[AUTH] Recusado` |
| M3. Perda do Wi-Fi | Desligar o roteador/hotspot por cerca de 30 s e religar | Painel mostra offline em poucos segundos (Last Will) e bloqueia os botões; serial mostra `Wi-Fi desconectado. Tentando reconectar...`; ao religar, volta online sozinho |
| M4. Comando pelo painel | Informar a chave e clicar em Ligar e Desligar | LEDs mudam, serial mostra `COMANDO MQTT RECEBIDO` e o painel só muda após a confirmação |
| M5. Painel sem chave | Apagar a chave e clicar em Ligar | Mensagem "Chave de acesso inválida", bomba não muda |
| M6. Broker reiniciado | Parar e iniciar `npm run broker` | ESP32 reconecta em até 5 s e o painel volta a online |

## 5. Como executar a solução completa

```bash
cd broker-mqtt
npm install
cp .env.example .env          # e troque os valores (veja o comando no próprio arquivo)
docker compose up -d          # Redis com a senha do .env
npm run broker                # terminal 1
npm run gateway               # terminal 2
npm run api                   # terminal 3
```

No ESP32: copie `WifiMQQT/secrets.example.h` para `WifiMQQT/secrets.h`, preencha o Wi-Fi, o IP do computador do broker e o mesmo `MQTT_DEVICE_PASSWORD` do `.env`, e grave o firmware. Sem a placa, use `npm run publisher`, que lê as mesmas credenciais do `.env`.

Abra **http://127.0.0.1:3000/**, informe a chave (`API_TOKEN` do `.env`) no campo "Chave de acesso" e use os botões.

> Se o Redis já existia sem senha, `docker compose up -d` recria o container com a senha e mantém os dados (volume `redis-data`).

## 6. Roteiro da demonstração

1. Mostrar a arquitetura (seção 1) e os terminais: broker, gateway e API.
2. Ligar o ESP32 e mostrar a conexão autenticada no log do broker.
3. Abrir o painel: leitura atual, gráfico do histórico e presença online.
4. Movimentar um objeto na frente do sensor e ver a leitura mudar no painel.
5. Tentar ligar a bomba sem a chave (recusado). Informar a chave e ligar: LED verde acende e o painel mostra "Confirmado pelo ESP32".
6. Desligar o hotspot (M3): painel offline e botões bloqueados. Religar: volta sozinho.
7. Parar o Redis (`docker stop redis-hidroponia`): painel mostra dados indisponíveis. `docker start redis-hidroponia`: volta sozinho, com o histórico preservado.
8. Rodar `npm run teste-integracao` e mostrar o resumo 68/68.

## 7. Evidências

| Arquivo | Conteúdo |
|---|---|
| `EvidenciasEtapas/Etapa9/00-teste-integracao.txt` | Saída completa do teste de integração, com horários |
| `EvidenciasEtapas/Etapa9/01-broker.txt` | Log do broker: conexões, `[AUTH]` recusados e `[ACL]` negados, quedas e reinícios |
| `EvidenciasEtapas/Etapa9/02-gateway.txt` | Log do gateway: telemetria, mensagens inválidas, comandos, reconexão ao broker e ao Redis |
| `EvidenciasEtapas/Etapa9/03-api.txt` | Log da API: requisições, 401/400/409/429/503 |
| `EvidenciasEtapas/Etapa9/04-resumo.md` | Tabela de todas as verificações com o detalhe medido |
| `EvidenciasEtapas/Etapa9/logs/` | Logs do gateway: mensagens válidas, inválidas e falhas do Redis |


