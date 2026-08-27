/**
 * Servidor WebSocket do ConversationRelay (cenário 2).
 *
 * Protocolo oficial — mensagens recebidas da Twilio:
 *   setup     início da sessão (callSid, from, to, sessionId, customParameters)
 *   prompt    transcrição da fala (`last: true` = turno final)
 *   interrupt a pessoa cortou a fala do TTS
 *   dtmf      dígito discado
 *   error     erro reportado pelo ConversationRelay
 *
 * Mensagens enviadas:
 *   { type:'text', token, last }   texto a ser falado (streaming por tokens)
 *   { type:'end', handoffData }    encerra o Relay e devolve o controle ao
 *                                  `<Connect action>` — a chamada CONTINUA
 *
 * Latência: o texto sai em tokens assim que existe, e o `end` é enviado DEPOIS
 * do texto para o TTS terminar de falar antes da transferência.
 */

import { WebSocketServer } from 'ws';
import { paths } from './config.js';
import { verifyWsToken } from './wsauth.js';
import { respond, greeting, buildSummary, handoffAcknowledgement } from './agent.js';
import { record } from './events.js';
import { maskPhone } from './phone.js';
import { noteSetup, claimGreeting, diagnosticsOf, clearGuards } from './greeting-guard.js';
import {
  getSession,
  findByCall,
  findByPhone,
  attachVoice,
  addTurn,
  updateSession,
  markHandoff,
  journeyLabel,
} from './sessions.js';

const log = (...a) => console.log(new Date().toISOString(), '[relay]', ...a);

/** callSid → { aborted } — permite cancelar o turno em voo no `interrupt`. */
const inFlight = new Map();

/** Diagnóstico de saudação da chamada — ver greeting-guard.js. */
export const callDiagnostics = (callSid) => diagnosticsOf(callSid);

/* ------------------------------------------------------------------ */
/* Envio                                                               */
/* ------------------------------------------------------------------ */

/**
 * Envia texto em tokens, preservando os espaços. O último token DEVE ter
 * `last: true` — é ele que sinaliza fim de turno para o TTS.
 */
function sendText(ws, text, turn) {
  if (!text) return;
  const parts = String(text).match(/\S+\s*/g) || [String(text)];

  for (const part of parts) {
    if (turn?.aborted) return;
    if (ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify({ type: 'text', token: part, last: false }));
  }

  if (turn?.aborted || ws.readyState !== ws.OPEN) return;
  ws.send(JSON.stringify({ type: 'text', token: '', last: true }));
}

/** Encerra o Relay devolvendo o controle ao `<Connect action>`. */
function sendEnd(ws, payload) {
  if (ws.readyState !== ws.OPEN) return;
  // handoffData DEVE ser string JSON.
  ws.send(JSON.stringify({ type: 'end', handoffData: JSON.stringify(payload) }));
}

/* ------------------------------------------------------------------ */
/* Resolução da jornada                                                */
/* ------------------------------------------------------------------ */

/**
 * Encontra a CalllinkSession desta chamada.
 *
 * Ordem: o parâmetro do TwiML (mais confiável), depois o CallSid já vinculado,
 * depois o telefone de origem. É esta função que faz o contexto do WhatsApp
 * chegar na ligação.
 */
function resolveSession({ callSid, from, customParameters }) {
  const explicit = customParameters?.calllinkSessionId;
  if (explicit) {
    const s = getSession(explicit);
    if (s) return s;
  }
  return findByCall(callSid) || findByPhone(from) || null;
}

/* ------------------------------------------------------------------ */
/* Handlers                                                            */
/* ------------------------------------------------------------------ */

