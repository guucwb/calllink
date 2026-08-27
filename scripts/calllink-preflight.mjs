#!/usr/bin/env node
/**
 * Preflight da demo Callink.
 *
 * Duas regras governam este script:
 *
 *   1. NENHUM ✔ por inferência. Cada check executa uma verificação real e
 *      imprime a evidência que a sustenta (`checklist.pass` lança sem evidência).
 *
 *   2. BUG NOSSO e DEPENDÊNCIA EXTERNA são coisas diferentes.
 *        ✘ = algo que nós podemos consertar (config, provision, backend no ar)
 *        ✖ = BLOCKED por dependência externa (aprovação Meta, capability da
 *            conta, template) — o que fazer está na evidência
 *
 * O veredito é POR CENÁRIO: só é READY o cenário cujos pré-requisitos foram
 * comprovados.
 */

import WebSocket from 'ws';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { client, sendersApi, conversationsApi } from '../server/lib/twilio.js';
import { config, paths, urls, validateConfig, FOREIGN } from '../server/lib/config.js';
import { signWsToken } from '../server/lib/wsauth.js';
import { issueHandoffToken, verifyHandoffToken } from '../server/lib/tokens.js';
import { loadResources } from '../server/lib/resources.js';
import { templateStatus, evaluateVoiceCta } from '../server/lib/whatsapp.js';
import { activeScenario } from '../server/lib/scenario.js';
import { liveStatus } from '../server/lib/live-validation.js';
import { maskPhone } from '../server/lib/phone.js';
import { banner, section, checklist, info, line, C } from './_ui.mjs';

const LOCAL = `http://localhost:${config.port}`;
const cl = checklist();

/** Título que o cliente precisa ver no botão do CTA de voz. */
const EXPECTED_CTA_TITLE = 'Ligar agora';

const get = (url, ms = 7000) =>
  fetch(url, { signal: AbortSignal.timeout(ms) })
    .then(async (r) => ({ status: r.status, body: await r.text() }))
    .catch((e) => ({ status: 0, error: e.message }));

banner('CALLINK DEMO · PREFLIGHT');

const scenario = activeScenario();
info(`Cenário selecionado: ${scenario.label}`);

/* ================================================================== */
/* Environment                                                        */
/* ================================================================== */
section('Environment');

const cfg = validateConfig();
cfg.issues.forEach((i) => cl.fail('Configuração', i));
cfg.warnings.forEach((w) => cl.warn('Configuração', w));

try {
  const acc = await client.api.accounts(config.twilio.accountSid).fetch();
  cl.pass('Twilio credentials', `${acc.friendlyName} · ${acc.status}`);
} catch (e) {
  cl.fail('Twilio credentials', String(e.message).slice(0, 90));
}

/* Prefixo e isolamento: garantias verificáveis, não promessas. */
const isolamento = [];
if (config.twilio.whatsappFrom !== FOREIGN.marisaWhatsApp) isolamento.push('sender dedicado');
if (paths.ws !== (process.env.CONVERSATION_RELAY_WS_PATH || '').trim()) isolamento.push(`ws ${paths.ws}`);
if (paths.whatsappInbound.startsWith('/webhooks/calllink/')) isolamento.push('webhook namespaced');
if (paths.voiceInbound.startsWith('/voice/calllink/')) isolamento.push('voz namespaced');
if (config.demo.scenario === 'calllink-channel-orchestration') isolamento.push('cenário dedicado');

if (isolamento.length === 5) cl.pass('Isolamento CALLLINK_', isolamento.join(' · '));
else cl.fail('Isolamento CALLLINK_', `só ${isolamento.length}/5 garantias: ${isolamento.join(', ') || 'nenhuma'}`);

