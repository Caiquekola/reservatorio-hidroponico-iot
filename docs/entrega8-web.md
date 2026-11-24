# Entrega 8: Sistema web de monitoramento e controle

Nesta entrega foi criado o **painel web** da solução. Ele consome a API da Entrega 7 e permite:

- ver o **estado atual** do sensor de nível;
- ver o **histórico** de telemetria em gráfico e tabela;
- ver a **presença** do dispositivo (online/offline) e o **último contato**;
- **ligar e desligar a bomba** remotamente, com a interface atualizada só depois da **confirmação do ESP32**.

## 1. Arquivos

| Arquivo | Função |
|---|---|
| `broker-mqtt/web/index.html` | Estrutura da página |
| `broker-mqtt/web/styles.css` | Estilos (tema claro e escuro, layout responsivo) |
| `broker-mqtt/web/app.js` | Consulta a API, desenha o gráfico e envia comandos |
| `broker-mqtt/api.js` | Passa a servir a pasta `web/` em `/` e ganhou `GET /commands` |

O frontend é HTML, CSS e JavaScript puros, sem bibliotecas nem CDN: funciona sem internet, só com a rede local.

## 2. Arquitetura

```text
Navegador ──HTTP──▶ API (Express) ──▶ Redis ◀── Gateway ◀── Broker MQTT ◀── ESP32
```

A própria API entrega os arquivos do painel. Assim, painel e API ficam na mesma origem (`http://127.0.0.1:3000`) e não é preciso configurar CORS.

### Fluxo de um comando

```text
1. Usuário clica em "Ligar"
2. Painel  → POST /api/devices/irrigacao01/commands  {"value": true}
3. API     → grava o comando (status "enviado") e pede o envio ao gateway (Redis pub/sub)
4. Gateway → publica em irrigacao01/command (MQTT)
5. ESP32   → aciona a bomba e publica em irrigacao01/state com o mesmo requestId
6. Gateway → marca o comando como "executado" e grava actuatorState no Redis
7. Painel  → consulta GET .../commands/{requestId} a cada 0,5 s até um status final
8. Painel  → recarrega o estado, mostra a bomba "Ligada" e só então libera os botões
```

O cartão da bomba mostra sempre o `actuatorState`, ou seja, o **estado confirmado** pelo dispositivo. O valor apenas pedido aparece separado, em "Último pedido". Se o ESP32 não responder em 10 s, o gateway marca `sem_confirmacao` e o painel avisa que manteve o último estado confirmado. A bomba pode ter sido acionada mesmo assim: o painel só saberá quando o ESP32 se reconectar e publicar o estado.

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

Abra **http://127.0.0.1:3000/** no navegador.

Para outro dispositivo, use `?device=<id>` na URL, por exemplo `http://127.0.0.1:3000/?device=irrigacao02`.

Para abrir o painel pelo celular na mesma rede, suba a API com `API_HOST=0.0.0.0` e acesse `http://IP_DO_COMPUTADOR:3000/`. A API ainda não tem autenticação, então faça isso apenas em rede confiável.

## 4. Telas e comportamento

| Área | O que mostra | Origem |
|---|---|---|
| Indicador da API | Conectada / indisponível | resposta das requisições |
| Presença | Online/Offline, último contato, há quanto tempo, último tópico, horário da queda | `GET /presence` |
| Sensor de nível | Distância (cm), validade da leitura, sequência, RSSI, horário | `GET /state` |
| Bomba | Estado confirmado, último pedido, situação do comando, horário da confirmação | `GET /state` |
| Histórico | Gráfico (20 a 300 leituras) e tabela | `GET /history?limit=N` |
| Comandos recentes | Últimos 10 comandos com status e latência | `GET /commands?limit=10` |

O painel se atualiza sozinho a cada **2 s**.

### Situações tratadas

| Situação | Comportamento do painel |
|---|---|
| Dispositivo online | Botões liberados; o botão do estado atual fica desabilitado |
| Comando aguardando confirmação | Botões bloqueados e mensagem "Aguardando confirmação do ESP32…" |
| Comando executado | Mensagem com a latência e bomba atualizada |
| Comando sem confirmação | Mensagem de erro; o painel mantém o último estado confirmado |
| Comando divergente | Mensagem de erro; a bomba mostra o estado informado pelo dispositivo |
| Dispositivo offline | Selo "Offline", botões bloqueados, aviso de que leitura e bomba são os últimos valores conhecidos |
| Parou de comunicar sem Last Will | Mostra offline quando o heartbeat expira (30 s) |
| Leitura inválida do sensor | Valor "—", aviso no cartão, ponto vermelho no gráfico |
| Redis fora do ar | Faixa de erro "Banco de dados (Redis) indisponível", presença "Desconhecida", comandos bloqueados; volta sozinho |
| API fora do ar | Indicador vermelho, faixa de erro, presença "Desconhecida", comandos bloqueados; volta sozinho |
| Gateway reiniciado com o dispositivo desligado | Continua "Offline" (mensagens retidas não contam como contato) |
| Gateway fora do ar | Comando recusado com "Gateway indisponível" |
| Dispositivo sem dados | Aviso para ligar o ESP32 ou o simulador |

