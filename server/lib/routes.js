/**
 * Rotas HTTP da demo Callink.
 *
 * Tudo vive sob namespaces próprios (/webhooks/calllink, /voice/calllink,
 * /api/calllink, /calllink) para não colidir com as outras demos que já usam
 * este mesmo túnel.
 *
 * O que preserva a chamada no cenário 2: `<Connect action>`. Quando o
 * ConversationRelay encerra com `{type:'end'}`, a Twilio faz POST em
 * /voice/calllink/handoff com o MESMO CallSid, e o TwiML devolvido continua a
 * ligação com `<Enqueue>`. Nenhuma chamada nova é originada.
 */

import Twilio from 'twilio';
import { config, paths, urls, publicConfig } from './config.js';
import { record, projectJourney, projectAll, recentEvents, eventsOf } from './events.js';
import { activeScenario, setScenario, SCENARIOS } from './scenario.js';
import { verifyHandoffToken } from './tokens.js';
import { buildInboundTwiml, buildEnqueueTwiml, buildApologyTwiml } from './twiml.js';
import { ensureRouting } from './routing.js';
import { maskPhone, normalizeWhatsApp } from './phone.js';
import { buildSummary, intentLabel } from './agent.js';
import { buildTaskAttributes, watchTask, flexStatus, verifyTaskAttributes } from './flex.js';
import { handleInboundMessage, inboundReadiness, templateStatus, evaluateVoiceCta } from './whatsapp.js';
import { callDiagnostics } from './relay.js';
import {
  openWebSession,
  handleWebMessage,
  handleConversationWebhook,
  conversationHistory,
  subscribe,
  push,
} from './webchat.js';
import {
  getSession,
  findByConversation,
  findByCall,
  findByPhone,
  resolveWebToken,
  attachVoice,
  updateSession,
  markHandoff,
  safeSession,
  allSessions,
  activeSessions,
  journeyLabel,
} from './sessions.js';

const log = (...a) => console.log(new Date().toISOString(), '[routes]', ...a);

/* ------------------------------------------------------------------ */
/* Validação de assinatura Twilio                                      */
/* ------------------------------------------------------------------ */

/**
 * Reconstrói a URL pública EXATA que a Twilio assinou. Atrás do túnel o host
 * local não serve — a assinatura é sobre PUBLIC_BASE_URL + originalUrl.
 */
const publicUrlFor = (req) => `${config.publicBaseUrl}${req.originalUrl}`;

function signatureIsValid(req) {
  const signature = req.get('X-Twilio-Signature');
  if (!signature) return false;
  return Twilio.validateRequest(config.twilio.authToken, signature, publicUrlFor(req), req.body || {});
}

/**
 * Middleware para webhooks de VOZ: responde TwiML válido quando rejeita, para
 * que uma chamada real nunca caia em silêncio.
 */
export function requireTwilioSignatureVoice(req, res, next) {
  if (signatureIsValid(req)) {
    req.twilioVerified = true;
    return next();
  }
  log(`assinatura INVÁLIDA em ${req.path} — rejeitada`);
  return res
    .status(403)
    .type('text/xml')
    .send(buildApologyTwiml('Desculpe, não foi possível validar esta requisição.'));
}

/** Middleware para webhooks de MENSAGEM: rejeita com 403 JSON. */
export function requireTwilioSignature(req, res, next) {
  if (signatureIsValid(req)) {
    req.twilioVerified = true;
    return next();
  }
  log(`assinatura INVÁLIDA em ${req.path} — rejeitada`);
  return res.status(403).json({ error: 'invalid_signature' });
}

/* ------------------------------------------------------------------ */
/* Registro                                                            */
/* ------------------------------------------------------------------ */

