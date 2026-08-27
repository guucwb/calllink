/**
 * Event model da demo Callink.
 *
 * Uma fonte de verdade por JORNADA (sessionId), append-only, ordenada e
 * idempotente. O Control Center PROJETA estes eventos — não guarda estado
 * próprio. Se um evento não aconteceu, nada na tela pode sugerir que aconteceu.
 *
 * Chaveado por `sessionId`, e não por CallSid, porque a unidade desta demo é a
 * jornada — que atravessa WhatsApp, Web e voz.
 *
 * Garantias:
 *   ordem        — `sequence` monotônica por sessão, `globalSequence` entre elas
 *   idempotência — `once` (uma vez por jornada) e `dedupeKey`
 *   associação   — todo evento carrega sessionId; sem ele, é descartado
 *   durabilidade — append em .calllink-state/events.jsonl, relido no boot
 */

import { appendFileSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const STATE_DIR = join(ROOT, '.calllink-state');
const LOG_FILE = join(STATE_DIR, 'events.jsonl');

/* ------------------------------------------------------------------ */
/* Catálogo                                                            */
/* ------------------------------------------------------------------ */

export const EVENT_TYPES = {
  /* WhatsApp */
  WHATSAPP_MESSAGE_RECEIVED: { once: false, label: 'WhatsApp message received' },
  SESSION_CREATED: { once: true, label: 'Session created' },
  INTENT_DETECTED: { once: false, label: 'Intent detected' },
  WHATSAPP_REPLY_SENT: { once: false, label: 'WhatsApp reply sent' },

  /* Cenário 1 — Web */
  WEB_INVITATION_SENT: { once: true, label: 'Web invitation sent' },
  WEB_SESSION_OPENED: { once: true, label: 'Web session opened' },
  WEB_CONVERSATION_CREATED: { once: true, label: 'Conversation created' },
  WEB_MESSAGE_RECEIVED: { once: false, label: 'Web message received' },
  WEB_AI_REPLIED: { once: false, label: 'AI replied' },

  /* Cenário 2 — WhatsApp Business Calling.
   *
   * Os dois primeiros são caminhos DIFERENTES e nunca devem ser confundidos:
   *   VOICE_CTA_SENT           action VOICE_CALL — o consumidor liga (principal)
   *   CALL_PERMISSION_REQUESTED action VOICE_CALL_REQUEST — o negócio liga depois
   */
  VOICE_CTA_SENT: { once: true, label: 'Voice Call CTA sent' },
  CALL_PERMISSION_REQUESTED: { once: true, label: 'Call permission request sent' },
  CALL_ICON_HINT_SENT: { once: true, label: 'Calling-icon hint sent (test path)' },
  WHATSAPP_CALL_INBOUND: { once: true, label: 'WhatsApp call inbound' },
  RELAY_CONNECTED: { once: true, label: 'ConversationRelay connected' },
  GREETING_SENT: { once: false, label: 'Greeting sent' },
  VOICE_PROMPT: { once: false, label: 'Customer spoke' },
  VOICE_AI_REPLIED: { once: false, label: 'AI replied (voice)' },

  /* Handoff */
  HUMAN_HANDOFF_REQUESTED: { once: true, label: 'Human handoff requested' },
  FLEX_INTERACTION_CREATED: { once: true, label: 'Flex Interaction created' },
  TASK_CREATED: { once: true, label: 'Task created' },
  TASK_RESERVED: { once: false, label: 'Task reserved' },
  AGENT_ACCEPTED: { once: true, label: 'Agent accepted' },
  AGENT_MESSAGE: { once: false, label: 'Agent message' },
  BOT_SUPPRESSED: { once: false, label: 'Bot suppressed after handoff' },

  /* Encerramento e falhas */
  CALL_COMPLETED: { once: true, label: 'Call completed' },
  SESSION_ENDED: { once: true, label: 'Session ended' },
  ERROR: { once: false, label: 'Error' },
  BLOCKED: { once: false, label: 'Blocked by external dependency' },
};

/* ------------------------------------------------------------------ */
/* Armazenamento                                                       */
/* ------------------------------------------------------------------ */

/** sessionId → { events: [], seq, seen: Set<string> } */
const bySession = new Map();
let globalSequence = 0;
let persist = true;

function bucket(sessionId) {
  let b = bySession.get(sessionId);
  if (!b) {
    b = { events: [], seq: 0, seen: new Set() };
    bySession.set(sessionId, b);
  }
  return b;
}

function writeLine(event) {
  if (!persist) return;
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    appendFileSync(LOG_FILE, JSON.stringify(event) + '\n', 'utf8');
  } catch {
    /* observabilidade nunca pode derrubar a jornada */
  }
}

