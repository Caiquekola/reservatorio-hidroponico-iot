// ======================================================
// SISTEMA WEB DE MONITORAMENTO E CONTROLE (Entrega 8)
// ------------------------------------------------------
// Consome a API da Entrega 7 (mesma origem):
//   GET  /api/devices/:id/state      estado atual
//   GET  /api/devices/:id/presence   presença / último contato
//   GET  /api/devices/:id/history    histórico
//   GET  /api/devices/:id/commands   comandos recentes
//   POST /api/devices/:id/commands   envia comando
//   GET  /api/devices/:id/commands/:requestId
//
// A bomba sempre mostra o estado CONFIRMADO pelo ESP32
// (actuatorState), nunca o valor apenas pedido.
//
// Dispositivo: ?device=<id> na URL (padrão irrigacao01).
// ======================================================

const DEVICE_ID =
  new URLSearchParams(location.search).get("device") || "irrigacao01";

const BASE = `/api/devices/${encodeURIComponent(DEVICE_ID)}`;

const INTERVALO_MS = 2000;

// Um pouco acima do prazo do gateway (COMMAND_TIMEOUT_MS,
// 10 s), para enxergar o "sem_confirmacao" que ele grava.
const PRAZO_CONFIRMACAO_MS = 13000;
const INTERVALO_CONFIRMACAO_MS = 500;

const STATUS_FINAL = new Set(["executado", "divergente", "sem_confirmacao"]);

const ROTULO_STATUS = {
  enviado: "Enviado, aguardando confirmação",
  executado: "Executado",
  divergente: "Divergente",
  sem_confirmacao: "Sem confirmação"
};

const CLASSE_STATUS = {
  enviado: "espera",
  executado: "ok",
  divergente: "erro",
  sem_confirmacao: "erro"
};

const $ = (id) => document.getElementById(id);

const ui = {
  estado: null,
  presenca: null,
  apiOk: false,
  comandoPendente: false,
  atualizacao: null
};


// ======================================================
// ACESSO À API
// ======================================================

class ErroHttp extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function api(caminho, opcoes = {}) {

  let resposta;

  try {
    resposta = await fetch(caminho, {
      cache: "no-store",
      ...opcoes,
      headers: { Accept: "application/json", ...opcoes.headers }
    });
  } catch {
    throw new ErroHttp(0, "API_INACESSIVEL", "Não foi possível conectar à API.");
  }

  let corpo = null;

  try {
    corpo = await resposta.json();
  } catch {
    // corpo vazio ou não JSON
  }

  if (!resposta.ok) {
    throw new ErroHttp(
      resposta.status,
      corpo?.error?.code ?? "ERRO_HTTP",
      corpo?.error?.message ?? `Erro HTTP ${resposta.status}`
    );
  }

  return corpo.data;
}

// Para "ainda não há dados" (404) devolve null em vez de
// interromper o restante da atualização.
async function apiOpcional(caminho) {
  try {
    return await api(caminho);
  } catch (erro) {
    if (erro.status === 404) {
      return null;
    }
    throw erro;
  }
}


// ======================================================
// FORMATAÇÃO
// ======================================================

const fmtDataHora = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "short",
  timeStyle: "medium"
});

const fmtHora = new Intl.DateTimeFormat("pt-BR", {
  timeStyle: "medium"
});

function dataHora(iso) {
  return iso ? fmtDataHora.format(new Date(iso)) : "—";
}

function hora(iso) {
  return iso ? fmtHora.format(new Date(iso)) : "—";
}

function duracao(segundos) {

  if (segundos == null) {
    return "—";
  }

  if (segundos < 60) {
    return `${segundos} s`;
  }

  if (segundos < 3600) {
    return `${Math.floor(segundos / 60)} min ${segundos % 60} s`;
  }

  if (segundos < 86400) {
    return `${Math.floor(segundos / 3600)} h ${Math.floor((segundos % 3600) / 60)} min`;
  }

  return `${Math.floor(segundos / 86400)} dia(s)`;
}