export function registerRoutes(app) {
  /* ================================================================ */
  /* WhatsApp inbound — início das duas jornadas                      */
  /* ================================================================ */

  app.post(paths.whatsappInbound, requireTwilioSignature, async (req, res) => {
    const payload = { ...req.body, ...req.query };

    // Responde rápido: a Twilio não deve esperar o bot terminar.
    res.sendStatus(200);

    if (payload.EventType && payload.EventType !== 'onMessageAdded') return;

    try {
      const result = await handleInboundMessage(payload, { log });
      if (result.action?.startsWith('invited')) {
        log(`✓ ${result.action} · sess=${result.sessionId}`);
      }
    } catch (err) {
      log('✗ erro no webhook de WhatsApp:', err.message);
    }
  });

  /* ================================================================ */
  /* Web Chat — Conversations real, sem credencial no browser         */
  /* ================================================================ */

  /**
   * Resolve o token opaco do convite e abre a jornada no Web Chat.
   *
   * Duas verificações independentes: a assinatura HMAC (o token não foi
   * forjado) e o nonce contra o emitido para aquela sessão (o token é o que
   * mandamos, e ainda vale).
   */
  app.post('/api/calllink/web/session', async (req, res) => {
    const token = String(req.body?.token || '');
    const check = verifyHandoffToken(token);
    if (!check.valid) {
      return res.status(401).json({ error: 'invalid_token', message: check.reason });
    }

    const resolved = resolveWebToken(check.sessionId, check.nonce);
    if (!resolved.ok) {
      return res.status(401).json({ error: 'invalid_token', message: resolved.reason });
    }

    try {
      const session = resolved.session;
      await openWebSession(session);
      const history = await conversationHistory(session);

      res.json({
        sessionId: session.sessionId,
        customerName: session.customerName,
        intent: session.intent,
        intentLabel: intentLabel(session.intent),
        journey: journeyLabel(session),
        originChannel: session.originChannel,
        summary: session.summary || buildSummary(session),
        handedOff: session.handedOff,
        messages: history,
      });
    } catch (err) {
      log('✗ erro abrindo sessão web:', err.message);
      res.status(500).json({ error: 'web_session_failed', message: String(err.message).slice(0, 160) });
    }
  });

  /** Mensagem digitada pelo cliente no Web Chat. */
  app.post('/api/calllink/web/message', async (req, res) => {
    const { sessionId, text } = req.body || {};
    const session = getSession(String(sessionId || ''));
    if (!session) return res.status(404).json({ error: 'session_not_found' });

    try {
      const result = await handleWebMessage(session, text);
      res.json(result);
    } catch (err) {
      log('✗ erro na mensagem web:', err.message);
      res.status(500).json({ error: 'message_failed', message: String(err.message).slice(0, 160) });
    }
  });

  /** Stream de mensagens para o browser (agente humano e IA). */
  app.get('/api/calllink/web/stream/:sessionId', (req, res) => {
    const session = getSession(req.params.sessionId);
    if (!session) return res.status(404).json({ error: 'session_not_found' });

    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    res.write(`data: ${JSON.stringify({ type: 'connected', at: new Date().toISOString() })}\n\n`);

    const unsubscribe = subscribe(session.sessionId, res);
    const keepAlive = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(keepAlive);
      unsubscribe();
    });
  });

  /**
   * Webhook com escopo das Conversations do Web Chat.
   *
   * É por aqui que a mensagem do AGENTE do Flex chega e vira SSE para o
   * browser. Sem isso o handoff seria só visual.
   */
  app.post(paths.webConversation, requireTwilioSignature, async (req, res) => {
    const payload = { ...req.body, ...req.query };
    res.sendStatus(200);

    try {
      const session = findByConversation(payload.ConversationSid);
      await handleConversationWebhook(payload, session);
    } catch (err) {
      log('✗ erro no webhook da conversation:', err.message);
    }
  });

  /* ================================================================ */
  /* Voz — WhatsApp Business Calling + ConversationRelay              */
  /* ================================================================ */

  /**
   * Chamada entrando.
   *
   * No cenário 2 ela vem do WhatsApp: o sender roteia para o TwiML App da
   * Callink, que aponta para cá. Recuperamos a jornada pelo telefone de origem
   * — é assim que o contexto do WhatsApp acompanha a ligação.
   */
  app.post(paths.voiceInbound, requireTwilioSignatureVoice, (req, res) => {
    const { CallSid, From, To } = req.body || {};
    log(`inbound · call=${CallSid} · de=${maskPhone(From)} · para=${maskPhone(To)}`);

    try {
      const session = findByPhone(From);

      if (session) {
        attachVoice(session.sessionId, { callSid: CallSid });
        record(session.sessionId, 'WHATSAPP_CALL_INBOUND', {
          channel: 'whatsapp_voice',
          callSid: CallSid,
          fromMasked: maskPhone(From),
          detail: 'Chamada recebida',
        });
      } else {
        log(`⚠ chamada sem jornada correspondente para ${maskPhone(From)}`);
      }

      res.type('text/xml').send(buildInboundTwiml({ callSid: CallSid, sessionId: session?.sessionId || null }));
    } catch (err) {
      log('✗ erro no inbound de voz:', err.message);
      res.type('text/xml').send(buildApologyTwiml());
    }
  });

  /**
   * Handoff de voz — devolve a MESMA chamada para o Flex.
   *
   * Chamado pela Twilio quando o ConversationRelay encerra. O CallSid é o
   * mesmo; `<Enqueue>` mantém a ligação viva até o agente aceitar.
   */
  app.post(paths.voiceHandoff, requireTwilioSignatureVoice, async (req, res) => {
    const { CallSid, From, To, HandoffData, CallStatus } = req.body || {};
    log(`handoff · call=${CallSid} · status=${CallStatus || 'n/d'}`);

    let handoff = {};
    try {
      handoff = HandoffData ? JSON.parse(HandoffData) : {};
    } catch {
      handoff = {};
    }

    try {
      const session =
        (handoff.calllinkSessionId && getSession(handoff.calllinkSessionId)) || findByCall(CallSid) || null;

      if (!session) {
        // Sem jornada não temos contexto para entregar. Enfileirar uma task
        // vazia seria pior que dizer a verdade para a pessoa.
        log('handoff sem jornada — encerrando com aviso');
        return res
          .type('text/xml')
          .send(
            buildApologyTwiml(
              'Não consegui recuperar o contexto do seu atendimento. Por favor, envie uma mensagem para retomarmos.'
            )
          );
      }

      /* Idempotente: se o Relay já marcou, isto não sobrescreve o motivo. */
      markHandoff(session.sessionId, handoff.reason || 'human_handoff');
      updateSession(session.sessionId, { summary: buildSummary(session) });

      const routing = await ensureRouting({ log: () => {} });
      const attributes = buildTaskAttributes(getSession(session.sessionId), {
        channelType: 'voice',
        callSid: CallSid,
      });

      const twiml = buildEnqueueTwiml({
        workflowSid: routing.workflowSid,
        taskAttributes: attributes,
        priority: 10,
        timeout: config.twilio.taskTimeout,
      });

      record(session.sessionId, 'TASK_CREATED', {
        channel: 'whatsapp_voice',
        callSid: CallSid,
        workflowSid: routing.workflowSid,
        attributeCount: Object.keys(attributes).length,
        detail: 'Enfileirada no TaskRouter',
      });

      log(`enfileirado · call=${CallSid} · workflow=${routing.workflowSid} · sess=${session.sessionId}`);
      res.type('text/xml').send(twiml);

      /* A task é criada pelo <Enqueue>, então descobrimos o SID observando o
       * workspace — é o que alimenta TASK_RESERVED / AGENT_ACCEPTED. */
      watchVoiceTask(session.sessionId, CallSid);
    } catch (err) {
      log('✗ erro no handoff de voz:', err.message);
      res
        .type('text/xml')
        .send(
          buildApologyTwiml(
            'Desculpe, não consegui transferir sua ligação agora. Por favor, tente novamente em instantes.'
          )
        );
    }
  });

  /** Status callback da chamada. */
  app.post(paths.voiceStatus, (req, res) => {
    const { CallSid, CallStatus } = req.body || {};
    const session = findByCall(CallSid);
    if (session && ['completed', 'busy', 'failed', 'no-answer', 'canceled'].includes(CallStatus)) {
      record(session.sessionId, 'CALL_COMPLETED', {
        channel: 'whatsapp_voice',
        callSid: CallSid,
        status: CallStatus,
        detail: CallStatus,
      });
    }
    res.sendStatus(204);
  });

  /* ================================================================ */
  /* API do Control Center                                            */
  /* ================================================================ */

  app.get('/api/calllink/config', (_req, res) => res.json(publicConfig()));

  app.get('/api/calllink/scenario', (_req, res) =>
    res.json({ active: activeScenario(), available: Object.values(SCENARIOS) })
  );

  app.post('/api/calllink/scenario', (req, res) => {
    const result = setScenario(req.body?.scenario);
    if (!result.ok) return res.status(400).json({ error: 'invalid_scenario', message: result.reason });
    log(`cenário ativo: ${result.scenario.key} (${result.scenario.label})`);
    res.json({ active: result.scenario });
  });

  app.get('/api/calllink/sessions', (_req, res) =>
    res.json({
      sessions: allSessions().slice(-20).map(safeSession).reverse(),
      active: activeSessions().length,
    })
  );

  app.get('/api/calllink/sessions/:sessionId', (req, res) => {
    const s = getSession(req.params.sessionId);
    if (!s) return res.status(404).json({ error: 'not_found' });
    res.json({ session: safeSession(s), journey: projectJourney(s.sessionId) });
  });

  app.get('/api/calllink/journeys', (req, res) =>
    res.json({ journeys: projectAll(Math.min(50, Number(req.query.limit) || 25)) })
  );

  app.get('/api/calllink/events', (req, res) =>
    res.json({ events: recentEvents(Math.min(200, Number(req.query.limit) || 40)) })
  );

  app.get('/api/calllink/events/:sessionId', (req, res) =>
    res.json({ events: eventsOf(req.params.sessionId) })
  );

  app.get('/api/calllink/flex-status', async (_req, res) => res.json(await flexStatus()));

  /**
   * Prontidão do ambiente, com evidência real da Twilio. É o que o Control
   * Center pinta como READY/BLOCKED — nunca por inferência do frontend.
   */
  app.get('/api/calllink/readiness', async (_req, res) => {
    const [whatsapp, flex, voiceCta] = await Promise.all([
      inboundReadiness().catch((e) => ({ ok: false, issues: [String(e.message).slice(0, 120)] })),
      flexStatus(),
      templateStatus(config.content.voiceCtaSid).catch(() => ({ configured: false })),
    ]);

    res.json({
      checkedAt: new Date().toISOString(),
      scenario: activeScenario(),
      whatsapp,
      flex,
      /* CTA `VOICE_CALL` — o consumidor inicia a chamada. Não confundir com o
       * pedido de permissão (`VOICE_CALL_REQUEST`), que é caminho secundário. */
      voiceCta: { ...voiceCta, verdict: evaluateVoiceCta(voiceCta) },
      publicBaseUrl: config.publicBaseUrl,
      wsUrl: urls.ws,
      wbcMode: config.voice.wbcMode,
      senderVoiceAppConfigured: Boolean(whatsapp?.sender?.voiceApplicationSid),
      expectedTwimlApp: config.twilio.twimlAppSid || null,
    });
  });

  /** Contexto para o agente do Flex (plugin ou consulta manual). */
  app.get('/api/calllink/flex-context/:sessionId', (req, res) => {
    const s = getSession(req.params.sessionId);
    if (!s) return res.status(404).json({ error: 'not_found' });
    res.json({
      brand: config.demo.brand,
      customerName: s.customerName,
      customerPhoneMasked: maskPhone(s.customerPhone),
      journey: journeyLabel(s),
      reason: intentLabel(s.intent),
      summary: s.summary || buildSummary(s),
      originChannel: s.originChannel,
      currentChannel: s.currentChannel,
      transcript: s.transcript.map((t) => ({ channel: t.channel, role: t.role, text: t.text, at: t.at })),
      flex: s.flex,
    });
  });

  /** Diagnóstico de saudação de uma chamada — responde "quantas e de onde". */
  app.get('/api/calllink/diagnostics/:callSid', (req, res) => {
    const d = callDiagnostics(req.params.callSid);
    if (!d) return res.status(404).json({ error: 'not_found' });
    res.json({
      callSid: req.params.callSid,
      WS_SETUP_COUNT: d.setupCount,
      GREETING_COUNT: d.greetings.length,
      GREETING_SOURCE: d.greetings.map((g) => g.source),
      greetings: d.greetings,
    });
  });

  /** Confere os atributos de uma task já criada. */
  app.get('/api/calllink/task/:taskSid', async (req, res) => {
    res.json(await verifyTaskAttributes(req.params.taskSid));
  });
}