/** Desliga a escrita em disco (usado pelos testes). */
export function setPersistence(on) {
  persist = Boolean(on);
}

/* ------------------------------------------------------------------ */
/* Escrita                                                             */
/* ------------------------------------------------------------------ */

/**
 * Registra um evento da jornada.
 *
 * @param {string} sessionId      obrigatório — sem ele o evento é descartado
 * @param {string} type           chave de EVENT_TYPES
 * @param {object} [metadata]     nunca deve conter telefone completo nem segredo
 * @param {{dedupeKey?:string}} [opts]
 */
export function record(sessionId, type, metadata = {}, opts = {}) {
  if (!sessionId) return { event: null, duplicate: false, reason: 'sessionId ausente' };
  const spec = EVENT_TYPES[type];
  if (!spec) return { event: null, duplicate: false, reason: `tipo desconhecido: ${type}` };

  const b = bucket(sessionId);

  const key = opts.dedupeKey ? `${type}::${opts.dedupeKey}` : spec.once ? type : null;
  if (key && b.seen.has(key)) {
    return { event: b.events.find((e) => e.type === type) || null, duplicate: true };
  }
  if (key) b.seen.add(key);

  const sequence = ++b.seq;
  const event = {
    eventId: `ev_${sessionId.slice(-10)}_${String(sequence).padStart(4, '0')}`,
    sessionId,
    sequence,
    globalSequence: ++globalSequence,
    timestamp: new Date().toISOString(),
    type,
    label: spec.label,
    channel: metadata.channel || null,
    metadata,
  };

  b.events.push(event);
  writeLine(event);
  return { event, duplicate: false };
}

export function eventsOf(sessionId) {
  const b = bySession.get(sessionId);
  if (!b) return [];
  return [...b.events].sort((a, z) => a.sequence - z.sequence);
}

/** Sessões conhecidas, da mais recente para a mais antiga. */
export function knownSessions() {
  return [...bySession.entries()]
    .map(([sessionId, b]) => ({ sessionId, first: b.events[0] }))
    .filter((x) => x.first)
    .sort((a, z) => z.first.globalSequence - a.first.globalSequence)
    .map((x) => x.sessionId);
}

/* ------------------------------------------------------------------ */
/* Projeção                                                            */
/* ------------------------------------------------------------------ */

const has = (evs, type) => evs.some((e) => e.type === type);
const last = (evs, type) => [...evs].reverse().find((e) => e.type === type) || null;

/**
 * Deriva o estágio da jornada a partir dos eventos. Função pura: mesma lista,
 * mesmo resultado — é isso que torna a demo reproduzível e o relatório honesto.
 */