function numero(valor, casas = 1) {
  return typeof valor === "number"
    ? valor.toLocaleString("pt-BR", { minimumFractionDigits: casas, maximumFractionDigits: casas })
    : "—";
}

function bomba(valor) {
  if (valor === true) return "Ligada";
  if (valor === false) return "Desligada";
  return "—";
}

function texto(id, valor) {
  $(id).textContent = valor ?? "—";
}

function celula(conteudo, classe) {
  const td = document.createElement("td");
  if (classe) td.className = classe;
  if (conteudo instanceof Node) td.append(conteudo);
  else td.textContent = conteudo ?? "—";
  return td;
}

function tag(textoTag, classe) {
  const span = document.createElement("span");
  span.className = `tag ${classe ?? ""}`;
  span.textContent = textoTag;
  return span;
}

function linhaVazia(tbody, colunas, mensagem) {
  const tr = document.createElement("tr");
  const td = celula(mensagem, "vazio");
  td.colSpan = colunas;
  tr.append(td);
  tbody.replaceChildren(tr);
}


// ======================================================
// RENDERIZAÇÃO
// ======================================================

function mostrarApi(ok, mensagem) {

  ui.apiOk = ok;

  $("api-status").dataset.estado = ok ? "ok" : "erro";
  texto("api-status-texto", ok ? "API conectada" : "API indisponível");

  const aviso = $("aviso");
  aviso.hidden = ok;
  aviso.textContent = ok ? "" : mensagem;
}

function mostrarPresenca(p) {

  ui.presenca = p;

  const selo = $("presenca-selo");

  if (!p) {
    selo.dataset.estado = "desconhecido";
    selo.textContent = "Sem dados";
    ["presenca-ultimo", "presenca-ha", "presenca-topico", "presenca-offline"]
      .forEach((id) => texto(id, "—"));
    return;
  }

  selo.dataset.estado = p.online ? "online" : "offline";
  selo.textContent = p.online ? "Online" : "Offline";

  texto("presenca-ultimo", dataHora(p.lastSeen));
  texto("presenca-ha", duracao(p.secondsSinceLastSeen));
  texto("presenca-topico", p.lastTopic);

  // Parou de comunicar sem o Last Will chegar
  const semHeartbeat = !p.online && p.reportedStatus === "online";

  texto(
    "presenca-offline",
    p.offlineAt
      ? dataHora(p.offlineAt)
      : semHeartbeat ? "sem comunicação (heartbeat expirado)" : "—"
  );
}

function mostrarEstado(e) {

  ui.estado = e;

  const alerta = $("sensor-alerta");

  if (!e) {
    texto("sensor-valor", "—");
    ["sensor-valida", "sensor-seq", "sensor-rssi", "sensor-atualizado",
      "bomba-desejado", "bomba-status", "bomba-confirmado"]
      .forEach((id) => texto(id, "—"));
    const selo = $("bomba-selo");
    selo.dataset.estado = "desconhecido";
    selo.textContent = "Sem dados";
    alerta.hidden = true;
    return;
  }

  // Sensor
  texto("sensor-valor", e.valid ? numero(e.value) : "—");
  texto("sensor-unidade", e.unit ?? "cm");
  texto("sensor-valida", e.valid === true ? "Sim" : e.valid === false ? "Não (fora da faixa 20–600 cm)" : "—");
  texto("sensor-seq", e.sequence);
  texto("sensor-rssi", typeof e.wifiRssi === "number" ? `${e.wifiRssi} dBm` : "—");
  texto("sensor-atualizado", dataHora(e.updatedAt));

  if (ui.presenca && !ui.presenca.online) {
    alerta.hidden = false;
    alerta.textContent = "Dispositivo offline: esta é a última leitura recebida e pode estar desatualizada.";
  } else if (e.valid === false) {
    alerta.hidden = false;
    alerta.textContent = "A última leitura do sensor foi inválida.";
  } else {
    alerta.hidden = true;
  }

  // Bomba: estado confirmado pelo dispositivo
  const selo = $("bomba-selo");

  if (typeof e.actuatorState === "boolean") {
    selo.dataset.estado = e.actuatorState ? "ligada" : "desligada";
    selo.textContent = e.actuatorState ? "Ligada" : "Desligada";
  } else {
    selo.dataset.estado = "desconhecido";
    selo.textContent = "Desconhecido";
  }

  texto("bomba-desejado", e.desiredState === undefined ? "—" : bomba(e.desiredState));
  texto("bomba-status", ROTULO_STATUS[e.commandStatus] ?? "—");
  texto("bomba-confirmado", dataHora(e.actuatorUpdatedAt));
}

