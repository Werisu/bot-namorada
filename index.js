require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const express = require('express');
const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const QRCode = require('qrcode');

const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const GEMINI_MODEL = (process.env.GEMINI_MODEL || 'gemini-3-flash-preview').trim();
const NUMERO_ALVO = (process.env.NUMERO_NAMORADA || '').trim();
const PORT = Number(process.env.PORT) || 3000;
const MAX_HISTORICO = Number(process.env.MAX_HISTORICO) || 300;
const MIN_CONTEXTO_CONTINUIDADE = 50;
const DIAS_CONTEXTO = Number(process.env.DIAS_CONTEXTO) || 3;

function extrairDigitos(valor) {
  return String(valor || '').replace(/\D/g, '');
}

function gerarVariantesDigitosBR(digitos) {
  const conjunto = new Set();
  if (!digitos) return conjunto;
  conjunto.add(digitos);

  if (digitos.startsWith('55')) {
    if (digitos.length === 12) {
      conjunto.add(`${digitos.slice(0, 4)}9${digitos.slice(4)}`);
    } else if (digitos.length === 13 && digitos[4] === '9') {
      conjunto.add(`${digitos.slice(0, 4)}${digitos.slice(5)}`);
    }
  }
  return conjunto;
}

const digitosPermitidos = gerarVariantesDigitosBR(extrairDigitos(NUMERO_ALVO));
const idsPermitidos = new Set(NUMERO_ALVO ? [NUMERO_ALVO] : []);
const mensagensEnviadasPeloBot = new Set();
let chatIdEnvio = NUMERO_ALVO;

const PROMPT_PADRAO = `Você é eu (o namorado, gênero masculino) conversando com minha namorada no WhatsApp.
Responda em português, de forma natural, carinhosa, curta e direta.
Sem parecer robô e sem textão.
Leia toda a conversa do dia antes de responder, respeite o tempo verbal (passado, presente ou futuro) e nunca invente fatos que não foram ditos.`;

// Histórico em memória com as mensagens do dia todo (até MAX_HISTORICO)
const historico = [];
const idsHistorico = new Set();

// Estado em memória controlado pelo painel web
let botLigado = true;
let modo = 'aprovar'; // 'aprovar' | 'automatico'
let promptSistema = PROMPT_PADRAO;
let whatsappStatus = 'iniciando';
let qrCodeDataUrl = null;
let ultimoErro = null;
const diagnostico = {
  url: null,
  readyState: null,
  debugVersion: null,
  socketState: null,
  title: null,
  errosConsole: [],
  errosPagina: [],
  falhasRede: [],
  ultimaChecagem: null,
};
let timerDiagnostico = null;
let listenersDiagnosticoAnexados = false;

function registrarErroDiagnostico(lista, msg) {
  const texto = String(msg || '').slice(0, 300);
  if (!texto) return;
  lista.push(texto);
  if (lista.length > 5) lista.shift();
}

function pararDiagnosticoWhatsapp() {
  if (timerDiagnostico) {
    clearInterval(timerDiagnostico);
    timerDiagnostico = null;
  }
}

function iniciarDiagnosticoWhatsapp() {
  pararDiagnosticoWhatsapp();

  const checar = async () => {
    const page = client.pupPage;
    if (!page) return;

    if (!listenersDiagnosticoAnexados) {
      listenersDiagnosticoAnexados = true;
      page.on('pageerror', (err) => {
        const msg = err?.message || String(err);
        registrarErroDiagnostico(diagnostico.errosPagina, msg);
        console.warn(`[WA pageerror] ${msg}`);
      });
      page.on('console', (msg) => {
        const tipo = msg.type();
        const texto = msg.text();
        if (tipo === 'error' || /websocket|socket|failed|blocked/i.test(texto)) {
          registrarErroDiagnostico(diagnostico.errosConsole, `[${tipo}] ${texto}`);
          console.warn(`[WA console.${tipo}] ${texto.slice(0, 300)}`);
        }
      });
      page.on('requestfailed', (req) => {
        const url = req.url();
        if (/whatsapp\.com|whatsapp\.net|^wss:/i.test(url)) {
          const falha = req.failure()?.errorText || 'desconhecido';
          const linha = `${url.slice(0, 120)} (${falha})`;
          registrarErroDiagnostico(diagnostico.falhasRede, linha);
          console.warn(`[WA requestfailed] ${linha}`);
        }
      });
    }

    try {
      const info = await page.evaluate(() => ({
        url: location.href,
        readyState: document.readyState,
        debugVersion: window.Debug?.VERSION || null,
        socketState: window.require?.('WAWebSocketModel')?.Socket?.state || null,
        title: document.title || null,
      }));
      Object.assign(diagnostico, info, { ultimaChecagem: new Date().toISOString() });
      console.log(
        `[DIAG] socketState=${info.socketState} debug=${info.debugVersion} readyState=${info.readyState} url=${info.url}`,
      );
    } catch (err) {
      console.warn(`[DIAG] Falha ao inspecionar página: ${err.message}`);
    }
  };

  checar();
  timerDiagnostico = setInterval(checar, 10000);
}

const pendentes = [];
let proximoIdPendente = 1;
let filaProcessamento = Promise.resolve();

function inicioJanelaContextoSegundos(dataRef = new Date()) {
  const inicio = new Date(dataRef);
  inicio.setHours(0, 0, 0, 0);
  inicio.setDate(inicio.getDate() - Math.max(0, DIAS_CONTEXTO - 1));
  return Math.floor(inicio.getTime() / 1000);
}

