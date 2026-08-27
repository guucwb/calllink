/**
 * Handoff para o Flex — os dois cenários passam por aqui.
 *
 *   Cenário 1 (chat)  Conversations → Flex Interactions API → TaskRouter → Flex
 *   Cenário 2 (voz)   ConversationRelay → <Connect action> → <Enqueue> → Flex
 *
 * Os atributos da task são montados por UMA função nos dois casos: é o que
 * garante que o agente veja o mesmo contexto, venha ele do Web Chat ou da voz.
 */

import { config } from './config.js';
import { client, twilioFetch, createInteraction, TR } from './twilio.js';
import { ensureRouting } from './routing.js';
import { recordCreated } from './resources.js';
import { record } from './events.js';
import { journeyLabel, journeyKey, attachFlex, markHandoff } from './sessions.js';
import { buildSummary, intentLabel } from './agent.js';
import { maskPhone } from './phone.js';

const log = (...a) => console.log(new Date().toISOString(), '[flex]', ...a);

/* ------------------------------------------------------------------ */
/* Atributos da task — fonte única para chat e voz                     */
/* ------------------------------------------------------------------ */

/**
 * Monta os atributos que viajam com a task.
 *
 * Tudo aqui vem do estado REAL da jornada — nada é hardcoded. O telefone vai
 * completo porque o Flex precisa dele para casar o contato; ele não aparece em
 * log, evento nem UI de operação.
 */
export function buildTaskAttributes(session, { channelType, callSid = null, conversationSid = null } = {}) {
  const summary = session.summary || buildSummary(session);

  return {
    /* Identificação exibida pelo Flex */
    name: session.customerName || 'Cliente Callink',
    from: session.customerPhone,
    channelType, // 'chat' | 'voice'
    direction: 'inbound',

    /* Vínculo da mídia — no voice é o call_sid que casa task e áudio */
    ...(callSid ? { call_sid: callSid, callSid } : {}),
    ...(conversationSid ? { conversationSid } : {}),

    /* Cenário — usado pelo filtro do workflow, pelo status e pelo reset */
    demo: 'calllink',
    demoScenario: config.demo.scenario,
    demoProject: config.demo.prefix,

    /* A jornada — o coração desta demo */
    calllinkSessionId: session.sessionId,
    customerName: session.customerName,
    customerPhone: session.customerPhone,
    originChannel: session.originChannel,
    currentChannel: session.currentChannel,
    journey: journeyKey(session),
    journeyLabel: journeyLabel(session),
    intent: session.intent,
    intentLabel: intentLabel(session.intent),
    reason: intentLabel(session.intent),
    summary,
    handoffReason: session.handoffReason,

    /* Últimas falas, para o agente entrar no assunto sem ler tudo */
    transcriptPreview: session.transcript
      .slice(-6)
      .map((t) => `${t.role === 'customer' ? 'C' : 'IA'} (${t.channel}): ${String(t.text).slice(0, 90)}`)
      .join(' | ')
      .slice(0, 900),

    /* Perfil consumido nativamente pelo Flex */
    customers: {
      name: session.customerName || 'Cliente Callink',
      phone: session.customerPhone,
      customer_id: session.sessionId,
    },

    /* Procedência: a IA é externa; o transporte e o roteamento são Twilio */
    aiProvider: 'external (OpenAI)',
    voiceOrchestration: 'Twilio ConversationRelay',
    dataDisclaimer: 'Dados de negócio simulados para demonstração.',
  };
}

/* ------------------------------------------------------------------ */
/* Cenário 1 — handoff de CHAT via Interactions API                    */
/* ------------------------------------------------------------------ */

/**
 * Cria a Interaction reutilizando a Conversation REAL do Web Chat.
 *
 * `media_channel_sid` é o que faz o agente entrar na MESMA conversa: as
 * mensagens dele saem por ela e chegam ao cliente no chat. Nada é simulado.
 */