function atualizarBotoes() {

  const online = Boolean(ui.presenca?.online);
  const liberado = ui.apiOk && online && !ui.comandoPendente;
  const atual = ui.estado?.actuatorState;

  $("btn-ligar").disabled = !liberado || atual === true;
  $("btn-desligar").disabled = !liberado || atual === false;

  const titulo = !ui.apiOk
    ? "API indisponível"
    : !online
      ? "Dispositivo offline: comandos bloqueados"
      : ui.comandoPendente
        ? "Aguardando confirmação do comando anterior"
        : "";

  $("btn-ligar").title = titulo;
  $("btn-desligar").title = titulo;

  const alerta = $("bomba-alerta");
  alerta.hidden = !ui.apiOk || online || !ui.presenca;
  alerta.textContent = "Dispositivo offline: mostrando o último estado confirmado. Comandos bloqueados.";
}

function mostrarHistorico(h) {

  const tbody = $("hist-tabela");

  if (!h || h.items.length === 0) {
    texto("hist-resumo", "Nenhuma leitura registrada.");
    linhaVazia(tbody, 6, "Sem leituras.");
    desenharGrafico([]);
    return;
  }

  texto(
    "hist-resumo",
    `${h.count} leituras exibidas de ${h.totalStored} armazenadas · ` +
    `${dataHora(h.items.at(-1).receivedAt)} até ${dataHora(h.items[0].receivedAt)}`
  );

  const linhas = h.items.map((l) => {
    const tr = document.createElement("tr");
    tr.append(
      celula(dataHora(l.receivedAt)),
      celula(l.sequence),
      celula(l.valid ? `${numero(l.value)} ${l.unit ?? "cm"}` : "—", "num"),
      celula(l.valid ? tag("Sim", "ok") : tag("Não", "erro")),
      celula(typeof l.wifiRssi === "number" ? `${l.wifiRssi} dBm` : "—", "num"),
      celula(bomba(l.actuatorState))
    );
    return tr;
  });

  tbody.replaceChildren(...linhas);

  desenharGrafico(h.items);
}

function mostrarComandos(c) {

  const tbody = $("cmd-tabela");

  if (!c || c.items.length === 0) {
    linhaVazia(tbody, 6, "Nenhum comando enviado.");
    return;
  }

  const linhas = c.items.map((cmd) => {
    const tr = document.createElement("tr");
    tr.append(
      celula(dataHora(cmd.sentAt)),
      celula(cmd.value ? "Ligar" : "Desligar"),
      celula(tag(ROTULO_STATUS[cmd.status] ?? cmd.status, CLASSE_STATUS[cmd.status])),
      celula(cmd.confirmedAt ? `${bomba(cmd.confirmedState)} · ${hora(cmd.confirmedAt)}` : "—"),
      celula(typeof cmd.latencyMs === "number" ? `${cmd.latencyMs} ms` : "—", "num"),
      celula(cmd.requestId)
    );
    return tr;
  });

  tbody.replaceChildren(...linhas);
}


// ======================================================
// GRÁFICO (SVG, sem bibliotecas externas)
// ======================================================

const SVG = "http://www.w3.org/2000/svg";