function handleSetup(ws, msg) {
  const callSid = msg.callSid || ws.callSid;
  if (!callSid) {
    log('setup sem callSid — ignorado');
    return;
  }
  ws.callSid = callSid;

  const setupCount = noteSetup(callSid);

  const session = resolveSession({
    callSid,
    from: msg.from,
    customParameters: msg.customParameters,
  });

  if (!session) {
    // Sem jornada não há contexto para continuar. Falamos com a pessoa em vez
    // de fingir que a conhecemos, e seguimos para o atendimento humano.
    log(`setup SEM sessão · call=${callSid} · de=${maskPhone(msg.from)}`);
    const claim = claimGreeting(callSid, 'ws_setup_no_session');
    if (claim.allowed) {
      sendText(
        ws,
        'Olá! Aqui é o atendimento da Callink. Vou transferir você para um especialista.',
        { aborted: false }
      );
    }
    ws.sessionId = null;
    setTimeout(
      () => sendEnd(ws, { reason: 'no_session', calllinkSessionId: null, journey: 'voice_flex' }),
      600
    ).unref?.();
    return;
  }

  ws.sessionId = session.sessionId;
  attachVoice(session.sessionId, { callSid });
  updateSession(session.sessionId, { summary: buildSummary(session) });

  record(session.sessionId, 'RELAY_CONNECTED', {
    channel: 'whatsapp_voice',
    callSid,
    relaySessionId: msg.sessionId || null,
    detail: 'ConversationRelay conectado',
  });

  log(
    `setup · call=${callSid} · WS_SETUP_COUNT=${setupCount} · sess=${session.sessionId} · ` +
      `de=${maskPhone(msg.from)} · jornada=${journeyLabel(session)}`
  );
  if (setupCount > 1) {
    log(`ATENÇÃO · call=${callSid} · setup recebido ${setupCount}x — saudação NÃO será repetida`);
  }

  /* Saudação — emissor ÚNICO. Não existe `welcomeGreeting` no TwiML. */
  const claim = claimGreeting(callSid, 'ws_setup');
  log(`GREETING_SOURCE=ws_setup GREETING_SEQUENCE=${claim.sequence} call=${callSid} emitida=${claim.allowed}`);
  if (!claim.allowed) return;

  const text = greeting(session, 'voice');
  addTurn(session.sessionId, { channel: 'whatsapp_voice', role: 'agent', text });
  record(session.sessionId, 'GREETING_SENT', {
    channel: 'whatsapp_voice',
    source: 'relay.handleSetup',
    sequence: claim.sequence,
    detail: 'Saudação contextual',
  });
  sendText(ws, text, { aborted: false });
}

async function handlePrompt(ws, msg) {
  const callSid = ws.callSid;
  const session = ws.sessionId ? getSession(ws.sessionId) : null;
  if (!session) return;

  // Só turnos FINAIS acionam o modelo — é o que evita duas respostas concorrentes.
  if (msg.last !== true) return;

  const utterance = (msg.voicePrompt || '').trim();
  if (!utterance) return;

  addTurn(session.sessionId, { channel: 'whatsapp_voice', role: 'customer', text: utterance });
  record(session.sessionId, 'VOICE_PROMPT', { channel: 'whatsapp_voice', detail: utterance.slice(0, 60) });
  log(`prompt · call=${callSid} · "${utterance.slice(0, 60)}"`);

  /* Depois do handoff a IA não fala mais — nem por voz. */
  if (session.handedOff) {
    record(session.sessionId, 'BOT_SUPPRESSED', { channel: 'whatsapp_voice', detail: 'Handoff já realizado' });
    return;
  }

  /* Cancela qualquer turno anterior ainda em voo. */
  const previous = inFlight.get(callSid);
  if (previous) previous.aborted = true;
  const turn = { aborted: false };
  inFlight.set(callSid, turn);

  let result;
  try {
    result = await respond({ session: getSession(session.sessionId), utterance, channel: 'voice' });
  } catch (err) {
    log('erro inesperado no agente:', err.message);
    result = {
      text: handoffAcknowledgement('voice'),
      handoff: { reason: 'ai_unavailable' },
      source: 'fallback',
      fallbackReason: String(err.message).slice(0, 120),
    };
  }

  if (turn.aborted) {
    log(`turno descartado (interrupt) · call=${callSid}`);
    return;
  }

  addTurn(session.sessionId, { channel: 'whatsapp_voice', role: 'agent', text: result.text });
  record(session.sessionId, 'VOICE_AI_REPLIED', {
    channel: 'whatsapp_voice',
    source: result.source,
    fallbackReason: result.fallbackReason || null,
    detail: result.text.slice(0, 60),
  });

  sendText(ws, result.text, turn);
  inFlight.delete(callSid);

  if (result.handoff) finish(ws, session.sessionId, result.handoff.reason);
}