export async function handoffChatToFlex(session, { reason = 'customer_requested_human', log: l = log } = {}) {
  const conversationSid = session.web.conversationSid;
  if (!conversationSid) {
    throw new Error('Sessão sem Conversation de Web Chat — handoff abortado para não gerar task órfã.');
  }

  markHandoff(session.sessionId, reason);
  session.summary = buildSummary(session);

  const routing = await ensureRouting({ log: () => {} });
  const attributes = buildTaskAttributes(session, { channelType: 'chat', conversationSid });

  const interaction = await createInteraction({
    channel: {
      type: 'chat',
      initiated_by: 'customer',
      properties: { media_channel_sid: conversationSid },
    },
    routing: {
      properties: {
        workspace_sid: config.twilio.workspaceSid,
        workflow_sid: routing.workflowSid,
        task_channel_unique_name: 'chat',
        attributes,
      },
    },
  });

  const taskSid = interaction?.routing?.properties?.sid || null;
  const channelSid = interaction?.channel?.sid || null;

  attachFlex(session.sessionId, {
    interactionSid: interaction.sid,
    interactionChannelSid: channelSid,
    taskSid,
  });

  record(session.sessionId, 'FLEX_INTERACTION_CREATED', {
    interactionSid: interaction.sid,
    channel: 'web',
    detail: interaction.sid,
  });
  if (taskSid) {
    record(session.sessionId, 'TASK_CREATED', {
      taskSid,
      channel: 'web',
      attributeCount: Object.keys(attributes).length,
      detail: taskSid,
    });
  }

  l(`✓ Interaction ${interaction.sid} · task ${taskSid} · conversation ${conversationSid}`);

  await recordCreated('interactions', { sid: interaction.sid, conversationSid });
  if (taskSid) await recordCreated('tasks', { sid: taskSid, interactionSid: interaction.sid });

  const verification = await verifyTaskAttributes(taskSid);
  if (!verification.ok) l(`⚠ Atributos ausentes na task: ${verification.missing.join(', ')}`);

  return { interaction, taskSid, channelSid, verification, attributes };
}

/* ------------------------------------------------------------------ */
/* Verificação pós-criação                                             */
/* ------------------------------------------------------------------ */

/** Relê a task na API e confere os atributos que o agente precisa ver. */
export async function verifyTaskAttributes(taskSid) {
  if (!taskSid) return { ok: false, missing: ['taskSid'], attributes: null };

  try {
    const task = await client.taskrouter.v1.workspaces(config.twilio.workspaceSid).tasks(taskSid).fetch();
    const a = JSON.parse(task.attributes || '{}');

    const required = ['calllinkSessionId', 'customerName', 'journey', 'intent', 'summary', 'originChannel', 'currentChannel'];
    const missing = required.filter((k) => !a[k]);

    return {
      ok: missing.length === 0,
      missing,
      attributes: a,
      assignmentStatus: task.assignmentStatus,
      queue: task.taskQueueFriendlyName,
    };
  } catch (err) {
    return { ok: false, missing: ['fetch'], error: String(err.message).slice(0, 120), attributes: null };
  }
}

/* ------------------------------------------------------------------ */
/* Observação da task (polling)                                        */
/* ------------------------------------------------------------------ */

/**
 * Acompanha a task e registra TASK_RESERVED / AGENT_ACCEPTED na timeline.
 *
 * Por que polling e não Event Streams: assinar Event Streams alteraria
 * configuração GLOBAL de uma conta compartilhada. Polling é local, descartável
 * e não deixa rastro.
 */
const watching = new Set();

export function watchTask(sessionId, taskSid, { timeoutMs = 300000, intervalMs = 2500 } = {}) {
  if (!sessionId || !taskSid || watching.has(taskSid)) return;
  watching.add(taskSid);

  const deadline = Date.now() + timeoutMs;

  const tick = async () => {
    if (Date.now() > deadline) {
      watching.delete(taskSid);
      return;
    }
    try {
      const t = await twilioFetch(`${TR}/Tasks/${taskSid}`);

      if (t.assignment_status === 'reserved') {
        record(sessionId, 'TASK_RESERVED', { taskSid, detail: 'Aguardando o agente aceitar' }, { dedupeKey: taskSid });
      }
      if (t.assignment_status === 'assigned') {
        record(sessionId, 'AGENT_ACCEPTED', { taskSid, worker: t.worker_name || null, detail: t.worker_name || 'Agente' });
        watching.delete(taskSid);
        return;
      }
      if (['completed', 'canceled'].includes(t.assignment_status)) {
        watching.delete(taskSid);
        return;
      }
    } catch (err) {
      log(`erro observando ${taskSid}: ${String(err.message).slice(0, 90)}`);
    }
    setTimeout(tick, intervalMs).unref?.();
  };

  setTimeout(tick, 1200).unref?.();
}

export function stopWatching() {
  const n = watching.size;
  watching.clear();
  return n;
}

/* ------------------------------------------------------------------ */
/* Estado do Flex                                                      */
/* ------------------------------------------------------------------ */

/** Agentes disponíveis, consultados na Twilio. Cache curto. */
let cache = { at: 0, data: null };

export async function flexStatus() {
  if (Date.now() - cache.at < 8000 && cache.data) return cache.data;
  try {
    const ws = client.taskrouter.v1.workspaces(config.twilio.workspaceSid);
    const workers = await ws.workers.list({ limit: 50 });
    const available = workers.filter((w) => w.available);
    const data = {
      verified: true,
      checkedAt: new Date().toISOString(),
      workspaceSid: config.twilio.workspaceSid,
      workers: workers.length,
      agentsAvailable: available.length,
      agentNames: available.map((w) => w.friendlyName),
    };
    cache = { at: Date.now(), data };
    return data;
  } catch (err) {
    return { verified: false, error: String(err.message).slice(0, 120), checkedAt: new Date().toISOString() };
  }
}

export { maskPhone };