function el(nome, atributos = {}, conteudo) {
  const n = document.createElementNS(SVG, nome);
  for (const [k, v] of Object.entries(atributos)) n.setAttribute(k, v);
  if (conteudo !== undefined) n.textContent = conteudo;
  return n;
}

function desenharGrafico(itensRecentesPrimeiro) {

  const caixa = $("grafico");
  const largura = Math.max(caixa.clientWidth, 300);
  const altura = caixa.clientHeight || 240;

  const m = { topo: 12, dir: 12, base: 26, esq: 44 };

  const svg = el("svg", { viewBox: `0 0 ${largura} ${altura}`, preserveAspectRatio: "none" });

  const itens = [...itensRecentesPrimeiro].reverse().map((l) => ({
    ...l,
    t: new Date(l.receivedAt).getTime()
  }));

  const validos = itens.filter((l) => l.valid && typeof l.value === "number");

  if (itens.length === 0) {
    svg.append(el("text", { x: largura / 2, y: altura / 2, "text-anchor": "middle", class: "vazio" }, "Sem leituras para exibir"));
    caixa.replaceChildren(svg);
    return;
  }

  // Eixo X por ordem de chegada (não por tempo): o histórico
  // pode ter intervalos longos sem leitura, que achatariam
  // o gráfico. Esses intervalos são marcados com uma linha.
  const n = itens.length;

  let vMin = validos.length ? Math.min(...validos.map((l) => l.value)) : 0;
  let vMax = validos.length ? Math.max(...validos.map((l) => l.value)) : 100;

  if (vMax - vMin < 2) {
    vMin -= 1;
    vMax += 1;
  }

  const folga = (vMax - vMin) * 0.1;
  vMin = Math.max(0, vMin - folga);
  vMax += folga;

  const w = largura - m.esq - m.dir;
  const h = altura - m.topo - m.base;

  const passo = n > 1 ? w / (n - 1) : 0;
  const x = (i) => (n > 1 ? m.esq + i * passo : m.esq + w / 2);
  const y = (v) => m.topo + (1 - (v - vMin) / (vMax - vMin)) * h;

  // Leituras separadas por mais que isso começam um novo
  // trecho da linha.
  const INTERRUPCAO_MS = 60000;
  const interrompe = (i) => i > 0 && itens[i].t - itens[i - 1].t > INTERRUPCAO_MS;

  // Faixas em que a bomba estava ligada
  for (let i = 0; i < n; i++) {
    if (itens[i].actuatorState !== true) continue;
    const inicio = Math.max(x(i) - passo / 2, m.esq);
    const fim = Math.min(x(i) + passo / 2, m.esq + w);
    svg.append(el("rect", { x: inicio, y: m.topo, width: Math.max(fim - inicio, 2), height: h, class: "faixa-bomba" }));
  }

  // Interrupções na comunicação
  for (let i = 1; i < n; i++) {
    if (!interrompe(i)) continue;
    const px = x(i) - passo / 2;
    const linha = el("line", { x1: px, x2: px, y1: m.topo, y2: m.topo + h, class: "interrupcao" });
    linha.append(el("title", {}, `Sem leituras entre ${dataHora(itens[i - 1].receivedAt)} e ${dataHora(itens[i].receivedAt)}`));
    svg.append(linha);
  }

  // Eixo Y com 4 divisões
  for (let i = 0; i <= 4; i++) {
    const v = vMin + ((vMax - vMin) * i) / 4;
    const py = y(v);
    svg.append(el("line", { x1: m.esq, x2: largura - m.dir, y1: py, y2: py, class: "eixo" }));
    svg.append(el("text", { x: m.esq - 6, y: py + 4, "text-anchor": "end", class: "rotulo" }, numero(v, 0)));
  }

  // Eixo X: horário da primeira, do meio e da última leitura
  [...new Set([0, Math.floor((n - 1) / 2), n - 1])].forEach((i, k, lista) => {
    svg.append(el("text", {
      x: x(i),
      y: altura - 8,
      "text-anchor": lista.length === 1 ? "middle" : ["start", "middle", "end"][k === lista.length - 1 ? 2 : k],
      class: "rotulo"
    }, fmtHora.format(new Date(itens[i].t))));
  });

  // Linha da distância, interrompida nas leituras inválidas
  // e nas interrupções de comunicação
  let caminho = "";
  let novoTrecho = true;

  itens.forEach((l, i) => {
    if (interrompe(i)) {
      novoTrecho = true;
    }
    if (l.valid && typeof l.value === "number") {
      caminho += `${novoTrecho ? "M" : "L"}${x(i).toFixed(1)},${y(l.value).toFixed(1)} `;
      novoTrecho = false;
    } else {
      novoTrecho = true;
    }
  });

  if (caminho) {
    svg.append(el("path", { d: caminho, class: "serie" }));
  }

  // Pontos (com dica ao passar o mouse)
  for (const [i, l] of itens.entries()) {
    const valido = l.valid && typeof l.value === "number";
    const c = el("circle", {
      cx: x(i),
      cy: valido ? y(l.value) : m.topo + h,
      r: valido ? (itens.length > 120 ? 1.5 : 2.5) : 3.5,
      class: valido ? "ponto" : "invalida"
    });
    c.append(el("title", {}, `${dataHora(l.receivedAt)} · ${valido ? `${numero(l.value)} cm` : "leitura inválida"} · bomba ${bomba(l.actuatorState).toLowerCase()}`));
    svg.append(c);
  }

  caixa.replaceChildren(svg);
}


