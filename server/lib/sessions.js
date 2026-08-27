/**
 * CalllinkSession — a identidade LÓGICA da jornada.
 *
 * Esta é a peça central da demo. O cliente começa no WhatsApp e pode migrar
 * para Web Chat ou para voz; cada canal é uma INTERAÇÃO relacionada, não um
 * acoplamento. A sessão é o que costura tudo:
 *
 *     CalllinkSession
 *           ├── whatsapp   { conversationSid, address }
 *           ├── web        { conversationSid, identity }
 *           ├── voice      { callSid }
 *           └── flex       { interactionSid, taskSid }
 *
 * Deliberadamente NÃO forçamos WhatsApp e Web na mesma Conversation: isso
 * acoplaria participantes de canais diferentes. O que viaja entre canais é o
 * CONTEXTO, e ele mora aqui.
 *
 * Em memória por decisão — a sessão vive o tempo da demonstração. O que precisa
 * sobreviver a restart é a timeline de eventos (events.js).
 *
 * Telefone completo existe SÓ aqui, em memória. Tudo que sai (log, UI, evento,
 * atributo de task, token) usa a forma mascarada.
 */

import { randomUUID, randomBytes } from 'node:crypto';
import { identityKey, normalizePhone, maskPhone } from './phone.js';

/** sessionId → sessão */
const sessions = new Map();
/**
 * chave de IDENTIDADE do telefone → sessionId (a sessão ATIVA daquele número)
 *
 * A chave vem de `phone.identityKey`, que é a mesma definição de "mesma linha"
 * usada por `samePhone`. É isso que faz o WhatsApp entregar o número na forma
 * de 8 dígitos e a jornada ainda ser encontrada — sem inventar equivalência
 * entre linhas diferentes.
 */
const byPhone = new Map();
/** conversationSid → sessionId */
const byConversation = new Map();
/** callSid → sessionId */
const byCall = new Map();

const now = () => new Date().toISOString();

/* ------------------------------------------------------------------ */
/* Criação e busca                                                     */
/* ------------------------------------------------------------------ */

/**
 * Cria a sessão da jornada.
 *
 * @param {{customerPhone:string, customerName?:string, originChannel?:string}} data
 */
export function createSession({ customerPhone, customerName = null, originChannel = 'whatsapp' } = {}) {
  const sessionId = `cls_${randomUUID().replace(/-/g, '').slice(0, 20)}`;

  const session = {
    sessionId,
    customerPhone: normalizePhone(customerPhone),
    customerName,
    intent: null,
    summary: null,
    originChannel,
    currentChannel: originChannel,
    createdAt: now(),
    updatedAt: now(),

    /* Interações por canal — relacionadas, não acopladas. */
    whatsapp: { conversationSid: null, address: null, messages: 0 },
    web: { conversationSid: null, identity: null, openedAt: null, participantSid: null },
    voice: { callSid: null, connectedAt: null },
    flex: { interactionSid: null, interactionChannelSid: null, taskSid: null, acceptedAt: null },

    /* Jornada percorrida, na ordem — vira `journey` no atributo da task. */
    channelPath: [originChannel],

    /* Transcrição unificada: { channel, role, text, at } */
    transcript: [],

    /**
     * Depois do handoff a IA se cala DEFINITIVAMENTE, em qualquer canal.
     * Um único booleano, consultado por webchat.js e por relay.js.
     */
    handedOff: false,
    handoffReason: null,
    handoffAt: null,

    /* Token de migração para o Web Chat (só o digest e a validade). */
    webToken: null,

    ended: false,
    endedAt: null,
  };

  sessions.set(sessionId, session);
  const key = identityKey(customerPhone);
  if (key) byPhone.set(key, sessionId);
  return session;
}

export const getSession = (sessionId) => sessions.get(sessionId) || null;

/** Sessão ATIVA de um telefone (a última criada e não encerrada). */
export function findByPhone(phone) {
  const key = identityKey(phone);
  if (!key) return null;
  const id = byPhone.get(key);
  const s = id ? sessions.get(id) : null;
  return s && !s.ended ? s : null;
}

export function findByConversation(conversationSid) {
  const id = byConversation.get(conversationSid);
  return id ? sessions.get(id) || null : null;
}

export function findByCall(callSid) {
  const id = byCall.get(callSid);
  return id ? sessions.get(id) || null : null;
}

