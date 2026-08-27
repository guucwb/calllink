/**
 * Web Chat — Twilio Conversations de verdade, sem credencial no browser.
 *
 * Decisão de arquitetura: o navegador NÃO fala com a Twilio. Ele fala só com
 * este backend, que é quem publica e lê na Conversation via REST. O cliente
 * recebe as mensagens por SSE.
 *
 *     browser ⇄ (fetch + SSE) ⇄ este backend ⇄ (REST) ⇄ Twilio Conversations
 *                                                              ▲
 *                                          agente do Flex ─────┘
 *
 * Por que não o Conversations JS SDK: ele exigiria emitir um Access Token no
 * frontend, o que significa criar API Key nesta conta compartilhada e expor um
 * JWT no browser. O chat continua sendo uma Conversation REAL — a mesma que a
 * Interaction do Flex usa como `media_channel_sid` — e o agente responde nela.
 *
 * O participante web é um participante de chat com `identity`. O participante
 * WhatsApp vive em OUTRA Conversation, de propósito: misturar bindings de
 * canais diferentes na mesma conversa acopla o que não deve ser acoplado. O que
 * viaja entre os canais é a CalllinkSession.
 */

import { config, urls } from './config.js';
import { conversationsService, conversationsApi } from './twilio.js';
import { record } from './events.js';
import { recordCreated } from './resources.js';
import { respond, greeting, buildSummary } from './agent.js';
import { handoffChatToFlex, watchTask } from './flex.js';
import { attachWeb, addTurn, updateSession, getSession } from './sessions.js';

const log = (...a) => console.log(new Date().toISOString(), '[webchat]', ...a);

const svc = () => conversationsService();

/** Autor usado pelo bot. O agente do Flex entra com a identity dele. */
export const BOT_AUTHOR = config.demo.botIdentity;

/* ------------------------------------------------------------------ */
/* Assinantes SSE                                                      */
/* ------------------------------------------------------------------ */

/** sessionId → Set<res> */
const subscribers = new Map();

export function subscribe(sessionId, res) {
  let set = subscribers.get(sessionId);
  if (!set) {
    set = new Set();
    subscribers.set(sessionId, set);
  }
  set.add(res);
  return () => {
    set.delete(res);
    if (!set.size) subscribers.delete(sessionId);
  };
}

/** Empurra um evento para o browser daquela jornada. */
export function push(sessionId, event) {
  const set = subscribers.get(sessionId);
  if (!set) return 0;
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  let n = 0;
  for (const res of set) {
    try {
      res.write(payload);
      n++;
    } catch {
      set.delete(res);
    }
  }
  return n;
}

export const subscriberCount = (sessionId) => subscribers.get(sessionId)?.size || 0;

export function clearSubscribers() {
  let n = 0;
  for (const set of subscribers.values()) {
    for (const res of set) {
      try {
        res.end();
        n++;
      } catch {
        /* ignore */
      }
    }
  }
  subscribers.clear();
  return n;
}

/* ------------------------------------------------------------------ */
/* Conversation do Web Chat                                            */
/* ------------------------------------------------------------------ */

/**
 * Cria (ou recupera) a Conversation do Web Chat desta jornada.
 *
 * Idempotente por sessão: abrir a página de novo não cria uma segunda
 * conversa. O webhook com escopo de conversa é criado aqui — ele existe só
 * para esta Conversation e some com ela, sem tocar em configuração global.
 */
export async function ensureWebConversation(session) {
  if (session.web.conversationSid) {
    return { conversationSid: session.web.conversationSid, created: false };
  }

  const identity = `calllink-web-${session.sessionId.slice(-8)}`;

  const conversation = await svc().conversations.create({
    friendlyName: `Callink Web · ${session.customerName || 'cliente'}`,
    uniqueName: `${config.demo.prefix}-${session.sessionId}`,
    attributes: JSON.stringify({
      demo: 'calllink',
      demoProject: config.demo.prefix,
      demoScenario: config.demo.scenario,
      calllinkSessionId: session.sessionId,
      channel: 'web',
      customerName: session.customerName,
      originChannel: session.originChannel,
      intent: session.intent,
    }),
  });

  const participant = await svc().conversations(conversation.sid).participants.create({ identity });

  /* Webhook com escopo desta conversa: é assim que as mensagens do AGENTE
   * chegam até nós e são reemitidas para o browser por SSE. */
  try {
    await conversationsApi.addConversationWebhook(conversation.sid, {
      url: urls.webConversation,
      filters: ['onMessageAdded'],
    });
  } catch (err) {
    log(`⚠ webhook da conversation não criado: ${String(err.message).slice(0, 120)}`);
  }

  attachWeb(session.sessionId, {
    conversationSid: conversation.sid,
    identity,
    participantSid: participant.sid,
  });

  record(session.sessionId, 'WEB_CONVERSATION_CREATED', {
    channel: 'web',
    conversationSid: conversation.sid,
    detail: conversation.sid,
  });
  await recordCreated('conversations', { sid: conversation.sid, source: 'web-chat', sessionId: session.sessionId });

  log(`conversation criada · ${conversation.sid} · sess=${session.sessionId}`);
  return { conversationSid: conversation.sid, created: true, identity };
}