function podarHistorico() {
  const inicioJanela = inicioJanelaContextoSegundos();
  if (historico.length > MIN_CONTEXTO_CONTINUIDADE) {
    const primeiroNaJanela = historico.findIndex((item) => item.timestamp >= inicioJanela);
    const indiceCortePorDia = primeiroNaJanela === -1 ? historico.length - MIN_CONTEXTO_CONTINUIDADE : primeiroNaJanela;
    const indiceMaximoPreservandoMinimo = historico.length - MIN_CONTEXTO_CONTINUIDADE;
    const cortarAte = Math.min(indiceCortePorDia, indiceMaximoPreservandoMinimo);

    if (cortarAte > 0) {
      const removidos = historico.splice(0, cortarAte);
      for (const r of removidos) {
        if (r.id) idsHistorico.delete(r.id);
      }
    }
  }

  if (historico.length > MAX_HISTORICO) {
    const removidos = historico.splice(0, historico.length - MAX_HISTORICO);
    for (const r of removidos) {
      if (r.id) idsHistorico.delete(r.id);
    }
  }
}

function adicionarAoHistorico(role, text, opcoes = {}) {
  const textoLimpo = String(text || '').trim();
  if (!textoLimpo) return;

  const id = opcoes.id || null;
  if (id && idsHistorico.has(id)) return;

  const timestamp = Number.isFinite(opcoes.timestamp)
    ? opcoes.timestamp
    : Math.floor(Date.now() / 1000);

  historico.push({
    id,
    role,
    text: textoLimpo,
    timestamp,
  });

  if (id) idsHistorico.add(id);
  podarHistorico();
}

function obterAvisoConfig() {
  const faltando = [];
  if (!GEMINI_API_KEY) faltando.push('GEMINI_API_KEY');
  if (!NUMERO_ALVO) faltando.push('NUMERO_NAMORADA');
  if (faltando.length === 0) return null;
  return `Preencha ${faltando.join(' e ')} no arquivo .env (ou nas variáveis de ambiente do servidor) e reinicie o bot.`;
}

function serializarPendentes() {
  return pendentes.map((item) => ({
    id: item.id,
    messageId: item.messageId || null,
    textoRecebido: item.textoRecebido,
    sugestaoGemini: item.sugestaoGemini,
    recebidaEm: item.recebidaEm,
    erroGemini: item.erroGemini,
    enviando: item.enviando,
  }));
}

function serializarHistorico() {
  const agora = new Date();
  return historico.map((item) => {
    const dataMsg = new Date((item.timestamp || Math.floor(agora.getTime() / 1000)) * 1000);
    return {
      id: item.id || null,
      role: item.role,
      text: item.text,
      timestamp: item.timestamp,
      hora: dataMsg.toLocaleTimeString('pt-BR', {
        hour: '2-digit',
        minute: '2-digit',
      }),
      dia: rotularDia(dataMsg, agora),
    };
  });
}

function obterEstado() {
  return {
    botLigado,
    modo,
    promptSistema,
    whatsappStatus,
    qrCodeDataUrl,
    geminiModel: GEMINI_MODEL,
    historicoCount: historico.length,
    maxHistorico: MAX_HISTORICO,
    pendentes: serializarPendentes(),
    ultimoErro,
    diagnostico,
    configAviso: obterAvisoConfig(),
  };
}

