/**
 * Backend da demo Callink — orquestração de canais com continuidade de contexto.
 *
 *   Cenário 1   WhatsApp → convite → Web Chat (Conversations) → IA
 *               → pedido de humano → Flex Interactions → TaskRouter → Flex
 *
 *   Cenário 2   WhatsApp → convite de voz → WhatsApp Business Calling
 *               → Twilio Voice → ConversationRelay → IA
 *               → pedido de humano → <Connect action> → <Enqueue> → Flex
 *
 * O que costura tudo é a CalllinkSession: o cliente muda de canal e não repete
 * o problema.
 *
 * Twilio = canais, sessão de voz, roteamento e handoff.
 * OpenAI = modelo. Este backend = contexto, regras, estado e observabilidade.
 *
 * Nenhum segredo é servido ao frontend.
 */

import express from 'express';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { config, paths, urls, publicConfig, validateConfig } from './lib/config.js';
import { registerRoutes } from './lib/routes.js';
import { attachConversationRelay, clearDiagnostics } from './lib/relay.js';
import { loadFromDisk, clearAll } from './lib/events.js';
import { activeScenario, resetScenario } from './lib/scenario.js';
import { clearSessions, activeSessions, allSessions } from './lib/sessions.js';
import { clearSubscribers } from './lib/webchat.js';
import { stopWatching } from './lib/flex.js';
import { ensureRouting } from './lib/routing.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = express();

app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));
app.use(express.urlencoded({ extended: false }));

/* CORS: o plugin do Flex roda em outro domínio e precisa ler o contexto. */
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

const log = (...a) => console.log(new Date().toISOString(), ...a);
app.use((req, _res, next) => {
  const quiet = req.path.startsWith('/health') || req.path.startsWith('/api/calllink/web/stream');
  if (!quiet) log(`${req.method} ${req.path}`);
  next();
});

/* ------------------------------------------------------------------ */
/* Saúde                                                               */
/* ------------------------------------------------------------------ */