/**
 * Encerra o atendimento da IA e devolve a chamada ao `<Connect action>`.
 *
 * O `end` vai DEPOIS do texto: o TTS termina de falar antes de transferir. O
 * `handoffData` é pequeno de propósito — quem monta os atributos completos da
 * task é a rota de handoff, que lê a CalllinkSession.
 */
function finish(ws, sessionId, reason) {
  markHandoff(sessionId, reason || 'customer_requested_human');
  const session = getSession(sessionId);
  updateSession(sessionId, { summary: buildSummary(session) });

  record(sessionId, 'HUMAN_HANDOFF_REQUESTED', {
    channel: 'whatsapp_voice',
    reason,
    detail: 'Cliente pediu atendimento humano',
  });

  log(`fim do atendimento IA · call=${ws.callSid} · motivo=${reason}`);
  sendEnd(ws, {
    reason: reason || 'human_handoff',
    calllinkSessionId: sessionId,
    journey: 'whatsapp_voice_flex',
  });
}

function handleInterrupt(ws, msg) {
  const turn = inFlight.get(ws.callSid);
  if (turn) turn.aborted = true;
  log(`interrupt · call=${ws.callSid} · ${msg.durationUntilInterruptMs || '?'}ms antes do corte`);
}

function handleDtmf(ws, msg) {
  const sessionId = ws.sessionId;
  if (!sessionId) return;
  log(`dtmf · call=${ws.callSid}`);

  // 0 continua sendo o atalho clássico para atendente — aceitamos, mas nunca
  // OFERECEMOS: a IA jamais diz "digite 0".
  if (msg.digit === '0') {
    const session = getSession(sessionId);
    if (session?.handedOff) return;
    const text = handoffAcknowledgement('voice');
    addTurn(sessionId, { channel: 'whatsapp_voice', role: 'agent', text });
    sendText(ws, text, { aborted: false });
    finish(ws, sessionId, 'dtmf_zero');
  }
}

function handleRelayError(ws, msg) {
  log(`erro do ConversationRelay · call=${ws.callSid} · ${msg.description || 'sem descrição'}`);
  if (ws.sessionId) {
    record(ws.sessionId, 'ERROR', {
      channel: 'whatsapp_voice',
      reason: msg.description || 'erro do ConversationRelay',
      detail: 'ConversationRelay',
    });
  }
}

/* ------------------------------------------------------------------ */
/* Servidor                                                            */
/* ------------------------------------------------------------------ */

/**
 * Anexa o WebSocket ao servidor HTTP existente — mesma porta, sem processo
 * concorrente. O upgrade só é aceito no path da Callink e com token válido;
 * upgrades de terceiros não são sequestrados.
 */
export function attachConversationRelay(httpServer) {
  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }

    if (url.pathname !== paths.ws) {
      // Não é nosso path — não sequestramos upgrades de terceiros.
      socket.destroy();
      return;
    }

    const check = verifyWsToken(Object.fromEntries(url.searchParams.entries()));
    if (!check.valid) {
      log(`upgrade REJEITADO: ${check.reason}`);
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.callSid = check.callSid;
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    log(`WebSocket conectado · call=${ws.callSid}`);

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }

      try {
        switch (msg.type) {
          case 'setup':
            handleSetup(ws, msg);
            break;
          case 'prompt':
            await handlePrompt(ws, msg);
            break;
          case 'interrupt':
            handleInterrupt(ws, msg);
            break;
          case 'dtmf':
            handleDtmf(ws, msg);
            break;
          case 'error':
            handleRelayError(ws, msg);
            break;
          default:
            log(`tipo não tratado: ${msg.type}`);
        }
      } catch (err) {
        // Nada aqui pode derrubar a chamada — o <Connect action> assume.
        log(`erro tratando "${msg.type}":`, err.message);
      }
    });

    ws.on('close', (code) => {
      log(`WebSocket fechado · call=${ws.callSid} · code=${code}`);
      inFlight.delete(ws.callSid);
      // NÃO encerramos a jornada: a rota de handoff ainda vai consultá-la para
      // montar os atributos da task.
    });

    ws.on('error', (err) => log(`erro no WebSocket · call=${ws.callSid} · ${err.message}`));
  });

  return { wss };
}

/** Limpa a instrumentação local. Usado pelo reset. */
export function clearDiagnostics() {
  inFlight.clear();
  return clearGuards();
}

export { sendText, sendEnd };