function formatarDataCompleta(data) {
  return data.toLocaleDateString('pt-BR', {
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function chaveDiaLocal(data) {
  const ano = data.getFullYear();
  const mes = String(data.getMonth() + 1).padStart(2, '0');
  const dia = String(data.getDate()).padStart(2, '0');
  return `${ano}-${mes}-${dia}`;
}

function rotularDia(dataMsg, agora = new Date()) {
  const inicioHoje = new Date(agora);
  inicioHoje.setHours(0, 0, 0, 0);
  const inicioMsg = new Date(dataMsg);
  inicioMsg.setHours(0, 0, 0, 0);
  const diffDias = Math.round((inicioHoje - inicioMsg) / 86400000);
  const base = formatarDataCompleta(inicioMsg);

  if (diffDias === 0) return `${base} (HOJE)`;
  if (diffDias === 1) return `${base} (ONTEM — DIA ANTERIOR)`;
  if (diffDias > 1) return `${base} (${diffDias} dias atrás — DIA ANTERIOR)`;
  return base;
}

function montarTranscricao(mensagens, agora = new Date()) {
  const linhas = [];
  let ultimoDia = null;

  for (const item of mensagens.slice(-MAX_HISTORICO)) {
    const texto = String(item.text || '').trim();
    if (!texto) continue;

    const dataMsg = new Date((item.timestamp || Math.floor(agora.getTime() / 1000)) * 1000);
    const chaveDia = chaveDiaLocal(dataMsg);
    if (chaveDia !== ultimoDia) {
      if (linhas.length > 0) linhas.push('');
      linhas.push(`=== ${rotularDia(dataMsg, agora)} ===`);
      ultimoDia = chaveDia;
    }

    const quem = item.role === 'model' ? 'EU' : 'ELA';
    const hora = dataMsg.toLocaleTimeString('pt-BR', {
      hour: '2-digit',
      minute: '2-digit',
    });
    const textoUmaLinha = texto.replace(/\n+/g, ' | ');
    linhas.push(`[${hora}] ${quem}: ${textoUmaLinha}`);
  }
  return linhas.join('\n');
}

function montarSystemInstruction(agora = new Date()) {
  const ontem = new Date(agora);
  ontem.setDate(ontem.getDate() - 1);
  const amanha = new Date(agora);
  amanha.setDate(amanha.getDate() + 1);

  const horaAtual = agora.toLocaleTimeString('pt-BR', {
    hour: '2-digit',
    minute: '2-digit',
  });

  return `${promptSistema}

REGRAS DE CONTEXTO, DATAS E IDENTIDADE (OBRIGATÓRIAS):
- PRIORIDADE MÁXIMA: fidelidade ao histórico da conversa. Se houver qualquer conflito entre regras de estilo/personalidade acima e o que está acontecendo na conversa, siga SEMPRE a conversa real. Nunca force elogios, detalhes sensoriais, perguntas filosóficas ou sugestão de dia/hora quando não fizer sentido natural.
- AGORA: ${formatarDataCompleta(agora)} às ${horaAtual}.
- ONTEM foi: ${formatarDataCompleta(ontem)}.
- HOJE é: ${formatarDataCompleta(agora)}.
- AMANHÃ é: ${formatarDataCompleta(amanha)}.
- ATENÇÃO COM DATAS: na transcrição abaixo, as mensagens estão separadas por cabeçalho de dia (ex.: "=== ... (ONTEM — DIA ANTERIOR) ===" ou "=== ... (HOJE) ==="). Se uma mensagem de um dia ANTERIOR disser "hoje", "agora", "mais tarde" ou "amanhã", isso se refere à DATA daquele cabeçalho, NUNCA à data atual! Não trate planos de dias passados ou futuros como se fossem para hoje.
- Na transcrição, "EU" sou eu (o namorado, gênero masculino) e "ELA" é minha namorada (gênero feminino).
- Responda sempre como "EU" (no masculino: ex. "pronto", "indo", "achei", "comigo") falando para "ELA".
- Leia todo o histórico em ordem cronológica antes de responder, respeitando quem disse cada mensagem e o tempo verbal (passado, presente ou futuro).
- Se algum detalhe (data, horário, local, nome ou quem vai pagar) não estiver claro ou confirmado, não invente: pergunte ou responda de forma neutra.
- Retorne APENAS o texto da mensagem que vou enviar no WhatsApp, sem prefixos como "EU:" ou "[HH:MM]".`;
}

async function gerarSugestaoGemini(mensagens, midiaAtual = null) {
  if (!GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY não configurada no arquivo .env.');
  }

  const agora = new Date();
  const transcricao = montarTranscricao(mensagens, agora);
  const instrucaoMidia = midiaAtual
    ? midiaAtual.tipo === 'image'
      ? '\n\nA última mensagem dela inclui a IMAGEM anexada acima. Analise a imagem (e a legenda, se houver) junto com o histórico.'
      : '\n\nA última mensagem dela é o ÁUDIO anexado acima. Ouça com atenção o que ela disse no áudio junto com o histórico.'
    : '';

  const promptUsuario = `HISTÓRICO RECENTE DA CONVERSA (agrupado por dia, em ordem cronológica):
${transcricao}${instrucaoMidia}

Com base no histórico acima e respeitando a DATA de cada seção (HOJE vs dias anteriores), escreva apenas a minha próxima resposta ("EU") para responder à última mensagem (ou últimas mensagens seguidas sem resposta) dela.`;

  const userParts = [];
  if (midiaAtual && midiaAtual.data && midiaAtual.mime_type) {
    userParts.push({
      inline_data: {
        mime_type: midiaAtual.mime_type,
        data: midiaAtual.data,
      },
    });
  }
  userParts.push({ text: promptUsuario });

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      system_instruction: { parts: [{ text: montarSystemInstruction(agora) }] },
      generationConfig: {
        temperature: 0.4,
      },
      contents: [
        {
          role: 'user',
          parts: userParts,
        },
      ],
    }),
  });

  const data = await response.json().catch(() => null);

  if (!response.ok) {
    const detalhe = data?.error?.message || `Erro HTTP ${response.status} na API do Gemini.`;
    throw new Error(detalhe);
  }

  const partes = data?.candidates?.[0]?.content?.parts || [];
  const texto = partes
    .filter((part) => !part?.thought)
    .map((part) => part?.text || '')
    .join('')
    .trim();

  if (!texto) {
    const motivo =
      data?.candidates?.[0]?.finishReason ||
      data?.promptFeedback?.blockReason ||
      'resposta vazia';
    throw new Error(`Gemini não retornou texto (${motivo}).`);
  }

  return texto;
}

const client = new Client({
  authStrategy: new LocalAuth(),
  authTimeoutMs: 120000,
  puppeteer: {
    headless: true,
    timeout: 120000,
    protocolTimeout: 120000,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-zygote',
      '--disable-extensions',
      '--disable-software-rasterizer',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--renderer-process-limit=1',
    ],
  },
});

function registrarMsgEnviadaPeloBot(sentMsg) {
  const id = sentMsg?.id?._serialized;
  if (!id) return;
  mensagensEnviadasPeloBot.add(id);
  if (mensagensEnviadasPeloBot.size > 100) {
    const primeiro = mensagensEnviadasPeloBot.values().next().value;
    mensagensEnviadasPeloBot.delete(primeiro);
  }
}

async function enviarParaChat(chatId, texto, opcoes = {}) {
  const sendOptions = {};
  if (opcoes.quotedMessageId) {
    sendOptions.quotedMessageId = opcoes.quotedMessageId;
  }

  try {
    const sentMsg = await client.sendMessage(chatId, texto, sendOptions);
    registrarMsgEnviadaPeloBot(sentMsg);
    return sentMsg;
  } catch (err) {
    if (String(err?.message || '').includes('markedUnread')) {
      const sentMsg = await client.sendMessage(chatId, texto, {
        ...sendOptions,
        sendSeen: false,
      });
      registrarMsgEnviadaPeloBot(sentMsg);
      return sentMsg;
    }
    throw err;
  }
}