/* Nenhuma credencial pode vazar na config pública. */
const { publicConfig } = await import('../server/lib/config.js');
const publicJson = JSON.stringify(publicConfig());
const segredos = [process.env.TWILIO_AUTH_TOKEN, process.env.OPENAI_API_KEY, config.demo.customerNumber].filter(Boolean);
const vazou = segredos.filter((s) => publicJson.includes(s));
if (!vazou.length) cl.pass('Sem credencial no frontend', `publicConfig() com ${Object.keys(publicConfig()).length} campos, nenhum sensível`);
else cl.fail('Sem credencial no frontend', `${vazou.length} valor(es) sensível(is) em publicConfig()`);

if (String(config.port) === (process.env.PORT || '').trim()) {
  cl.warn('Porta compartilhada', `${config.port} é a mesma das outras demos — só uma no ar por vez`);
} else {
  cl.pass('Porta dedicada', String(config.port));
}

/* Snapshot: sem ele não há restore. */
const STATE_FILE = join(process.cwd(), 'docs', 'calllink-original-state.json');
if (existsSync(STATE_FILE)) {
  const snap = JSON.parse(await readFile(STATE_FILE, 'utf8'));
  cl.pass('Snapshot para restore', `capturado em ${snap.capturedAt}`);
} else {
  cl.fail('Snapshot para restore', 'ausente — rode npm run calllink:inventory antes do provision');
}

/* ================================================================== */
/* API                                                                */
/* ================================================================== */
section('API');

const health = await get(`${LOCAL}/health`);
let healthJson = null;
if (health.status === 200) {
  healthJson = JSON.parse(health.body);
  cl.pass('Backend local', `porta ${config.port} · uptime ${healthJson.uptimeSeconds}s · ${healthJson.sessions} sessão(ões)`);
} else {
  cl.fail('Backend local', health.error || `HTTP ${health.status} — rode "npm run dev"`);
}

const cc = await get(`${LOCAL}${paths.controlCenter}`);
if (cc.status === 200 && /Callink/i.test(cc.body)) cl.pass('Control Center', `${cc.body.length} bytes em ${LOCAL}${paths.controlCenter}`);
else cl.fail('Control Center', cc.error || `HTTP ${cc.status}`);

const chat = await get(`${LOCAL}${paths.webChat}`);
if (chat.status === 200 && /Callink/i.test(chat.body)) cl.pass('Página do Web Chat', `${chat.body.length} bytes em ${paths.webChat}`);
else cl.fail('Página do Web Chat', chat.error || `HTTP ${chat.status}`);

/* ================================================================== */
/* Public URL                                                         */
/* ================================================================== */
section('Public URL');

const tunnel = await get(`${config.publicBaseUrl}/health`, 10000);
let tunnelOk = false;
if (tunnel.status === 200) {
  try {
    const j = JSON.parse(tunnel.body);
    if (j.service === 'calllink-demo') {
      tunnelOk = true;
      cl.pass('Túnel público', `${config.publicBaseUrl} → esta demo`);
    } else {
      cl.fail('Túnel público', `${config.publicBaseUrl} está servindo "${j.service}", não a Callink`);
    }
  } catch {
    cl.fail('Túnel público', 'a resposta não é o /health da Callink');
  }
} else {
  cl.fail(
    'Túnel público',
    tunnel.error || `HTTP ${tunnel.status} em ${config.publicBaseUrl} — a Twilio não alcança os webhooks`
  );
}

/* ================================================================== */
/* WhatsApp                                                           */
/* ================================================================== */
section('WhatsApp');

let sender = null;
try {
  sender = await sendersApi.get(config.twilio.whatsappSenderSid);
  if (sender.status === 'ONLINE') cl.pass('Sender', `${sender.sender_id} · ${sender.status} · ${sender.properties?.quality_rating || '—'}`);
  else cl.fail('Sender', `${sender.sender_id} está ${sender.status}`);
} catch (e) {
  cl.fail('Sender', String(e.message).slice(0, 90));
}