/** Publica uma mensagem na Conversation e devolve o SID. */
async function publish(conversationSid, { author, body, attributes = {} }) {
  const msg = await svc()
    .conversations(conversationSid)
    .messages.create({
      author,
      body,
      attributes: JSON.stringify({ demo: 'calllink', ...attributes }),
    });
  return msg;
}

/* ------------------------------------------------------------------ */
/* Abertura da sessão web                                              */
/* ------------------------------------------------------------------ */

/**
 * Abre a jornada no Web Chat: cria a Conversation e emite a saudação
 * contextual — a que prova a continuidade.
 *
 * A saudação vem de `agent.greeting()`, a MESMA fonte usada pela voz. O
 * frontend não escreve saudação nenhuma.
 */
export async function openWebSession(session) {
  const { conversationSid, created } = await ensureWebConversation(session);

  record(session.sessionId, 'WEB_SESSION_OPENED', {
    channel: 'web',
    conversationSid,
    detail: 'Cliente abriu o chat',
  });
  updateSession(session.sessionId, { summary: buildSummary(session) });

  /* Saudação: só na criação da conversa. Recarregar a página relê o histórico
   * em vez de cumprimentar de novo. */
  if (created) {
    const text = greeting(session, 'web');
    const msg = await publish(conversationSid, {
      author: BOT_AUTHOR,
      body: text,
      attributes: { role: 'bot', greeting: true },
    });
    addTurn(session.sessionId, { channel: 'web', role: 'agent', text });
    record(session.sessionId, 'GREETING_SENT', {
      channel: 'web',
      source: 'webchat.openWebSession',
      messageSid: msg.sid,
      detail: 'Saudação contextual',
    });
    push(session.sessionId, { type: 'message', author: 'assistant', body: text, at: new Date().toISOString() });
  }

  return { conversationSid, created };
}

/* ------------------------------------------------------------------ */
/* Mensagem do cliente                                                 */
/* ------------------------------------------------------------------ */

/**
 * Recebe uma mensagem digitada no Web Chat.
 *
 * Depois do handoff a IA NÃO responde: a mensagem é publicada na Conversation
 * (o agente precisa vê-la) e nada mais. É a mesma trava do WhatsApp.
 */