/* ------------------------------------------------------------------ */
/* Observação da task de voz                                           */
/* ------------------------------------------------------------------ */

/**
 * A task de voz nasce do `<Enqueue>`, então o SID só existe depois. Procuramos
 * pela task cujo `call_sid` é o desta chamada e, ao achar, delegamos o
 * acompanhamento para o watcher comum.
 */
async function watchVoiceTask(sessionId, callSid, attempt = 0) {
  if (attempt > 12) return;
  const { twilioFetch, TR } = await import('./twilio.js');

  try {
    const expr = encodeURIComponent(`demoScenario == '${config.demo.scenario}'`);
    const r = await twilioFetch(`${TR}/Tasks?EvaluateTaskAttributes=${expr}&PageSize=50`);
    const task = (r.tasks || []).find((t) => {
      try {
        const a = JSON.parse(t.attributes || '{}');
        return a.call_sid === callSid || a.callSid === callSid;
      } catch {
        return false;
      }
    });

    if (task) {
      const { attachFlex } = await import('./sessions.js');
      attachFlex(sessionId, { taskSid: task.sid });
      watchTask(sessionId, task.sid);
      return;
    }
  } catch {
    /* segue tentando */
  }
  setTimeout(() => watchVoiceTask(sessionId, callSid, attempt + 1), 2500).unref?.();
}

export { normalizeWhatsApp, push };