async function enviarWhatsApp(texto, opcoes = {}) {
  if (whatsappStatus !== 'conectado') {
    throw new Error('WhatsApp ainda não está conectado.');
  }
  if (!NUMERO_ALVO) {
    throw new Error('NUMERO_NAMORADA não configurado no arquivo .env.');
  }

  const destinoPrincipal = chatIdEnvio || NUMERO_ALVO;
  try {
    return await enviarParaChat(destinoPrincipal, texto, opcoes);
  } catch (err) {
    if (destinoPrincipal !== NUMERO_ALVO) {
      return await enviarParaChat(NUMERO_ALVO, texto, opcoes);
    }
    throw err;
  }
}

async function inicializarContatoAlvo() {
  if (!NUMERO_ALVO) return;
  idsPermitidos.clear();
  idsPermitidos.add(NUMERO_ALVO);
  chatIdEnvio = NUMERO_ALVO;

  if (!NUMERO_ALVO.endsWith('@lid')) {
    for (const digitos of digitosPermitidos) {
      try {
        const numeroInfo = await client.getNumberId(digitos);
        if (numeroInfo?._serialized) {
          idsPermitidos.add(numeroInfo._serialized);
          chatIdEnvio = numeroInfo._serialized;
        }
      } catch (err) {
        console.warn('Não foi possível validar número no WhatsApp:', err.message);
      }
    }
  }

  try {
    const mapeamentos = await client.getContactLidAndPhone(Array.from(idsPermitidos));
    for (const item of mapeamentos || []) {
      if (item?.pn) {
        idsPermitidos.add(item.pn);
        chatIdEnvio = item.pn;
      }
      if (item?.lid) {
        idsPermitidos.add(item.lid);
      }
    }
  } catch (err) {
    console.warn('Não foi possível resolver LID do contato:', err.message);
  }

  console.log(`Contato monitorado: ${Array.from(idsPermitidos).join(', ')}`);
}

const TIPOS_MIDIA_SUPORTADOS = new Set(['ptt', 'audio', 'image']);

function ehMidiaSuportada(msg) {
  return Boolean(msg && TIPOS_MIDIA_SUPORTADOS.has(msg.type));
}

function marcadorMidia(msg) {
  if (msg?.type === 'ptt' || msg?.type === 'audio') return '[Áudio]';
  if (msg?.type === 'image') return '[Imagem]';
  return '';
}

function obterTextoOuMarcador(msg) {
  const texto = (msg?.body || '').trim();
  const marcador = marcadorMidia(msg);
  if (marcador && texto) return `${marcador} ${texto}`;
  if (marcador) return marcador;
  return texto;
}

async function baixarMidiaParaGemini(msg) {
  if (!ehMidiaSuportada(msg)) return null;
  if (typeof msg.downloadMedia !== 'function') {
    throw new Error('downloadMedia() indisponível para esta mensagem.');
  }

  const media = await msg.downloadMedia();
  if (!media || !media.data || !media.mimetype) {
    throw new Error(`Não foi possível baixar a mídia (${marcadorMidia(msg) || msg.type}).`);
  }

  const mimeLimpo = String(media.mimetype).split(';')[0].trim();
  if (!mimeLimpo) {
    throw new Error('MIME type inválido na mídia recebida.');
  }

  return {
    mime_type: mimeLimpo,
    data: media.data,
    tipo: msg.type,
  };
}

async function formatarTextoComCitacao(msg) {
  const texto = obterTextoOuMarcador(msg);
  if (!texto) return '';

  if (msg.hasQuotedMsg && typeof msg.getQuotedMessage === 'function') {
    try {
      const citada = await msg.getQuotedMessage();
      const textoCitado = obterTextoOuMarcador(citada);
      if (textoCitado) {
        return `[Respondendo à mensagem: "${textoCitado}"]\n${texto}`;
      }
    } catch {
      // ignora se a mensagem citada não estiver mais disponível
    }
  }

  return texto;
}

async function carregarHistoricoInicial() {
  if (!NUMERO_ALVO) return 0;
  const candidatos = Array.from(new Set([chatIdEnvio, ...idsPermitidos, NUMERO_ALVO].filter(Boolean)));
  const inicioJanela = inicioJanelaContextoSegundos();

  for (const chatId of candidatos) {
    try {
      const chat = await client.getChatById(chatId);
      if (!chat || typeof chat.fetchMessages !== 'function') continue;

      const mensagens = await chat.fetchMessages({ limit: MAX_HISTORICO });
      if (!Array.isArray(mensagens) || mensagens.length === 0) continue;

      const ordenadas = [...mensagens].sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      const comConteudo = ordenadas.filter((m) => obterTextoOuMarcador(m).length > 0);
      const naJanela = comConteudo.filter((m) => (m.timestamp || 0) >= inicioJanela);
      const selecionadas =
        naJanela.length >= MIN_CONTEXTO_CONTINUIDADE
          ? naJanela
          : comConteudo.slice(-MIN_CONTEXTO_CONTINUIDADE);

      historico.length = 0;
      idsHistorico.clear();

      const inicioResolverCitacoes = Math.max(0, selecionadas.length - 40);
      for (let i = 0; i < selecionadas.length; i++) {
        const m = selecionadas[i];
        const texto =
          i >= inicioResolverCitacoes
            ? await formatarTextoComCitacao(m)
            : obterTextoOuMarcador(m);
        if (!texto) continue;

        adicionarAoHistorico(m.fromMe ? 'model' : 'user', texto, {
          id: m.id?._serialized || null,
          timestamp: m.timestamp,
        });
      }

      console.log(
        `Histórico carregado do WhatsApp (últimos ${DIAS_CONTEXTO} dias): ${historico.length} mensagem(ns).`,
      );
      return historico.length;
    } catch {
      // tenta próximo candidato
    }
  }
  return 0;
}