/** Recupera a sessão do telefone ou cria uma nova. Nunca duplica por número. */
export function getOrCreateByPhone({ customerPhone, customerName = null, originChannel = 'whatsapp' }) {
  const existing = findByPhone(customerPhone);
  if (existing) return { session: existing, created: false };
  return { session: createSession({ customerPhone, customerName, originChannel }), created: true };
}

/* ------------------------------------------------------------------ */
/* Atualização                                                         */
/* ------------------------------------------------------------------ */

/** Aplica só campos não vazios — nunca apaga contexto já capturado. */
export function updateSession(sessionId, patch = {}) {
  const s = sessions.get(sessionId);
  if (!s) return null;
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined || v === '') continue;
    s[k] = v;
  }
  s.updatedAt = now();
  return s;
}

/** Vincula a Conversation do WhatsApp à sessão. */
export function attachWhatsApp(sessionId, { conversationSid, address }) {
  const s = sessions.get(sessionId);
  if (!s) return null;
  s.whatsapp.conversationSid = conversationSid || s.whatsapp.conversationSid;
  s.whatsapp.address = address || s.whatsapp.address;
  if (conversationSid) byConversation.set(conversationSid, sessionId);
  s.updatedAt = now();
  return s;
}

/** Vincula a Conversation do Web Chat e registra a mudança de canal. */
export function attachWeb(sessionId, { conversationSid, identity, participantSid }) {
  const s = sessions.get(sessionId);
  if (!s) return null;
  s.web.conversationSid = conversationSid || s.web.conversationSid;
  s.web.identity = identity || s.web.identity;
  s.web.participantSid = participantSid || s.web.participantSid;
  s.web.openedAt = s.web.openedAt || now();
  if (conversationSid) byConversation.set(conversationSid, sessionId);
  switchChannel(sessionId, 'web');
  return s;
}

/** Vincula a chamada de voz e registra a mudança de canal. */
export function attachVoice(sessionId, { callSid }) {
  const s = sessions.get(sessionId);
  if (!s) return null;
  s.voice.callSid = callSid || s.voice.callSid;
  s.voice.connectedAt = s.voice.connectedAt || now();
  if (callSid) byCall.set(callSid, sessionId);
  switchChannel(sessionId, 'whatsapp_voice');
  return s;
}

export function attachFlex(sessionId, { interactionSid, interactionChannelSid, taskSid }) {
  const s = sessions.get(sessionId);
  if (!s) return null;
  s.flex.interactionSid = interactionSid || s.flex.interactionSid;
  s.flex.interactionChannelSid = interactionChannelSid || s.flex.interactionChannelSid;
  s.flex.taskSid = taskSid || s.flex.taskSid;
  s.updatedAt = now();
  return s;
}

/** Registra a troca de canal, sem repetir o canal atual no caminho. */
export function switchChannel(sessionId, channel) {
  const s = sessions.get(sessionId);
  if (!s || !channel) return null;
  if (s.currentChannel !== channel) {
    s.currentChannel = channel;
    if (s.channelPath[s.channelPath.length - 1] !== channel) s.channelPath.push(channel);
  }
  s.updatedAt = now();
  return s;
}

/** Acrescenta um turno à transcrição unificada da jornada. */
export function addTurn(sessionId, { channel, role, text }) {
  const s = sessions.get(sessionId);
  if (!s || !text) return null;
  s.transcript.push({ channel, role, text: String(text), at: now() });
  // O handoffData do ConversationRelay precisa ser pequeno — limite defensivo.
  if (s.transcript.length > 60) s.transcript.splice(0, s.transcript.length - 60);
  if (channel === 'whatsapp') s.whatsapp.messages += 1;
  s.updatedAt = now();
  return s;
}

/**
 * Marca o handoff. A partir daqui a IA não responde em NENHUM canal.
 * Idempotente: chamar duas vezes não reabre nem reescreve o motivo original.
 */
export function markHandoff(sessionId, reason) {
  const s = sessions.get(sessionId);
  if (!s) return null;
  if (s.handedOff) return s;
  s.handedOff = true;
  s.handoffReason = reason || 'human_requested';
  s.handoffAt = now();
  s.updatedAt = now();
  return s;
}

export function endSession(sessionId, reason) {
  const s = sessions.get(sessionId);
  if (!s) return null;
  s.ended = true;
  s.endedAt = now();
  s.endReason = reason || null;
  const key = identityKey(s.customerPhone);
  if (key && byPhone.get(key) === sessionId) byPhone.delete(key);
  return s;
}