export async function handleWebMessage(session, text) {
  const body = String(text || '').trim();
  if (!body) return { action: 'ignored', reason: 'mensagem vazia' };
  if (!session.web.conversationSid) return { action: 'ignored', reason: 'sessão sem conversation' };

  const msg = await publish(session.web.conversationSid, {
    author: session.web.identity,
    body,
    attributes: { role: 'customer' },
  });

  addTurn(session.sessionId, { channel: 'web', role: 'customer', text: body });
  record(session.sessionId, 'WEB_MESSAGE_RECEIVED', {
    channel: 'web',
    messageSid: msg.sid,
    detail: body.slice(0, 60),
  });

  /* Trava dura: depois do handoff quem fala é o humano. */
  if (session.handedOff) {
    record(session.sessionId, 'BOT_SUPPRESSED', { channel: 'web', detail: 'Handoff já realizado' });
    return { action: 'forwarded_to_agent', messageSid: msg.sid };
  }

  const result = await respond({ session: getSession(session.sessionId), utterance: body, channel: 'web' });

  const reply = await publish(session.web.conversationSid, {
    author: BOT_AUTHOR,
    body: result.text,
    attributes: { role: 'bot', source: result.source },
  });
  addTurn(session.sessionId, { channel: 'web', role: 'agent', text: result.text });
  record(session.sessionId, 'WEB_AI_REPLIED', {
    channel: 'web',
    source: result.source,
    fallbackReason: result.fallbackReason || null,
    messageSid: reply.sid,
    detail: result.text.slice(0, 60),
  });
  push(session.sessionId, {
    type: 'message',
    author: 'assistant',
    body: result.text,
    at: new Date().toISOString(),
  });

  if (!result.handoff) return { action: 'replied', source: result.source, messageSid: reply.sid };

  /* ---------- Handoff real para o Flex ---------- */
  record(session.sessionId, 'HUMAN_HANDOFF_REQUESTED', {
    channel: 'web',
    reason: result.handoff.reason,
    detail: 'Cliente pediu atendimento humano',
  });
  push(session.sessionId, { type: 'handoff', status: 'requested', at: new Date().toISOString() });

  try {
    const handoff = await handoffChatToFlex(getSession(session.sessionId), { reason: result.handoff.reason });
    if (handoff.taskSid) watchTask(session.sessionId, handoff.taskSid);
    push(session.sessionId, { type: 'handoff', status: 'queued', at: new Date().toISOString() });
    return {
      action: 'handed_off',
      interactionSid: handoff.interaction.sid,
      taskSid: handoff.taskSid,
      verification: handoff.verification,
    };
  } catch (err) {
    record(session.sessionId, 'ERROR', {
      channel: 'web',
      reason: String(err.message).slice(0, 160),
      detail: 'Falha no handoff para o Flex',
    });
    const aviso =
      'Tive um problema para chamar o especialista agora. Já registrei o seu contexto e vamos retomar em instantes.';
    await publish(session.web.conversationSid, { author: BOT_AUTHOR, body: aviso, attributes: { role: 'bot' } });
    push(session.sessionId, { type: 'message', author: 'assistant', body: aviso, at: new Date().toISOString() });
    return { action: 'handoff_failed', reason: String(err.message).slice(0, 160) };
  }
}

/* ------------------------------------------------------------------ */
/* Mensagens vindas da Conversation (agente do Flex)                   */
/* ------------------------------------------------------------------ */

/**
 * Webhook com escopo da conversa.
 *
 * Só nos interessa uma coisa aqui: mensagem cujo autor NÃO é o bot nem o
 * participante web — ou seja, o agente humano. Ela é empurrada para o browser
 * por SSE, que é o que fecha o ciclo "agente responde e o cliente vê no chat".
 */
export async function handleConversationWebhook(payload, session) {
  const author = payload.Author || '';
  const body = payload.Body || '';

  if (payload.EventType && payload.EventType !== 'onMessageAdded') {
    return { action: 'ignored', reason: `evento ${payload.EventType}` };
  }
  if (!session) return { action: 'ignored', reason: 'sem sessão para a conversation' };
  if (author === BOT_AUTHOR || author === session.web.identity) {
    return { action: 'ignored', reason: 'eco do próprio bot ou do cliente' };
  }
  if (!body) return { action: 'ignored', reason: 'mensagem sem corpo' };

  addTurn(session.sessionId, { channel: 'web', role: 'human_agent', text: body });
  record(session.sessionId, 'AGENT_MESSAGE', {
    channel: 'web',
    author,
    messageSid: payload.MessageSid,
    detail: body.slice(0, 60),
  });
  push(session.sessionId, { type: 'message', author: 'agent', body, at: new Date().toISOString() });

  log(`mensagem do agente · sess=${session.sessionId} · "${body.slice(0, 40)}"`);
  return { action: 'delivered_to_web', messageSid: payload.MessageSid };
}

/* ------------------------------------------------------------------ */
/* Histórico                                                           */
/* ------------------------------------------------------------------ */

/** Histórico da Conversation, já normalizado para o frontend. */
export async function conversationHistory(session, { limit = 50 } = {}) {
  if (!session.web.conversationSid) return [];
  const messages = await svc().conversations(session.web.conversationSid).messages.list({ limit });
  return messages.map((m) => ({
    sid: m.sid,
    author: m.author === BOT_AUTHOR ? 'assistant' : m.author === session.web.identity ? 'customer' : 'agent',
    body: m.body,
    at: m.dateCreated?.toISOString?.() || null,
  }));
}