let address = null;
try {
  const list = await conversationsApi.listAddresses();
  address = (list.address_configurations || []).find(
    (a) => a.address === config.twilio.whatsappFrom && a.type === 'whatsapp'
  );
} catch (e) {
  cl.fail('Conversations Address', String(e.message).slice(0, 90));
}

if (!address) {
  cl.fail('Inbound webhook', 'sem Conversations Address — rode "npm run calllink:provision"');
} else {
  const auto = address.auto_creation || {};
  if (auto.webhook_url === urls.whatsappInbound && auto.type === 'webhook') {
    cl.pass('Inbound webhook', `${address.sid} → ${auto.webhook_url}`);
  } else {
    cl.fail('Inbound webhook', `aponta para "${auto.webhook_url || auto.type}" — rode "npm run calllink:provision"`);
  }

  if ((auto.webhook_filters || []).includes('onMessageAdded')) cl.pass('Filtro do webhook', auto.webhook_filters.join(', '));
  else cl.fail('Filtro do webhook', `${JSON.stringify(auto.webhook_filters)} — falta onMessageAdded`);

  if (auto.conversation_service_sid === config.twilio.conversationsServiceSid) {
    cl.pass('Conversations Service', `${auto.conversation_service_sid} (o mesmo que o Flex enxerga)`);
  } else {
    cl.fail('Conversations Service', `Address aponta para ${auto.conversation_service_sid || '(nenhum)'}`);
  }
}

/* Marisa intocada — o check de não-regressão mais importante desta demo. */
try {
  const list = await conversationsApi.listAddresses();
  const marisa = (list.address_configurations || []).find((a) => a.address === FOREIGN.marisaWhatsApp);
  if (!marisa) cl.warn('Address da Marisa', 'não encontrado nesta conta');
  else if (marisa.auto_creation?.webhook_url === FOREIGN.marisaWhatsAppWebhookPath ||
           String(marisa.auto_creation?.webhook_url || '').endsWith(FOREIGN.marisaWhatsAppWebhookPath)) {
    cl.pass('Marisa intocada', `${marisa.sid} → ${marisa.auto_creation.webhook_url}`);
  } else {
    cl.fail('Marisa intocada', `o Address dela aponta para "${marisa.auto_creation?.webhook_url}" — investigue`);
  }
} catch {
  cl.warn('Marisa intocada', 'não foi possível conferir');
}

/* Cliente da demo: verificável pelo Lookup, sem expor o número. */
if (!config.demo.customerNumber) {
  cl.fail('Demo customer', 'CALLLINK_DEMO_CUSTOMER_NUMBER vazio');
} else {
  try {
    const lk = await client.lookups.v2.phoneNumbers(config.demo.customerNumber).fetch();
    if (lk.valid) cl.pass('Demo customer', `${maskPhone(config.demo.customerNumber)} · válido · ${lk.countryCode}`);
    else cl.fail('Demo customer', `${maskPhone(config.demo.customerNumber)} inválido segundo o Lookup`);
  } catch (e) {
    cl.warn('Demo customer', `${maskPhone(config.demo.customerNumber)} · Lookup indisponível (${String(e.message).slice(0, 40)})`);
  }
}

/* ================================================================== */
/* Web Chat                                                           */
/* ================================================================== */
section('Web Chat');

try {
  const svc = await client.conversations.v1.services(config.twilio.conversationsServiceSid).fetch();
  cl.pass('Conversations Service acessível', `${svc.friendlyName} · ${svc.sid}`);
} catch (e) {
  cl.fail('Conversations Service acessível', String(e.message).slice(0, 90));
}

/* O token de migração é assinado e verificável — provado aqui de ponta a ponta. */
const probe = issueHandoffToken({ sessionId: 'cls_preflight', nonce: 'n0', expiresAt: Date.now() + 60000 });
const good = verifyHandoffToken(probe);
const forged = verifyHandoffToken(`${probe.slice(0, -3)}xyz`);
const expired = verifyHandoffToken(issueHandoffToken({ sessionId: 'cls_x', nonce: 'n', expiresAt: Date.now() - 1000 }));