function ehPreFiltroBasico(msg) {
  if (!NUMERO_ALVO) return false;
  if (!msg || msg.fromMe || msg.isStatus) return false;
  if (!msg.from || msg.from.endsWith('@g.us') || msg.from === 'status@broadcast') return false;
  const temTexto = Boolean(msg.body && msg.body.trim());
  if (!temTexto && !ehMidiaSuportada(msg)) return false;
  return true;
}

async function ehMensagemPermitida(msg) {
  if (!ehPreFiltroBasico(msg)) return false;

  if (idsPermitidos.has(msg.from)) {
    chatIdEnvio = msg.from;
    return true;
  }

  if (msg.from.endsWith('@c.us') && digitosPermitidos.has(extrairDigitos(msg.from))) {
    idsPermitidos.add(msg.from);
    chatIdEnvio = msg.from;
    return true;
  }

  if (msg.from.endsWith('@lid')) {
    try {
      const [lidInfo] = (await client.getContactLidAndPhone([msg.from])) || [];
      const pn = lidInfo?.pn;
      if (pn && (idsPermitidos.has(pn) || digitosPermitidos.has(extrairDigitos(pn)))) {
        idsPermitidos.add(msg.from);
        idsPermitidos.add(pn);
        chatIdEnvio = msg.from;
        return true;
      }
    } catch (err) {
      console.warn('Erro ao resolver @lid da mensagem:', err.message);
    }

    try {
      const contato = await msg.getContact();
      const contatoId = contato?.id?._serialized || '';
      const digitosContato = extrairDigitos(contato?.number || contatoId);
      if (
        (contatoId && idsPermitidos.has(contatoId)) ||
        (digitosContato && digitosPermitidos.has(digitosContato))
      ) {
        idsPermitidos.add(msg.from);
        if (contatoId) idsPermitidos.add(contatoId);
        chatIdEnvio = msg.from;
        return true;
      }
    } catch (err) {
      console.warn('Erro ao consultar contato da mensagem:', err.message);
    }
  }

  return false;
}

function aguardar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function calcularAtrasoDigitacaoMs(texto) {
  const tamanho = String(texto || '').trim().length;
  const baseMs = 1200 + tamanho * 45 + Math.floor(Math.random() * 800);
  return Math.min(8000, Math.max(1500, baseMs));
}

async function simularDigitando(chatId) {
  try {
    const chat = await client.getChatById(chatId);
    if (chat && typeof chat.sendStateTyping === 'function') {
      await chat.sendStateTyping();
      return chat;
    }
  } catch {
    // Melhor esforço: não impede o envio se o estado de digitação falhar
  }
  return null;
}

async function processarMensagem(msg) {
  if (!botLigado) return;

  const textoRecebido = await formatarTextoComCitacao(msg);
  if (!textoRecebido) return;
  console.log(`Ela disse: ${textoRecebido}`);

  let midiaAtual = null;
  let erroMidia = null;
  if (ehMidiaSuportada(msg)) {
    try {
      midiaAtual = await baixarMidiaParaGemini(msg);
      console.log(`Mídia baixada para análise (${midiaAtual.mime_type}).`);
    } catch (err) {
      erroMidia = err.message;
      ultimoErro = err.message;
      console.error('Erro ao baixar mídia:', err.message);
    }
  }

  // No histórico em memória fica apenas o texto/legenda ou marcador ([Áudio]/[Imagem]), nunca base64
  adicionarAoHistorico('user', textoRecebido, {
    id: msg.id?._serialized || null,
    timestamp: msg.timestamp,
  });

  if (modo === 'automatico') {
    if (erroMidia) {
      return;
    }
    try {
      const resposta = await gerarSugestaoGemini(historico, midiaAtual);
      const atrasoMs = calcularAtrasoDigitacaoMs(resposta);
      const destino = chatIdEnvio || NUMERO_ALVO;

      console.log(`Simulando digitação por ${(atrasoMs / 1000).toFixed(1)}s...`);
      const chat = await simularDigitando(destino);
      await aguardar(atrasoMs);

      if (chat && typeof chat.clearState === 'function') {
        await chat.clearState().catch(() => {});
      }

      if (!botLigado) {
        console.log('Envio automático cancelado (bot desligado durante a espera).');
        return;
      }

      const sentMsg = await enviarWhatsApp(resposta);
      adicionarAoHistorico('model', resposta, {
        id: sentMsg?.id?._serialized || null,
        timestamp: sentMsg?.timestamp,
      });
      ultimoErro = null;
      console.log(`Bot respondeu (automático): ${resposta}`);
    } catch (err) {
      ultimoErro = err.message;
      console.error('Erro ao responder automaticamente:', err.message);
    }
    return;
  }

  let sugestao = '';
  let erroGemini = erroMidia;

  if (!erroMidia) {
    try {
      sugestao = await gerarSugestaoGemini(historico, midiaAtual);
      ultimoErro = null;
    } catch (err) {
      erroGemini = err.message;
      ultimoErro = err.message;
      console.error('Erro ao gerar sugestão do Gemini:', err.message);
    }
  }

  pendentes.push({
    id: String(proximoIdPendente++),
    messageId: msg.id?._serialized || null,
    textoRecebido,
    sugestaoGemini: sugestao,
    recebidaEm: new Date().toISOString(),
    erroGemini,
    enviando: false,
  });

  console.log(
    `Mensagem aguardando aprovação: ${sugestao || '[erro no Gemini - responda manualmente no painel]'}`,
  );
}

let timerAguardandoReady = null;