app.get('/health', (_req, res) => {
  const check = validateConfig();
  res.json({
    ok: true,
    service: 'calllink-demo',
    env: config.env,
    port: config.port,
    publicBaseUrl: config.publicBaseUrl,
    scenario: activeScenario().key,
    whatsappInboundUrl: urls.whatsappInbound,
    voiceInboundUrl: urls.voiceInbound,
    voiceHandoffUrl: urls.voiceHandoff,
    websocketUrl: urls.ws,
    webChatUrl: urls.webChat,
    workflowSid: resolvedWorkflowSid,
    sessions: allSessions().length,
    activeSessions: activeSessions().length,
    configOk: check.ok,
    configIssues: check.issues,
    configWarnings: check.warnings,
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/config', (_req, res) => res.json(publicConfig()));

/* ------------------------------------------------------------------ */
/* Endpoints internos — só localhost, usados pelos scripts             */
/* ------------------------------------------------------------------ */

const localOnly = (req, res, next) => {
  const host = req.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1') return res.status(403).json({ error: 'forbidden' });
  next();
};

/**
 * Ingestão SIMULADA de uma mensagem de WhatsApp.
 *
 * Existe para que o smoke test monte a jornada dentro DESTE processo — as
 * sessões vivem em memória e um script externo não consegue criá-las.
 *
 * O que é simulado: apenas o transporte da primeira mensagem. Tudo o que vem
 * depois (Conversation do Web Chat, Interaction, Task, ConversationRelay) é
 * real. Nenhuma mensagem cobrada é enviada por aqui, e o endpoint só responde
 * em localhost.
 */
app.post('/internal/calllink/simulate-inbound', localOnly, async (req, res) => {
  const { phone, text, withToken = true } = req.body || {};
  if (!phone || !text) return res.status(400).json({ error: 'phone e text são obrigatórios' });

  try {
    const { ingestCustomerMessage } = await import('./lib/whatsapp.js');
    const { issueWebToken } = await import('./lib/sessions.js');
    const { issueHandoffToken } = await import('./lib/tokens.js');

    const { session, created, suppressed } = ingestCustomerMessage({ customerPhone: phone, text });

    let signedToken = null;
    if (withToken) {
      const t = issueWebToken(session.sessionId);
      signedToken = issueHandoffToken({ sessionId: session.sessionId, nonce: t.nonce, expiresAt: t.expiresAt });
    }

    log(`simulate-inbound · sess=${session.sessionId} · simulado=apenas o transporte da mensagem`);
    res.json({
      sessionId: session.sessionId,
      created,
      suppressed,
      intent: session.intent,
      signedToken,
      note: 'Apenas o transporte da mensagem é simulado. Nada foi enviado por WhatsApp.',
    });
  } catch (err) {
    res.status(500).json({ error: 'simulate_failed', message: String(err.message).slice(0, 160) });
  }
});

/**
 * Envio REAL de convite — mensagem cobrada.
 *
 * Fica atrás de localhost e só é chamado pela camada `--live` do smoke e pelo
 * e2e. Vive aqui, e não no script, porque a jornada mora na memória deste
 * processo.
 */
app.post('/internal/calllink/send-invitation', localOnly, async (req, res) => {
  const { sessionId, kind } = req.body || {};
  try {
    const { getSession } = await import('./lib/sessions.js');
    const { sendWebInvitation, sendVoiceInvitation } = await import('./lib/whatsapp.js');

    const session = getSession(String(sessionId || ''));
    if (!session) return res.status(404).json({ error: 'session_not_found' });

    const result = kind === 'voice' ? await sendVoiceInvitation(session) : await sendWebInvitation(session);
    log(`convite ${kind} enviado · sess=${session.sessionId} · ${result.messageSid}`);
    res.json(result);
  } catch (err) {
    log(`✗ falha ao enviar convite: ${err.message}`);
    res.status(500).json({ error: 'invitation_failed', message: String(err.message).slice(0, 200) });
  }
});

app.post('/internal/calllink/reset', localOnly, (_req, res) => {
  const journeys = clearAll();
  const sessions = clearSessions();
  const streams = clearSubscribers();
  const diags = clearDiagnostics();
  const watchers = stopWatching();
  const scenario = resetScenario();
  log(`reset local · ${journeys} jornada(s) · ${sessions} sessão(ões) · ${streams} stream(s)`);
  res.json({
    journeys,
    sessions,
    streams,
    diagnostics: diags,
    watchers,
    scenario: scenario.key,
    note: 'Somente estado local. Nenhum recurso Twilio foi tocado.',
  });
});

/* ------------------------------------------------------------------ */
/* Rotas da demo + interfaces estáticas                                */
/* ------------------------------------------------------------------ */

registerRoutes(app);

/* Control Center em /calllink e Web Chat em /calllink/chat. O chat é servido
 * na mesma rota para qualquer token: quem resolve o token é a API. */
app.get(paths.controlCenter, (_req, res) => res.sendFile(join(ROOT, 'public', 'index.html')));
app.get(paths.webChat, (_req, res) => res.sendFile(join(ROOT, 'public', 'chat.html')));
app.use('/calllink/assets', express.static(join(ROOT, 'public', 'assets')));

/* Raiz: atalho para o Control Center. */
app.get('/', (_req, res) => res.redirect(paths.controlCenter));

app.use((req, res) => res.status(404).json({ error: 'not_found', path: req.path }));

/* ------------------------------------------------------------------ */
/* Boot: HTTP + WebSocket na MESMA porta                               */
/* ------------------------------------------------------------------ */

const restored = loadFromDisk();

const server = app.listen(config.port, () => {
  const check = validateConfig();

  log(`Callink · http://localhost:${config.port}${paths.controlCenter}`);
  log(`  URL pública     : ${config.publicBaseUrl}`);
  log(`  cenário ativo   : ${activeScenario().label}`);
  log(`  WhatsApp        : ${config.twilio.whatsappFrom} → ${urls.whatsappInbound}`);
  log(`  Web Chat        : ${urls.webChat}`);
  log(`  voz inbound     : ${urls.voiceInbound}`);
  log(`  voz handoff     : ${urls.voiceHandoff}`);
  log(`  websocket       : ${urls.ws}`);
  log(`  voz             : ${config.voice.ttsProvider} · ${config.voice.language} · WBC ${config.voice.wbcMode}`);
  log(`  modelo          : ${config.ai.model}`);
  if (restored) log(`  eventos restaurados do disco: ${restored}`);

  check.issues.forEach((i) => log(`  ✗ ${i}`));
  check.warnings.forEach((w) => log(`  ⚠ ${w}`));
  if (check.ok) log('  ✓ configuração válida');
});

attachConversationRelay(server);

/* Resolve o workflow para o /health sem bloquear o boot. */
let resolvedWorkflowSid = null;
ensureRouting({ log: () => {} })
  .then((r) => {
    resolvedWorkflowSid = r.workflowSid;
    log(`  workflow        : ${r.workflowSid} (${r.source})`);
  })
  .catch((err) => log('não foi possível resolver o workflow da Callink:', String(err.message).slice(0, 120)));

export { app, server, paths };
