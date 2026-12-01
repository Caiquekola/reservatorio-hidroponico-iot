# Resultado do teste de integração

Executado em 2026-12-01T20:41:55.306Z: 68/68 verificações aprovadas.

| Cenário | Verificação | Resultado | Detalhe |
|---|---|---|---|
| T01 | Estado atual disponível na API com a última telemetria | OK | sequence=3 value=42.1 cm, em 3201 ms |
| T01 | Leitura recente (atualizada há menos de 3 s) | OK | 207 ms |
| T01 | Histórico consultável, do mais recente ao mais antigo | OK | sequences 3, 2, 1 (total 3) |
| T01 | Histórico por período (from/to) | OK | 3 leituras no último minuto |
| T01 | Presença online com último contato | OK | status=online, lastSeen=2026-12-01T20:41:22.814Z |
| T02 | POST ligar com chave: 202 Accepted e status inicial 'enviado' | OK | HTTP 202, requestId cmd-1796157683070-23d4 |
| T02 | ESP32 recebeu {action:set, target:bomba, value:true} com o mesmo requestId | OK | {"action":"set","target":"bomba","value":true,"requestId":"cmd-1796157683070-23d4"} |
| T02 | Comando confirmado pelo ESP32: status 'executado' | OK | latência 13 ms |
| T02 | Estado atual mostra a bomba ligada (actuatorState confirmado) | OK | actuatorState=true, commandStatus=executado |
| T02 | Desligar: confirmado e estado volta a false | OK | latência 9 ms |
| T02 | Histórico de comandos consultável | OK | off:executado, on:executado |
| S01 | Conexão sem usuário e senha é recusada | OK | Connection refused: Bad username or password |
| S01 | Dispositivo com senha errada é recusado | OK | Connection refused: Bad username or password |
| S01 | Usuário 'gateway' com a senha dos dispositivos é recusado | OK | Connection refused: Bad username or password |
| S01 | Dispositivo não pode assinar a telemetria de todos (+/telemetry) | OK | SUBACK qos=128 |
| S01 | Dispositivo não pode publicar comando para outro (conexão encerrada) | OK | conexão encerrada=true, comandos recebidos pelo ESP32: 0 |
| S01 | Telemetria forjada em nome de outro dispositivo é bloqueada | OK | conexão encerrada=true, sequence antes=5 |
| S01 | Dispositivo não pode publicar nem no próprio tópico de comando (só o gateway) | OK | conexão encerrada=true |
| S02 | POST /commands sem chave: 401 NAO_AUTORIZADO | OK | HTTP 401 NAO_AUTORIZADO |
| S02 | POST /commands com chave errada: 401 | OK | HTTP 401 NAO_AUTORIZADO |
| S02 | Sem chave, nem a existência do dispositivo é revelada (401 antes do 404) | OK | HTTP 401 |
| S02 | ESP32 não recebeu nenhum comando das tentativas sem chave | OK | bomba=false |
| S02 | Consultas continuam sem chave (somente leitura) | OK | GET state -> HTTP 200 |
| S02 | Painel servido com cabeçalhos de segurança (CSP, nosniff, frame DENY) | OK | default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none' |
| S03 | Rejeita value como texto: 400 | OK | HTTP 400 PARAMETRO_INVALIDO |
| S03 | Rejeita value numérico: 400 | OK | HTTP 400 PARAMETRO_INVALIDO |
| S03 | Rejeita campo extra (tentar outro alvo): 400 | OK | HTTP 400 PARAMETRO_INVALIDO |
| S03 | Rejeita campo extra (action): 400 | OK | HTTP 400 PARAMETRO_INVALIDO |
| S03 | Rejeita corpo vazio: 400 | OK | HTTP 400 PARAMETRO_INVALIDO |
| S03 | Rejeita lista em vez de objeto: 400 | OK | HTTP 400 PARAMETRO_INVALIDO |
| S03 | Rejeita JSON malformado: 400 | OK | HTTP 400 |
| S03 | Rejeita corpo acima de 1 KB: 400 | OK | HTTP 400 |
| S03 | Rejeita deviceId com '/' (injeção de tópico): 400 | OK | HTTP 400 PARAMETRO_INVALIDO |
| S03 | Nenhum comando inválido chegou ao ESP32 | OK | comandos recebidos no total: 2 |
| S03 | Comandos em rajada: o segundo recebe 429 COMANDOS_FREQUENTES | OK | 1º HTTP 202, 2º HTTP 429 (Retry-After 1) |
| S03 | Gateway descarta telemetria inválida (JSON, tipo, deviceId divergente) | OK | 3 rejeitadas, registradas em logs/mensagens-invalidas.log do gateway |
| F01 | Last Will marca o dispositivo como offline | OK | em 272 ms, offlineAt=2026-12-01T20:41:26.836Z |
| F01 | Comando para dispositivo offline: 409 DISPOSITIVO_OFFLINE | OK | HTTP 409 |
| F01 | Último estado confirmado da bomba é preservado | OK | actuatorState=true |
| F01 | ESP32 reconecta sozinho e volta a ficar online | OK | em 266 ms (conexões: 2) |
| F01 | Telemetria volta a chegar | OK | sequence 6 -> 7 |
| F01 | Comando executado após a reconexão | OK | latência 10 ms |
| F02 | Sem confirmação em 3 s: status 'sem_confirmacao' | OK | após 3175 ms |
| F02 | actuatorState NÃO muda sem a confirmação | OK | bomba continua desligada no estado confirmado |
| F03 | Gateway continua em execução sem o broker | OK | processo ativo, tentando reconectar |
| F03 | Sem contato por 5 s, o dispositivo aparece offline (heartbeat expira) | OK | reportedStatus=online, status=offline |
| F03 | Comando é bloqueado enquanto não há comunicação (409) | OK | HTTP 409 |
| F03 | Consultas continuam funcionando (dados no Redis) | OK | HTTP 200 |
| F03 | Gateway e ESP32 reconectam sozinhos e o dispositivo volta a online | OK | em 2379 ms após o broker voltar |
| F03 | Telemetria volta a ser gravada | OK | sequence 11 -> 13 |
| F03 | Comando executado após a volta do broker | OK | latência 7 ms |
| F04 | Comando com o gateway fora: 503 GATEWAY_INDISPONIVEL | OK | HTTP 503 GATEWAY_INDISPONIVEL |
| F04 | ESP32 não recebeu comando e a bomba continua como estava | OK | bomba=true |
| F04 | Gateway reiniciado volta a gravar a telemetria | OK | sequence 13 -> 18 (leituras durante a queda não são gravadas) |
| F04 | Dispositivo segue online após o gateway voltar | OK |  |
| F04 | Comando executado após a volta do gateway | OK | latência 9 ms |
| F05 | API detecta a queda: /api/health 503 REDIS_INDISPONIVEL | OK | em 3 ms |
| F05 | Consultas respondem 503 em JSON (sem travar) | OK | HTTP 503 |
| F05 | Comandos respondem 503 (nada é enviado sem registro) | OK | HTTP 503 REDIS_INDISPONIVEL |
| F05 | Gateway e API continuam em execução e registram a falha | OK | ver gateway.txt e logs/falhas-redis.log |
| F05 | API volta sozinha: /api/health 200 | OK | em 2105 ms |
| F05 | Gateway volta a gravar telemetria | OK | sequence 18 -> 24 |
| F05 | Histórico anterior preservado (appendonly) | OK | 13 leituras antes, 14 depois |
| F05 | Comando executado após a volta do Redis | OK | latência 8 ms |
| F06 | Sem a API, o painel não conecta (o painel mostra 'API indisponível') | OK | ECONNREFUSED |
| F06 | Telemetria continuou sendo gravada durante a queda da API | OK | 14 -> 18 leituras |
| F06 | Comando executado após a volta da API | OK | latência 12 ms |
| T03 | Tudo no ar: API, Redis, dispositivo online e bomba no estado confirmado | OK | bomba=false, sequence=28 |