/* ------------------------------------------------------------------ */
/* Token de migração para o Web Chat                                   */
/* ------------------------------------------------------------------ */

/**
 * Gera o token opaco que vai na URL do convite.
 *
 * NENHUMA informação pessoal viaja na query string: o token é aleatório e a
 * resolução para a sessão acontece só no servidor. Curta duração e uso
 * controlado — ver `resolveWebToken`.
 *
 * A assinatura HMAC vive em tokens.js; aqui guardamos apenas a validade e o
 * vínculo com a sessão.
 */
export function issueWebToken(sessionId, { ttlMs = 30 * 60 * 1000 } = {}) {
  const s = sessions.get(sessionId);
  if (!s) return null;
  const nonce = randomBytes(16).toString('hex');
  s.webToken = {
    nonce,
    issuedAt: Date.now(),
    expiresAt: Date.now() + ttlMs,
    usedAt: null,
  };
  s.updatedAt = now();
  return s.webToken;
}

/**
 * Resolve um nonce para a sessão.
 *
 * O token pode ser reaberto (o cliente pode recarregar a página durante a
 * demo), mas não pode ser aceito depois de expirado.
 */
export function resolveWebToken(sessionId, nonce) {
  const s = sessions.get(sessionId);
  if (!s || !s.webToken) return { ok: false, reason: 'sessão sem token emitido' };
  if (s.webToken.nonce !== nonce) return { ok: false, reason: 'nonce divergente' };
  if (Date.now() > s.webToken.expiresAt) return { ok: false, reason: 'token expirado' };
  s.webToken.usedAt = s.webToken.usedAt || now();
  return { ok: true, session: s };
}

/* ------------------------------------------------------------------ */
/* Projeções                                                           */
/* ------------------------------------------------------------------ */

/** Rótulo da jornada, no formato usado pelo Flex e pelo Control Center. */
export function journeyLabel(session) {
  const nomes = { whatsapp: 'WhatsApp', web: 'Web', whatsapp_voice: 'WhatsApp Voice', voice: 'Voice' };
  return session.channelPath.map((c) => nomes[c] || c).join(' → ');
}

/** Chave de jornada usada em atributos de task. */
export function journeyKey(session) {
  return [...session.channelPath, 'flex'].join('_');
}

/**
 * Contexto que a IA recebe — em qualquer canal, é exatamente este.
 * Ter uma única função evita que Web e voz divirjam sobre o que "sabem".
 */
export function aiContext(session) {
  return {
    sessionId: session.sessionId,
    customerName: session.customerName,
    intent: session.intent,
    summary: session.summary,
    originChannel: session.originChannel,
    currentChannel: session.currentChannel,
    journey: journeyLabel(session),
    whatsappMessages: session.transcript
      .filter((t) => t.channel === 'whatsapp')
      .slice(-8)
      .map((t) => `${t.role === 'customer' ? 'Cliente' : 'Assistente'}: ${t.text}`),
    handedOff: session.handedOff,
  };
}

/** Visão SEM telefone completo — a única forma que pode sair do servidor. */
export function safeSession(s) {
  if (!s) return null;
  return {
    sessionId: s.sessionId,
    customerPhone: maskPhone(s.customerPhone),
    customerName: s.customerName,
    intent: s.intent,
    summary: s.summary,
    originChannel: s.originChannel,
    currentChannel: s.currentChannel,
    journey: journeyLabel(s),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,

    whatsapp: { conversationSid: s.whatsapp.conversationSid, messages: s.whatsapp.messages },
    web: { conversationSid: s.web.conversationSid, identity: s.web.identity, openedAt: s.web.openedAt },
    voice: { callSid: s.voice.callSid, connectedAt: s.voice.connectedAt },
    flex: { ...s.flex },

    transcriptTurns: s.transcript.length,
    handedOff: s.handedOff,
    handoffReason: s.handoffReason,
    handoffAt: s.handoffAt,
    webTokenIssued: Boolean(s.webToken),
    webTokenExpiresAt: s.webToken ? new Date(s.webToken.expiresAt).toISOString() : null,
    ended: s.ended,
  };
}

export const allSessions = () => [...sessions.values()];
export const activeSessions = () => [...sessions.values()].filter((s) => !s.ended);

/** Limpa TODAS as sessões locais. Não toca em nenhum recurso Twilio. */
export function clearSessions() {
  const n = sessions.size;
  sessions.clear();
  byPhone.clear();
  byConversation.clear();
  byCall.clear();
  return n;
}