### Gráfico

O eixo horizontal segue a **ordem das leituras**, não o tempo corrido. O Redis guarda leituras de dias diferentes e, numa escala de tempo, os intervalos longos achatariam o gráfico. Intervalos de mais de 1 minuto sem leitura aparecem como uma linha tracejada, e a linha da distância é interrompida neles. As faixas verdes indicam leituras feitas com a bomba ligada. Ao passar o mouse sobre um ponto, aparecem horário, valor e estado da bomba.

## 5. Mudanças na API

- `express.static` serve a pasta `web/` em `/`. As rotas `/api/...` continuam iguais, e rotas inexistentes seguem respondendo 404 em JSON.
- Nova rota `GET /api/devices/:deviceId/commands?limit=N` (padrão 10, máximo 50): últimos comandos, do mais recente para o mais antigo.

```json
{
  "data": {
    "deviceId": "irrigacao01",
    "count": 1,
    "items": [
      {
        "requestId": "cmd-1794956395161-6a14",
        "value": true,
        "status": "executado",
        "sentAt": "2026-11-17T22:59:55.161Z",
        "confirmedState": true,
        "confirmedAt": "2026-11-17T22:59:56.189Z",
        "latencyMs": 1028
      }
    ]
  }
}
```

(exemplo resumido)

### Correção no gateway e no Redis

O tópico `state` é retido, então o broker o reentrega quando o gateway reinicia. Essa reentrega renovava o heartbeat, e o painel mostrava "Online" e liberava os botões por até 30 s para um dispositivo **desligado**. Agora, em `salvarEstadoAtuador`, uma mensagem retida atualiza o estado da bomba, mas não conta como contato nem muda o horário de uma confirmação já conhecida.

## 6. Evidências

Ficam em `EvidenciasEtapas/Etapa8/`:

| Arquivo | Conteúdo |
|---|---|
| `print-01-painel-online.png` | Painel com o dispositivo online, bomba ligada confirmada, histórico e comandos |
| `print-02-painel-offline.png` | Dispositivo offline após o Last Will: comandos bloqueados e avisos |
| `print-03-monitoramento-bomba-desligada.png` | Monitoramento com a bomba desligada |
| `print-04-ligar-aguardando-confirmacao.png` | Ligar: comando enviado, bomba ainda "Desligada" e botões bloqueados |
| `print-05-ligar-confirmado.png` | Ligar: confirmado pelo dispositivo, bomba "Ligada" |
| `print-06-desligar-aguardando-confirmacao.png` | Desligar: aguardando, bomba ainda "Ligada" |
| `print-07-desligar-confirmado.png` | Desligar: confirmado, bomba "Desligada" |
| `print-08-sem-confirmacao-offline.png` | Dispositivo cai antes de confirmar: aviso, e a bomba não muda |
| `print-09-gateway-fora-do-ar.png` | Comando recusado com o gateway fora do ar |
| `print-10-redis-fora-do-ar.png` | Redis parado: faixa de erro e presença desconhecida |
| `print-11-api-fora-do-ar.png` | API parada: indicador vermelho e comandos bloqueados |
| `print-12-celular.png` | Painel em tela de celular (390 px) |
| `print-13-tabela-e-comandos.png` | Tabela do histórico e comandos recentes |
| `print-14` a `print-18` | Terminais do gateway, do dispositivo, do Redis e da API durante os testes |
| `print-19` e `print-20` | Resultado do teste do painel e dos testes anteriores |
| `Relatorio-Entrega8.pdf` | Relatório da entrega, com as figuras |
| `00-teste-painel.txt` | Roteiro executado no painel e o resultado de cada verificação |
| `01-gateway.txt` | Log do gateway: pedido da API, publicação MQTT e confirmação |
| `02-dispositivo.txt` | Log do dispositivo simulado recebendo e confirmando os comandos |
| `03-api.txt` | Log das requisições do painel |
| `04-redis-cli.txt` | Consulta ao Redis depois do comando de desligar |
| `05-teste-*.txt` | Saídas dos testes das entregas anteriores |

Os prints 03 a 13 e os logs vêm de uma única execução, com um Chrome automatizado clicando nos botões do painel e conferindo o que aparece na tela: **25 verificações, 25 aprovadas**. Os testes das entregas anteriores foram repetidos e passaram: `teste` (7), `teste-comandos` (10) e `teste-api` (42).

O dispositivo usado foi o **simulador** (`publisher.js`), que segue a mesma lógica de comando e confirmação do `WifiMQQT.ino`. Nas etapas 2 a 4 o acionamento foi atrasado para 2,5 s (`ACTUATOR_DELAY_MS`), para dar tempo de registrar a espera. Falta acrescentar a evidência com o **ESP32 físico** e os LEDs mudando ao clicar em Ligar/Desligar.

## 7. Limitações

- sem autenticação (a API escuta só em `127.0.0.1` por padrão);
- atualização por consulta periódica (polling a cada 2 s), não por WebSocket/SSE;
- nível mostrado como distância em cm, sem conversão para percentual.