// ======================================================
// ATUALIZAÇÃO PERIÓDICA
// ======================================================

let ultimoHistorico = null;

// Consulta periódica: não acumula requisições se a
// anterior ainda estiver em curso.
function atualizar() {

  ui.atualizacao ??= buscarEMostrar().finally(() => {
    ui.atualizacao = null;
  });

  return ui.atualizacao;
}

// Depois de um comando ou troca de filtro: a consulta em
// curso pode ter dados antigos, então espera terminar e
// faz outra.
async function atualizarAgora() {
  await ui.atualizacao;
  await atualizar();
}

async function buscarEMostrar() {

  const limite = $("hist-limite").value;

  try {

    const [presenca, estado, historico, comandos] = await Promise.all([
      apiOpcional(`${BASE}/presence`),
      apiOpcional(`${BASE}/state`),
      apiOpcional(`${BASE}/history?limit=${limite}`),
      apiOpcional(`${BASE}/commands?limit=10`)
    ]);

    mostrarApi(true);

    if (!presenca && !estado && !historico) {
      $("aviso").hidden = false;
      $("aviso").textContent =
        `O dispositivo '${DEVICE_ID}' ainda não enviou dados. Ligue o ESP32 ou rode "npm run publisher".`;
    }

    mostrarPresenca(presenca);
    mostrarEstado(estado);
    mostrarHistorico(historico);
    mostrarComandos(comandos);

    ultimoHistorico = historico;

    texto("ultima-atualizacao", fmtHora.format(new Date()));

  } catch (erro) {

    const mensagem = erro.code === "REDIS_INDISPONIVEL"
      ? "Banco de dados (Redis) indisponível. Os dados voltam assim que ele for restabelecido."
      : erro.code === "API_INACESSIVEL"
        ? "Não foi possível conectar à API. Verifique se \"npm run api\" está rodando."
        : erro.message;

    mostrarApi(false, mensagem);

    // Sem a API não dá para afirmar que está online
    $("presenca-selo").dataset.estado = "desconhecido";
    texto("presenca-selo", "Desconhecida");

  } finally {
    atualizarBotoes();
  }
}


// ======================================================
// COMANDOS
// ======================================================

function retorno(mensagem, estado = "") {
  const p = $("comando-retorno");
  p.textContent = mensagem;
  p.dataset.estado = estado;
}

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