function limparTimerReady() {
  if (timerAguardandoReady) {
    clearTimeout(timerAguardandoReady);
    timerAguardandoReady = null;
  }
}

client.on('loading_screen', (percent, message) => {
  console.log(`Carregando WhatsApp: ${percent}% (${message || 'sincronizando'})`);
});

client.on('change_state', (state) => {
  console.log(`Estado do WhatsApp: ${state}`);
});

client.on('qr', (qr) => {
  limparTimerReady();
  pararDiagnosticoWhatsapp();
  whatsappStatus = 'qr';
  ultimoErro = null;
  console.log('Escaneie este QR Code com o seu WhatsApp:');
  qrcode.generate(qr, { small: true });
  QRCode.toDataURL(qr, { width: 280, margin: 2 })
    .then((dataUrl) => {
      if (whatsappStatus === 'qr') {
        qrCodeDataUrl = dataUrl;
      }
    })
    .catch((err) => {
      console.warn('Não foi possível gerar imagem do QR Code:', err.message);
    });
});

client.on('authenticated', () => {
  whatsappStatus = 'autenticado';
  qrCodeDataUrl = null;
  ultimoErro = null;
  console.log('WhatsApp autenticado! Aguardando evento ready...');
  limparTimerReady();
  timerAguardandoReady = setTimeout(() => {
    if (whatsappStatus === 'autenticado') {
      ultimoErro =
        'WhatsApp autenticou, mas ainda não ficou pronto após 45s. Tente reiniciar o bot (Ctrl+C e node index.js).';
      console.warn(ultimoErro);
    }
  }, 45000);
});

client.on('ready', () => {
  limparTimerReady();
  pararDiagnosticoWhatsapp();
  whatsappStatus = 'conectado';
  qrCodeDataUrl = null;
  ultimoErro = null;
  console.log('Bot conectado e pronto!');
  inicializarContatoAlvo()
    .then(() => carregarHistoricoInicial())
    .catch((err) => {
      ultimoErro = `Erro ao carregar histórico inicial: ${err.message}`;
      console.warn(ultimoErro);
    });
});

client.on('auth_failure', (msg) => {
  limparTimerReady();
  whatsappStatus = 'erro';
  qrCodeDataUrl = null;
  ultimoErro = `Falha na autenticação do WhatsApp: ${msg}`;
  console.error(ultimoErro);
});

client.on('disconnected', (reason) => {
  limparTimerReady();
  whatsappStatus = 'desconectado';
  qrCodeDataUrl = null;
  ultimoErro = `WhatsApp desconectado: ${reason}`;
  console.warn(ultimoErro);
});

process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason);
  if (whatsappStatus === 'autenticado' || whatsappStatus === 'iniciando') {
    ultimoErro = `Erro interno do WhatsApp Web: ${msg}`;
  }
  console.error('Erro não tratado:', msg);
});

client.on('message_create', (msg) => {
  if (!msg || !msg.fromMe || msg.isStatus) return;
  if (!msg.to || msg.to.endsWith('@g.us') || msg.to === 'status@broadcast') return;
  if (!obterTextoOuMarcador(msg)) return;
  if (mensagensEnviadasPeloBot.has(msg.id?._serialized)) return;

  const ehParaEla =
    idsPermitidos.has(msg.to) || digitosPermitidos.has(extrairDigitos(msg.to));
  if (!ehParaEla) return;

  filaProcessamento = filaProcessamento
    .then(async () => {
      const textoManual = await formatarTextoComCitacao(msg);
      if (textoManual) {
        adicionarAoHistorico('model', textoManual, {
          id: msg.id?._serialized || null,
          timestamp: msg.timestamp,
        });
      }
    })
    .catch((err) => {
      console.warn('Erro ao registrar mensagem manual:', err.message);
    });
});

client.on('message', (msg) => {
  if (!ehPreFiltroBasico(msg)) return;
  if (!botLigado) return;

  filaProcessamento = filaProcessamento
    .then(async () => {
      if (!botLigado) return;
      const permitida = await ehMensagemPermitida(msg);
      if (!permitida) return;
      await processarMensagem(msg);
    })
    .catch((err) => {
      ultimoErro = err.message;
      console.error('Erro ao processar mensagem:', err);
    });
});

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/status', (req, res) => {
  res.json(obterEstado());
});

app.get('/api/historico', (req, res) => {
  res.json({
    total: historico.length,
    maxHistorico: MAX_HISTORICO,
    transcricao: montarTranscricao(historico),
    mensagens: serializarHistorico(),
  });
});

app.post('/api/responder', async (req, res) => {
  const quotedMessageId =
    typeof req.body?.quotedMessageId === 'string' ? req.body.quotedMessageId.trim() : '';
  const texto = typeof req.body?.texto === 'string' ? req.body.texto.trim() : '';

  if (!quotedMessageId) {
    return res.status(400).json({ erro: 'quotedMessageId é obrigatório.' });
  }
  if (!texto) {
    return res.status(400).json({ erro: 'Digite uma resposta antes de enviar.' });
  }

  try {
    const sentMsg = await enviarWhatsApp(texto, { quotedMessageId });
    const citada = historico.find((item) => item.id === quotedMessageId);
    const textoHistorico = citada?.text
      ? `[Respondendo à mensagem: "${citada.text}"]\n${texto}`
      : texto;

    adicionarAoHistorico('model', textoHistorico, {
      id: sentMsg?.id?._serialized || null,
      timestamp: sentMsg?.timestamp,
    });
    ultimoErro = null;
    console.log(`Bot respondeu citando ${quotedMessageId}: ${texto}`);
    return res.json({
      ok: true,
      estado: obterEstado(),
      historico: {
        total: historico.length,
        maxHistorico: MAX_HISTORICO,
        transcricao: montarTranscricao(historico),
        mensagens: serializarHistorico(),
      },
    });
  } catch (err) {
    ultimoErro = err.message;
    console.error('Erro ao responder mensagem citada:', err.message);
    return res.status(500).json({ erro: err.message, estado: obterEstado() });
  }
});