if (good.valid && !forged.valid && !expired.valid) {
  cl.pass('Token de migração', `assinado · forjado rejeitado (${forged.reason}) · expirado rejeitado (${expired.reason})`);
} else {
  cl.fail('Token de migração', `válido=${good.valid} forjado=${forged.valid} expirado=${expired.valid}`);
}

/* Nenhuma PII na URL: o token não pode conter o telefone nem o nome. */
const pii = [config.demo.customerNumber, config.demo.customerName].filter(Boolean);
const decoded = Buffer.from(probe.split('.')[0], 'base64url').toString('utf8');
if (!pii.some((p) => decoded.includes(p))) cl.pass('Sem PII na URL', `payload = "${decoded}"`);
else cl.fail('Sem PII na URL', 'o token carrega dado pessoal');

/* ================================================================== */
/* ConversationRelay                                                  */
/* ================================================================== */
section('ConversationRelay');

if (!urls.ws?.startsWith('wss://')) {
  cl.fail('URL do WebSocket', `${urls.ws || '(nenhuma)'} — o ConversationRelay exige wss://`);
} else {
  cl.pass('URL do WebSocket', urls.ws);
}

if (healthJson) {
  const callSid = 'CApreflight000000000000000000000';
  const { t, s } = signWsToken(callSid);
  const wsUrl = `ws://localhost:${config.port}${paths.ws}?${new URLSearchParams({ c: callSid, t, s })}`;

  const conectou = await new Promise((resolve) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.terminate();
      resolve(false);
    }, 5000);
    ws.on('open', () => {
      clearTimeout(timer);
      ws.close();
      resolve(true);
    });
    ws.on('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
  if (conectou) cl.pass('Rota do WebSocket', `upgrade aceito em ${paths.ws} com token assinado`);
  else cl.fail('Rota do WebSocket', `upgrade recusado em ${paths.ws}`);

  const recusou = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://localhost:${config.port}${paths.ws}?c=X&t=1&s=invalido`);
    const timer = setTimeout(() => {
      ws.terminate();
      resolve(false);
    }, 4000);
    ws.on('open', () => {
      clearTimeout(timer);
      ws.close();
      resolve(false);
    });
    ws.on('error', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  if (recusou) cl.pass('WebSocket protegido', 'token inválido recebe 401');
  else cl.fail('WebSocket protegido', 'a rota aceitou conexão sem token válido');
}

const TTS = ['Google', 'Amazon', 'ElevenLabs', 'Deepgram', 'Inworld', 'Rime'];
if (TTS.includes(config.voice.ttsProvider) && config.voice.voice) {
  cl.pass('TTS', `${config.voice.ttsProvider} · voz ${config.voice.voice.slice(0, 12)}… · ${config.voice.language}`);
} else if (TTS.includes(config.voice.ttsProvider)) {
  cl.warn('TTS', `${config.voice.ttsProvider} sem voz definida — usará a padrão do provider`);
} else {
  cl.fail('TTS', `provider "${config.voice.ttsProvider}" não é suportado`);
}

/* Saudação única: verificação estrutural, no código que gera o TwiML. */
const { buildInboundTwiml } = await import('../server/lib/twiml.js');
const twiml = buildInboundTwiml({ callSid: 'CAtest', sessionId: 'cls_test' });
if (!/welcomeGreeting/i.test(twiml)) {
  cl.pass('Saudação única', 'o TwiML não tem welcomeGreeting — o único emissor é o backend no setup');
} else {
  cl.fail('Saudação única', 'welcomeGreeting no TwiML + saudação no relay = a pessoa ouve duas vezes');
}

/* ================================================================== */
/* WhatsApp Business Calling                                          */
/* ================================================================== */
section('WhatsApp Business Calling');

const resources = await loadResources();
const ourApp = config.twilio.twimlAppSid || resources.created.twimlApps?.[0]?.sid || null;
const senderVoiceApp = sender?.configuration?.voice_application_sid || '';

if (!ourApp) {
  cl.fail('TwiML App da Callink', 'não provisionado — rode "npm run calllink:provision"');
} else {
  try {
    const app = await client.applications(ourApp).fetch();
    if (app.voiceUrl === urls.voiceInbound) cl.pass('TwiML App da Callink', `${app.sid} → ${app.voiceUrl}`);
    else cl.fail('TwiML App da Callink', `voiceUrl é "${app.voiceUrl}", esperado ${urls.voiceInbound}`);
  } catch (e) {
    cl.fail('TwiML App da Callink', String(e.message).slice(0, 90));
  }
}

if (!senderVoiceApp) {
  cl.fail('Voice routing do sender', 'sender sem voice_application_sid — rode "npm run calllink:provision"');
} else if (ourApp && senderVoiceApp === ourApp) {
  cl.pass('Voice routing do sender', `${sender.sender_id} → ${senderVoiceApp} (Callink)`);
} else {
  cl.fail('Voice routing do sender', `aponta para ${senderVoiceApp}, que não é o app da Callink`);
}

/* ---------------- WBC Voice CTA Content ---------------- */

/**
 * O caminho principal do cenário 2 é o CTA `VOICE_CALL`: o CONSUMIDOR toca em
 * "Ligar agora" e inicia a chamada. Um template com `VOICE_CALL_REQUEST` faz
 * outra coisa — pede permissão para o NEGÓCIO ligar — e não serve aqui.
 */
const ctaStatus = await templateStatus(config.content.voiceCtaSid);
const ctaVerdict = evaluateVoiceCta(ctaStatus, { expectedTitle: EXPECTED_CTA_TITLE });

line();
console.log(`  ${C.bold}WBC Voice CTA Content${C.reset}`);
console.log(`    Content SID ........ ${ctaStatus.sid || '(não configurado)'}`);
console.log(`    Content type ....... ${ctaStatus.types?.join(', ') || '—'}`);
console.log(`    Action ............. ${ctaStatus.buttonTypes?.join(', ') || '—'}`);
console.log(`    Button title ....... ${ctaStatus.voiceCallTitle || '—'}`);
console.log(`    Button TTL ......... ${ctaStatus.voiceCallTtlMinutes || '—'} min`);
console.log(`    Approval ........... ${ctaStatus.approvalStatus || '—'}`);
console.log(`    Enviável ........... ${ctaVerdict.sendability || 'não'}`);
line();

if (config.voice.wbcMode === 'cta') {
  if (!ctaVerdict.ok) {
    cl.blocked('WBC Voice CTA', ctaVerdict.reason);
  } else if (!ctaVerdict.titleMatches) {
    cl.warn('WBC Voice CTA', ctaVerdict.warning);
  } else {
    cl.pass(
      'WBC Voice CTA',
      `VOICE_CALL · "${ctaVerdict.title}" · ${ctaStatus.sid} · ${ctaVerdict.sendability}`
    );
  }

  /* O tipo de action é o coração da correção — vale um check próprio. */
  if (ctaStatus.hasVoiceCall && !ctaStatus.hasVoiceCallRequest) {
    cl.pass('Action type correto', 'VOICE_CALL (o consumidor inicia) — não VOICE_CALL_REQUEST');
  } else if (ctaStatus.hasVoiceCallRequest) {
    cl.fail('Action type correto', 'o template usa VOICE_CALL_REQUEST, que é pedido de permissão');
  } else {
    cl.fail('Action type correto', `nenhuma action VOICE_CALL (${ctaStatus.buttonTypes?.join(', ') || 'nenhuma'})`);
  }
} else if (config.voice.wbcMode === 'permission') {
  cl.warn('Modo secundário ativo', 'CALLLINK_WBC_MODE=permission usa VOICE_CALL_REQUEST — não é o cenário 2');
  const perm = await templateStatus(config.content.callPermissionSid);
  if (!perm.configured) cl.blocked('Template VOICE_CALL_REQUEST', 'CALLLINK_CALL_PERMISSION_CONTENT_SID vazio');
  else if (!perm.hasVoiceCallRequest) {
    cl.blocked('Template VOICE_CALL_REQUEST', `${perm.friendlyName} não tem action VOICE_CALL_REQUEST`);
  } else {
    cl.pass('Template VOICE_CALL_REQUEST', `${perm.friendlyName} · ${perm.approvalStatus}`);
  }
} else {
  cl.warn('Modo de teste ativo', 'CALLLINK_WBC_MODE=icon depende do ícone do perfil e não satisfaz o aceite');
}

/**
 * Habilitação do WhatsApp Calling no lado Meta.
 *
 * Não existe campo na API que prove isso. O `voice_application_sid` mostra que
 * o ROTEAMENTO está pronto, e o CTA mostra que o botão existe — mas só uma
 * chamada real confirma a capacidade. Por isso este item NÃO entra no veredito
 * estrutural: ele é justamente o que a validação live resolve.
 */
cl.skip('Calling habilitado na Meta', 'sem API que comprove — resolvido pela validação live');

/* ================================================================== */
/* Flex                                                               */
/* ================================================================== */
section('Flex');

let flexOk = false;
let agentsAvailable = 0;
try {
  const ws = client.taskrouter.v1.workspaces(config.twilio.workspaceSid);
  const w = await ws.fetch();
  cl.pass('Workspace', `${w.friendlyName} · ${w.sid}`);

  const queueSid = config.twilio.queueSid || resources.created.taskQueues?.[0]?.sid;
  const workflowSid = process.env.CALLLINK_FLEX_WORKFLOW_SID?.trim() || resources.created.workflows?.[0]?.sid;

  if (queueSid) {
    const q = await ws.taskQueues(queueSid).fetch();
    cl.pass('Fila da Callink', `${q.friendlyName} · ${q.sid}`);
  } else {
    cl.fail('Fila da Callink', 'não registrada — rode "npm run calllink:provision"');
  }

  if (workflowSid) {
    const wf = await ws.workflows(workflowSid).fetch();
    const filtros = JSON.parse(wf.configuration).task_routing.filters.map((f) => f.expression);
    const casa = filtros.some((f) => f.includes(config.demo.scenario));
    /* Agnóstico = o filtro não COMPARA nenhum atributo de canal. Procuramos a
     * comparação, não a palavra: o próprio nome do cenário contém "channel". */
    const agnostico = !filtros.some((f) => /(task_channel|channelType|channel_type|\bchannel\b)\s*(==|!=)/i.test(f));
    if (casa && agnostico) {
      cl.pass('Workflow da Callink', `${wf.friendlyName} · filtro agnóstico de canal (chat e voz)`);
    } else if (casa) {
      cl.warn('Workflow da Callink', 'o filtro menciona canal — a task de voz pode não rotear');
    } else {
      cl.fail('Workflow da Callink', `nenhum filtro casa com ${config.demo.scenario}`);
    }
  } else {
    cl.fail('Workflow da Callink', 'não registrado — rode "npm run calllink:provision"');
  }

  const workers = await ws.workers.list({ limit: 50 });
  const livres = workers.filter((x) => x.available);
  agentsAvailable = livres.length;
  if (livres.length) cl.pass('Agente Available', livres.map((x) => x.friendlyName).join(', '));
  else cl.fail('Agente Available', `${workers.length} worker(s), nenhum disponível — abra o Flex e fique Available`);

  flexOk = true;
} catch (e) {
  cl.fail('Flex', String(e.message).slice(0, 110));
}

/* ================================================================== */
/* LLM                                                                */
/* ================================================================== */
section('LLM');

if (!config.ai.apiKey) {
  cl.fail('OpenAI key', 'ausente');
} else {
  try {
    const t0 = Date.now();
    const body = {
      model: config.ai.model,
      messages: [{ role: 'user', content: 'Responda apenas: ok' }],
      max_completion_tokens: 16,
    };
    if (config.ai.reasoningEffort) body.reasoning_effort = config.ai.reasoningEffort;

    let r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.ai.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    if (r.status === 400 && body.reasoning_effort) {
      delete body.reasoning_effort;
      r = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.ai.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    }
    const ms = Date.now() - t0;

    if (r.ok) {
      if (ms > 2500) cl.warn('Modelo acessível', `${config.ai.model} · ${ms}ms — alto para voz`);
      else cl.pass('Modelo acessível', `${config.ai.model} · ${ms}ms`);
    } else {
      cl.fail('Modelo acessível', `${config.ai.model} · HTTP ${r.status}`);
    }
  } catch (e) {
    cl.fail('Modelo acessível', String(e.message).slice(0, 90));
  }
}

/* O agente determinístico é a garantia de que a demo não cai com a IA fora. */
const { wantsHuman, classifyIntent } = await import('../server/lib/agent.js');
const frases = ['quero falar com alguém', 'me transfere', 'prefiro uma pessoa', 'quero falar com atendente'];
const pegou = frases.filter(wantsHuman).length;
if (pegou === frases.length) cl.pass('Detecção de pedido humano', `${pegou}/${frases.length} frases reconhecidas sem modelo`);
else cl.fail('Detecção de pedido humano', `só ${pegou}/${frases.length} — o gatilho principal da demo é determinístico`);

const intent = classifyIntent('preciso de ajuda com uma cobrança que apareceu na minha fatura');
if (intent?.intent === 'billing_question') cl.pass('Classificação de intenção', `"cobrança na fatura" → ${intent.intent}`);
else cl.fail('Classificação de intenção', `retornou ${JSON.stringify(intent)}`);

/* ================================================================== */
/* Veredito                                                           */
/*                                                                    */
/* Três estados, deliberadamente separados — misturá-los produzia o   */
/* relatório contraditório que este preflight tinha antes:            */
/*                                                                    */
/*   STRUCTURAL READY   tudo que dá para provar sem telefone real     */
/*   LIVE UNVERIFIED    o e2e ao vivo daquele cenário ainda não passou */
/*   READY FOR DEMO     estrutural OK + live comprovado                */
/* ================================================================== */
line();

const falhou = (label) => cl.results.some((r) => r.label === label && r.status === 'fail');
const bloqueado = (label) => cl.results.some((r) => r.label === label && r.status === 'blocked');

const comum = [
  'Twilio credentials',
  'Backend local',
  'Túnel público',
  'Sender',
  'Inbound webhook',
  'Conversations Service',
  'Workspace',
  'Fila da Callink',
  'Workflow da Callink',
  'Agente Available',
  'Modelo acessível',
];

const cenario1 = [...comum, 'Conversations Service acessível', 'Token de migração', 'Página do Web Chat'];
const cenario2 = [
  ...comum,
  'URL do WebSocket',
  'Rota do WebSocket',
  'Saudação única',
  'TwiML App da Callink',
  'Voice routing do sender',
];
if (config.voice.wbcMode === 'cta') cenario2.push('WBC Voice CTA', 'Action type correto');
if (config.voice.wbcMode === 'permission') cenario2.push('Template VOICE_CALL_REQUEST');

/**
 * Avalia UM cenário e devolve o estado composto.
 *
 * `structural` é o que este script consegue provar. `live` vem do registro do
 * e2e — e só a combinação dos dois autoriza READY FOR DEMO.
 */
function avaliar(key, checks) {
  const fails = checks.filter(falhou);
  const blocks = checks.filter(bloqueado);

  let structural;
  if (fails.length) structural = { status: 'NOT READY', reason: fails.join(', ') };
  else if (blocks.length) structural = { status: 'BLOCKED', reason: blocks.join(', ') };
  else structural = { status: 'STRUCTURAL READY', reason: null };

  const live = liveStatus(key);

  let verdict;
  if (structural.status === 'NOT READY') verdict = 'NOT READY';
  else if (structural.status === 'BLOCKED') verdict = 'BLOCKED';
  else if (live.status === 'VALIDATED') verdict = 'READY FOR DEMO';
  else verdict = 'READY FOR LIVE TEST';

  return { structural, live, verdict };
}

const s1 = avaliar('WEB', cenario1);
const s2 = avaliar('VOICE', cenario2);

const cor = (v) =>
  v === 'READY FOR DEMO' ? C.green : v === 'READY FOR LIVE TEST' ? C.cyan : v === 'BLOCKED' ? C.yellow : C.red;

const liveLabel = (live) => {
  if (live.status === 'VALIDATED') return `${C.green}LIVE VALIDATED${C.reset} ${C.dim}${live.validatedAt}${C.reset}`;
  if (live.status === 'STALE') {
    return `${C.yellow}LIVE STALE${C.reset} ${C.dim}mudou: ${live.changed.join(', ')}${C.reset}`;
  }
  return `${C.dim}LIVE UNVERIFIED${C.reset}`;
};

function imprimir(nome, rota, r) {
  const st = r.structural.status;
  const corSt = st === 'STRUCTURAL READY' ? C.green : st === 'BLOCKED' ? C.yellow : C.red;
  console.log(`${C.bold}${nome}${C.reset}  ${rota}`);
  console.log(`            ${corSt}${st}${C.reset}${r.structural.reason ? ` ${C.dim}— ${r.structural.reason}${C.reset}` : ''}`);
  console.log(`            ${liveLabel(r.live)}`);
  console.log(`            ${cor(r.verdict)}${C.bold}${r.verdict}${C.reset}`);
  line();
}

imprimir('Scenario 1', 'WhatsApp → Web → Flex  ', s1);
imprimir('Scenario 2', 'WhatsApp → Voice → Flex', s2);

const atual = scenario.key === 'WEB' ? s1 : s2;
const total = cl.results.length;
const avisos = cl.warned.length;

if (atual.verdict === 'READY FOR DEMO') {
  console.log(`${C.green}${C.bold}READY FOR DEMO${C.reset}   ${C.dim}cenário ${scenario.key} · estrutural + live comprovados${C.reset}`);
} else if (atual.verdict === 'READY FOR LIVE TEST') {
  console.log(
    `${C.cyan}${C.bold}READY FOR LIVE TEST${C.reset}   ${C.dim}cenário ${scenario.key} · ${total - avisos}/${total} checks estruturais com evidência${C.reset}`
  );
  console.log(`${C.dim}A jornada real ainda não foi comprovada. Rode: npm run calllink:e2e -- --live${C.reset}`);
} else if (atual.verdict === 'BLOCKED') {
  console.log(`${C.yellow}${C.bold}BLOCKED${C.reset}   ${C.dim}cenário ${scenario.key} — dependência externa${C.reset}`);
  cl.blockedItems.forEach((b) => console.log(`  ${C.yellow}✖${C.reset} ${b.label} — ${b.evidence}`));
  process.exitCode = 1;
} else {
  console.log(`${C.red}${C.bold}NOT READY${C.reset}   ${C.dim}cenário ${scenario.key} — ${cl.failed.length} check(s) falharam${C.reset}`);
  cl.failed.forEach((f) => console.log(`  ${C.red}✘${C.reset} ${f.label} — ${f.evidence}`));
  process.exitCode = 1;
}

if (avisos) console.log(`${C.yellow}${avisos} aviso(s) — leia acima antes de apresentar${C.reset}`);
line();