async function enviarComando(valor) {

  ui.comandoPendente = true;
  atualizarBotoes();

  const acao = valor ? "ligar" : "desligar";

  retorno(`Enviando comando para ${acao} a bomba…`, "espera");

  try {

    const comando = await api(`${BASE}/commands`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${$("chave").value.trim()}`
      },
      body: JSON.stringify({ value: valor })
    });

    retorno(`Comando ${comando.requestId} enviado. Aguardando confirmação do ESP32…`, "espera");

    const final = await aguardarConfirmacao(comando.requestId);

    if (final?.status === "executado") {
      retorno(
        `Confirmado pelo ESP32: bomba ${bomba(final.confirmedState).toLowerCase()} (${final.latencyMs} ms).`,
        "ok"
      );
    } else if (final?.status === "divergente") {
      retorno(
        `O ESP32 respondeu com outro estado (bomba ${bomba(final.confirmedState).toLowerCase()}).`,
        "erro"
      );
    } else if (final?.status === "sem_confirmacao") {
      retorno("O ESP32 não confirmou o comando dentro do prazo. O painel mantém o último estado confirmado da bomba.", "erro");
    } else {
      retorno("Ainda sem resposta do gateway. Acompanhe em \"Comandos recentes\".", "erro");
    }

  } catch (erro) {

    if (erro.code === "NAO_AUTORIZADO") {
      $("chave").focus();
    }

    const mensagens = {
      NAO_AUTORIZADO: "Chave de acesso inválida: informe a chave para ligar ou desligar a bomba.",
      COMANDOS_FREQUENTES: "Muitos comandos seguidos: aguarde um instante e tente de novo.",
      DISPOSITIVO_OFFLINE: "Dispositivo offline: o comando não foi enviado.",
      GATEWAY_INDISPONIVEL: "Gateway indisponível: o comando não chegou ao dispositivo.",
      REDIS_INDISPONIVEL: "Banco de dados indisponível: tente novamente em instantes.",
      API_INACESSIVEL: "Não foi possível conectar à API."
    };

    retorno(mensagens[erro.code] ?? erro.message, "erro");

  } finally {
    // Botões só são liberados com o estado já confirmado
    await atualizarAgora();
    ui.comandoPendente = false;
    atualizarBotoes();
  }
}

async function aguardarConfirmacao(requestId) {

  const limite = Date.now() + PRAZO_CONFIRMACAO_MS;
  let comando = null;

  while (Date.now() < limite) {

    await esperar(INTERVALO_CONFIRMACAO_MS);

    try {
      comando = await api(`${BASE}/commands/${encodeURIComponent(requestId)}`);
    } catch {
      continue;
    }

    if (STATUS_FINAL.has(comando.status)) {
      return comando;
    }
  }

  return comando;
}


// ======================================================
// INICIALIZAÇÃO
// ======================================================

texto("device-id", DEVICE_ID);
texto("intervalo", INTERVALO_MS / 1000);
document.title = `${DEVICE_ID} · Reservatório Hidropônico`;

// A chave fica só nesta aba (sessionStorage): some ao
// fechar o navegador e não vai para o código do painel.
try {
  $("chave").value = sessionStorage.getItem("chave-api") ?? "";
} catch {
  // armazenamento bloqueado: a chave é digitada a cada vez
}

$("chave").addEventListener("input", () => {
  try {
    sessionStorage.setItem("chave-api", $("chave").value.trim());
  } catch {
    // ignorado
  }
});

$("btn-ligar").addEventListener("click", () => enviarComando(true));
$("btn-desligar").addEventListener("click", () => enviarComando(false));
$("hist-limite").addEventListener("change", atualizarAgora);

let redimensionamento;
window.addEventListener("resize", () => {
  clearTimeout(redimensionamento);
  redimensionamento = setTimeout(() => {
    if (ultimoHistorico) desenharGrafico(ultimoHistorico.items);
  }, 150);
});

atualizar();
setInterval(atualizar, INTERVALO_MS);