app.post('/api/toggle', (req, res) => {
  if (typeof req.body?.botLigado === 'boolean') {
    botLigado = req.body.botLigado;
  } else {
    botLigado = !botLigado;
  }
  console.log(`Bot ${botLigado ? 'LIGADO' : 'DESLIGADO'} pelo painel.`);
  res.json({ ok: true, estado: obterEstado() });
});

app.post('/api/modo', (req, res) => {
  const novoModo = req.body?.modo;
  if (novoModo !== undefined) {
    if (novoModo !== 'aprovar' && novoModo !== 'automatico') {
      return res.status(400).json({ erro: 'Modo inválido. Use "aprovar" ou "automatico".' });
    }
    modo = novoModo;
  } else {
    modo = modo === 'aprovar' ? 'automatico' : 'aprovar';
  }
  console.log(`Modo alterado para: ${modo}`);
  return res.json({ ok: true, estado: obterEstado() });
});

app.post('/api/prompt', (req, res) => {
  const novoPrompt = typeof req.body?.promptSistema === 'string' ? req.body.promptSistema.trim() : '';
  if (!novoPrompt) {
    return res.status(400).json({ erro: 'O prompt de personalidade não pode estar vazio.' });
  }
  promptSistema = novoPrompt;
  console.log('Prompt de personalidade atualizado pelo painel.');
  return res.json({ ok: true, estado: obterEstado() });
});

app.post('/api/pendentes/:id/enviar', async (req, res) => {
  const pendente = pendentes.find((item) => item.id === req.params.id);
  if (!pendente) {
    return res.status(404).json({ erro: 'Mensagem pendente não encontrada.' });
  }
  if (pendente.enviando) {
    return res.status(409).json({ erro: 'Essa resposta já está sendo enviada.' });
  }

  const texto = typeof req.body?.texto === 'string' ? req.body.texto.trim() : '';
  if (!texto) {
    return res.status(400).json({ erro: 'Digite uma resposta antes de enviar.' });
  }

  const quotedExplicito =
    typeof req.body?.quotedMessageId === 'string' ? req.body.quotedMessageId.trim() : '';
  const usarCitacao = Boolean(req.body?.citar || quotedExplicito);
  const quotedMessageId = usarCitacao
    ? quotedExplicito || pendente.messageId || ''
    : '';

  if (usarCitacao && !quotedMessageId) {
    return res.status(400).json({ erro: 'ID da mensagem original não disponível para citação.' });
  }

  pendente.enviando = true;
  try {
    const opcoesEnvio = quotedMessageId ? { quotedMessageId } : {};
    const sentMsg = await enviarWhatsApp(texto, opcoesEnvio);
    const idx = pendentes.findIndex((item) => item.id === pendente.id);
    if (idx !== -1) pendentes.splice(idx, 1);

    const textoHistorico = quotedMessageId
      ? `[Respondendo à mensagem: "${pendente.textoRecebido}"]\n${texto}`
      : texto;

    adicionarAoHistorico('model', textoHistorico, {
      id: sentMsg?.id?._serialized || null,
      timestamp: sentMsg?.timestamp,
    });
    ultimoErro = null;
    console.log(
      quotedMessageId
        ? `Bot respondeu (aprovado, citando ${quotedMessageId}): ${texto}`
        : `Bot respondeu (aprovado): ${texto}`,
    );
    return res.json({ ok: true, estado: obterEstado() });
  } catch (err) {
    pendente.enviando = false;
    ultimoErro = err.message;
    console.error('Erro ao enviar resposta aprovada:', err.message);
    return res.status(500).json({ erro: err.message, estado: obterEstado() });
  }
});

app.post('/api/recarregar-historico', async (req, res) => {
  if (whatsappStatus !== 'conectado') {
    return res.status(503).json({ erro: 'WhatsApp ainda não está conectado.' });
  }
  try {
    const total = await carregarHistoricoInicial();
    return res.json({ ok: true, total, estado: obterEstado() });
  } catch (err) {
    return res.status(500).json({ erro: err.message, estado: obterEstado() });
  }
});

app.post('/api/pendentes/:id/descartar', (req, res) => {
  const idx = pendentes.findIndex((item) => item.id === req.params.id);
  if (idx === -1) {
    return res.status(404).json({ erro: 'Mensagem pendente não encontrada.' });
  }
  if (pendentes[idx].enviando) {
    return res.status(409).json({ erro: 'Não é possível descartar enquanto a mensagem está sendo enviada.' });
  }

  pendentes.splice(idx, 1);
  console.log('Mensagem pendente descartada.');
  return res.json({ ok: true, estado: obterEstado() });
});

const server = app.listen(PORT, () => {
  console.log(`Painel web disponível em http://localhost:${PORT}`);
  const aviso = obterAvisoConfig();
  if (aviso) {
    console.warn(`Aviso: ${aviso}`);
  }
});

function obterCaminhoChromePuppeteer() {
  try {
    const puppeteer = require('puppeteer');
    return typeof puppeteer.executablePath === 'function' ? puppeteer.executablePath() : null;
  } catch {
    return null;
  }
}

function obterBuildIdChromePuppeteer() {
  try {
    const revisions = require('puppeteer-core/lib/cjs/puppeteer/revisions.js');
    if (revisions?.PUPPETEER_REVISIONS?.chrome) {
      return revisions.PUPPETEER_REVISIONS.chrome;
    }
  } catch {
    // fallback abaixo
  }
  return null;
}