export function projectJourney(sessionId) {
  const evs = eventsOf(sessionId);
  if (!evs.length) return null;

  const first = evs[0];
  const latest = evs[evs.length - 1];
  const intent = last(evs, 'INTENT_DETECTED');
  const task = last(evs, 'TASK_CREATED');
  const interaction = last(evs, 'FLEX_INTERACTION_CREATED');

  const voiceInvited =
    has(evs, 'VOICE_CTA_SENT') || has(evs, 'CALL_PERMISSION_REQUESTED') || has(evs, 'CALL_ICON_HINT_SENT');

  let stage = 'whatsapp';
  if (has(evs, 'WEB_INVITATION_SENT')) stage = 'invited_web';
  if (voiceInvited) stage = 'invited_voice';
  if (has(evs, 'WEB_SESSION_OPENED')) stage = 'web';
  if (has(evs, 'RELAY_CONNECTED')) stage = 'voice';
  if (has(evs, 'HUMAN_HANDOFF_REQUESTED')) stage = 'handoff';
  if (has(evs, 'TASK_CREATED')) stage = 'queued';
  if (has(evs, 'AGENT_ACCEPTED')) stage = 'agent';
  if (has(evs, 'SESSION_ENDED')) stage = 'ended';

  /* Só afirmamos continuidade quando o contexto REALMENTE viajou entre canais:
   * é preciso um segundo canal aberto E contexto capturado no WhatsApp. */
  const secondChannelOpen = has(evs, 'WEB_SESSION_OPENED') || has(evs, 'RELAY_CONNECTED');
  const contextPreserved = Boolean(secondChannelOpen && intent);

  return {
    sessionId,
    startedAt: first.timestamp,
    lastEventAt: latest.timestamp,
    stage,
    intent: intent?.metadata?.intent || null,
    scenario: first.metadata?.scenario || null,

    invitationSent: has(evs, 'WEB_INVITATION_SENT') || voiceInvited,
    /** Só o CTA `VOICE_CALL` conta como convite de voz do cenário 2. */
    voiceCtaSent: has(evs, 'VOICE_CTA_SENT'),
    callPermissionRequested: has(evs, 'CALL_PERMISSION_REQUESTED'),
    webOpened: has(evs, 'WEB_SESSION_OPENED'),
    conversationCreated: has(evs, 'WEB_CONVERSATION_CREATED'),
    relayConnected: has(evs, 'RELAY_CONNECTED'),
    greetingCount: evs.filter((e) => e.type === 'GREETING_SENT').length,
    handoffRequested: has(evs, 'HUMAN_HANDOFF_REQUESTED'),
    interactionSid: interaction?.metadata?.interactionSid || null,
    taskSid: task?.metadata?.taskSid || null,
    agentAccepted: has(evs, 'AGENT_ACCEPTED'),
    botSuppressions: evs.filter((e) => e.type === 'BOT_SUPPRESSED').length,
    blocked: evs.filter((e) => e.type === 'BLOCKED').map((e) => e.metadata?.reason).filter(Boolean),
    contextPreserved,

    eventCount: evs.length,
    timeline: evs.map((e) => ({
      eventId: e.eventId,
      sequence: e.sequence,
      at: e.timestamp,
      type: e.type,
      label: e.label,
      channel: e.channel,
      detail: e.metadata?.detail || null,
    })),
  };
}

export function projectAll(limit = 25) {
  return knownSessions().slice(0, limit).map(projectJourney).filter(Boolean);
}

/** Timeline achatada de todas as jornadas — o feed do Control Center. */
export function recentEvents(limit = 40) {
  const all = [];
  for (const b of bySession.values()) all.push(...b.events);
  return all.sort((a, z) => z.globalSequence - a.globalSequence).slice(0, limit).reverse();
}

/* ------------------------------------------------------------------ */
/* Persistência                                                        */
/* ------------------------------------------------------------------ */

export function loadFromDisk() {
  if (!existsSync(LOG_FILE)) return 0;
  let n = 0;
  try {
    for (const line of readFileSync(LOG_FILE, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const e = JSON.parse(line);
      if (!e.sessionId || !e.type) continue;
      const b = bucket(e.sessionId);
      if (b.events.some((x) => x.eventId === e.eventId)) continue;
      b.events.push(e);
      b.seq = Math.max(b.seq, e.sequence || 0);
      globalSequence = Math.max(globalSequence, e.globalSequence || 0);
      if (EVENT_TYPES[e.type]?.once) b.seen.add(e.type);
      n++;
    }
  } catch {
    /* histórico corrompido não pode impedir a demo de subir */
  }
  return n;
}

/** Apaga TODO o estado local. Não toca em nenhum recurso Twilio. */
export function clearAll() {
  const n = bySession.size;
  bySession.clear();
  globalSequence = 0;
  try {
    if (existsSync(STATE_DIR)) rmSync(STATE_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  return n;
}

export { LOG_FILE, STATE_DIR };
