#!/usr/bin/env node
/**
 * Status rápido da demo Callink.
 *
 * Feito para ser rodado em 5 segundos antes de apresentar. O preflight é o
 * exame completo; este aqui responde "está tudo de pé agora?".
 */

import { client, sendersApi, conversationsApi } from '../server/lib/twilio.js';
import { config, paths, urls } from '../server/lib/config.js';
import { loadResources } from '../server/lib/resources.js';
import { templateStatus, evaluateVoiceCta } from '../server/lib/whatsapp.js';
import { liveStatus } from '../server/lib/live-validation.js';
import { maskPhone } from '../server/lib/phone.js';
import { banner, line, C } from './_ui.mjs';

const LOCAL = `http://localhost:${config.port}`;
const rows = [];

const add = (label, ok, value) => rows.push({ label, ok, value });

const get = (url, ms = 6000) =>
  fetch(url, { signal: AbortSignal.timeout(ms) })
    .then(async (r) => ({ status: r.status, body: await r.text() }))
    .catch(() => ({ status: 0 }));

banner('CALLINK DEMO');

/* ---------- API local ---------- */
const health = await get(`${LOCAL}/health`);
let h = null;
if (health.status === 200) {
  h = JSON.parse(health.body);
  add('API', true, `porta ${h.port} · ${h.uptimeSeconds}s`);
} else {
  add('API', false, 'fora do ar — npm run dev');
}

const cc = await get(`${LOCAL}${paths.controlCenter}`);
add('Control Center', cc.status === 200, cc.status === 200 ? `${LOCAL}${paths.controlCenter}` : `HTTP ${cc.status}`);

/* ---------- Túnel ---------- */
const tunnel = await get(`${config.publicBaseUrl}/health`, 9000);
let tunnelOk = false;
let tunnelValue = 'inacessível';
if (tunnel.status === 200) {
  try {
    const j = JSON.parse(tunnel.body);
    tunnelOk = j.service === 'calllink-demo';
    tunnelValue = tunnelOk ? config.publicBaseUrl : `servindo "${j.service}"`;
  } catch {
    tunnelValue = 'resposta inesperada';
  }
}
add('Public URL', tunnelOk, tunnelValue);

/* ---------- WhatsApp ---------- */
let sender = null;
try {
  sender = await sendersApi.get(config.twilio.whatsappSenderSid);
} catch {
  /* reportado abaixo */
}
add('WhatsApp sender', sender?.status === 'ONLINE', sender ? `${sender.sender_id} · ${sender.status}` : 'não encontrado');

let address = null;
try {
  const list = await conversationsApi.listAddresses();
  address = (list.address_configurations || []).find((a) => a.address === config.twilio.whatsappFrom);
} catch {
  /* reportado abaixo */
}
const inboundOk = address?.auto_creation?.webhook_url === urls.whatsappInbound;
add('WhatsApp inbound', inboundOk, inboundOk ? 'esta demo' : address ? 'outro destino' : 'sem address');

/* ---------- Web Chat ---------- */
let convOk = false;
try {
  await client.conversations.v1.services(config.twilio.conversationsServiceSid).fetch();
  convOk = true;
} catch {
  /* reportado abaixo */
}
add('Web Chat', convOk, convOk ? config.twilio.conversationsServiceSid : 'service inacessível');

/* ---------- WhatsApp Business Calling ---------- */
const resources = await loadResources();
const ourApp = config.twilio.twimlAppSid || resources.created.twimlApps?.[0]?.sid || null;
const senderApp = sender?.configuration?.voice_application_sid || '';
const wbcOk = Boolean(ourApp && senderApp === ourApp);
add('WBC routing', wbcOk, wbcOk ? `sender → ${ourApp}` : senderApp ? `sender → ${senderApp} (não é a Callink)` : 'sem voice app');

/* O CTA é o que faz o CONSUMIDOR ligar — sem ele o cenário 2 não acontece. */
const cta = await templateStatus(config.content.voiceCtaSid);
const ctaVerdict = evaluateVoiceCta(cta);
add(
  'Voice Call CTA',
  Boolean(ctaVerdict.ok),
  ctaVerdict.ok ? `VOICE_CALL · "${cta.voiceCallTitle}"` : ctaVerdict.reason
);

/* ---------- ConversationRelay ---------- */
add('ConversationRelay', Boolean(urls.ws?.startsWith('wss://')) && Boolean(h), urls.ws || '—');

/* ---------- Flex ---------- */
let agents = [];
try {
  const workers = await client.taskrouter.v1.workspaces(config.twilio.workspaceSid).workers.list({ limit: 50 });
  agents = workers.filter((w) => w.available);
} catch {
  /* reportado abaixo */
}
add('Flex Agent', agents.length > 0, agents.length ? agents.map((a) => a.friendlyName).join(', ') : 'nenhum Available');

/* ---------- Saída ---------- */
const width = Math.max(...rows.map((r) => r.label.length)) + 2;
for (const r of rows) {
  const status = r.ok ? `${C.green}READY${C.reset}` : `${C.red}DOWN${C.reset} `;
  console.log(`${r.label.padEnd(width)} ${status}   ${C.dim}${r.value}${C.reset}`);
}

line();
console.log(`${'Scenario'.padEnd(width)} ${h?.scenario || '—'}`);
console.log(`${'Sessions'.padEnd(width)} ${h?.sessions ?? '—'}`);
console.log(`${'Demo customer'.padEnd(width)} ${maskPhone(config.demo.customerNumber)}`);
console.log(`${'WBC mode'.padEnd(width)} ${config.voice.wbcMode}`);

/* Estrutural e live são estados diferentes — o status não os mistura. */
const live = liveStatus(h?.scenario || 'WEB');
const liveTxt =
  live.status === 'VALIDATED'
    ? `${C.green}LIVE VALIDATED${C.reset} ${C.dim}${live.validatedAt}${C.reset}`
    : live.status === 'STALE'
      ? `${C.yellow}LIVE STALE${C.reset} ${C.dim}mudou: ${live.changed.join(', ')}${C.reset}`
      : `${C.dim}LIVE UNVERIFIED${C.reset}`;
console.log(`${'Live'.padEnd(width)} ${liveTxt}`);

line();
const down = rows.filter((r) => !r.ok);
if (!down.length) {
  if (live.status === 'VALIDATED') console.log(`${C.green}${C.bold}READY FOR DEMO${C.reset}`);
  else console.log(`${C.cyan}${C.bold}READY FOR LIVE TEST${C.reset}   ${C.dim}rode: npm run calllink:e2e -- --live${C.reset}`);
} else {
  console.log(`${C.red}${C.bold}NOT READY${C.reset}   ${C.dim}${down.map((d) => d.label).join(', ')}${C.reset}`);
  console.log(`${C.dim}Detalhes: npm run calllink:preflight${C.reset}`);
  process.exitCode = 1;
}
line();