function limparCacheChromeParcial(cacheDir, caminhoChrome) {
  const chromeDir = path.join(cacheDir, 'chrome');
  if (fs.existsSync(chromeDir) && (!caminhoChrome || !fs.existsSync(caminhoChrome))) {
    console.log(`Removendo pasta incompleta do Chrome em: ${chromeDir}`);
    fs.rmSync(chromeDir, { recursive: true, force: true });
  }
}

function executarComando(comando, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(comando, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-500);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${comando} saiu com código ${code}${stderr ? `: ${stderr.trim()}` : ''}`));
    });
  });
}

async function extrairZipRapido(archivePath, outputDir) {
  fs.mkdirSync(outputDir, { recursive: true });

  try {
    console.log(`Extraindo Chrome com unzip em ${outputDir}...`);
    await executarComando('unzip', ['-q', '-o', archivePath, '-d', outputDir]);
    return;
  } catch (errUnzip) {
    console.warn(`unzip indisponível/falhou (${errUnzip.message}), tentando python3...`);
  }

  try {
    await executarComando('python3', ['-m', 'zipfile', '-e', archivePath, outputDir]);
    return;
  } catch (errPy) {
    console.warn(`python3 zipfile falhou (${errPy.message}), usando extract-zip...`);
  }

  const { unpackArchive } = require('@puppeteer/browsers/lib/cjs/fileUtil.js');
  await unpackArchive(archivePath, outputDir);
}

async function instalarChromeAsync(caminhoChrome = null) {
  const {
    Browser,
    computeExecutablePath,
    detectBrowserPlatform,
    install,
    resolveBuildId,
  } = require('@puppeteer/browsers');
  const cacheDir = path.join(__dirname, '.cache', 'puppeteer');
  fs.mkdirSync(cacheDir, { recursive: true });

  try {
    limparCacheChromeParcial(cacheDir, caminhoChrome);
  } catch (err) {
    console.warn('Não foi possível limpar pasta parcial do Chrome:', err.message);
  }

  const platform = detectBrowserPlatform();
  if (!platform) {
    throw new Error(`Plataforma não suportada para download do Chrome (${process.platform}/${process.arch}).`);
  }

  const pinnedBuildId = obterBuildIdChromePuppeteer();
  const buildId = pinnedBuildId
    ? await resolveBuildId(Browser.CHROME, platform, pinnedBuildId)
    : await resolveBuildId(Browser.CHROME, platform, 'stable');

  console.log(`Baixando Chrome ${buildId} (${platform}) em ${cacheDir}...`);

  let ultimoPercentLog = -1;
  const archivePath = await install({
    browser: Browser.CHROME,
    buildId,
    platform,
    cacheDir,
    unpack: false,
    downloadProgressCallback: (downloadedBytes, totalBytes) => {
      if (!totalBytes) return;
      const pct = Math.floor((downloadedBytes / totalBytes) * 100);
      if (pct >= ultimoPercentLog + 25 || pct === 100) {
        ultimoPercentLog = pct;
        console.log(`Download do Chrome: ${pct}%`);
      }
    },
  });

  const executablePath = computeExecutablePath({
    browser: Browser.CHROME,
    buildId,
    cacheDir,
    platform,
  });
  const outputDir = path.dirname(path.dirname(executablePath));

  try {
    await extrairZipRapido(archivePath, outputDir);
  } finally {
    if (typeof archivePath === 'string' && fs.existsSync(archivePath)) {
      fs.rmSync(archivePath, { force: true });
    }
  }

  if (!fs.existsSync(executablePath)) {
    const conteudoCache = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).join(', ') : 'vazio';
    throw new Error(
      `Extração terminou, mas executável não encontrado em: ${executablePath} | Cache: ${conteudoCache}`,
    );
  }

  if (process.platform !== 'win32') {
    for (const bin of [
      executablePath,
      path.join(path.dirname(executablePath), 'chrome_crashpad_handler'),
    ]) {
      if (fs.existsSync(bin)) {
        try {
          fs.chmodSync(bin, 0o755);
        } catch {
          // ignora se não precisar alterar permissão
        }
      }
    }
  }

  return executablePath;
}

async function iniciarWhatsApp() {
  if (process.env.RENDER && !process.env.PUPPETEER_EXECUTABLE_PATH) {
    const caminhoChrome = obterCaminhoChromePuppeteer();
    if (!caminhoChrome || !fs.existsSync(caminhoChrome)) {
      whatsappStatus = 'instalando_chrome';
      console.log('Chrome não encontrado no Render. Baixando automaticamente...');
      const executavelInstalado = await instalarChromeAsync(caminhoChrome);
      client.options.puppeteer = {
        ...client.options.puppeteer,
        executablePath: executavelInstalado,
      };
      whatsappStatus = 'iniciando';
      console.log(`Chrome pronto em: ${executavelInstalado}. Iniciando WhatsApp...`);
    } else {
      client.options.puppeteer = {
        ...client.options.puppeteer,
        executablePath: caminhoChrome,
      };
    }
  }

  iniciarDiagnosticoWhatsapp();
  try {
    await client.initialize();
  } finally {
    if (whatsappStatus !== 'iniciando') {
      pararDiagnosticoWhatsapp();
    }
  }
}

if (process.env.SKIP_WHATSAPP !== '1') {
  iniciarWhatsApp().catch((err) => {
    pararDiagnosticoWhatsapp();
    whatsappStatus = 'erro';
    ultimoErro = `Erro ao inicializar WhatsApp: ${err.message}`;
    console.error(ultimoErro);
  });
}

module.exports = { app, server, client };
