#!/usr/bin/env node
/**
 * Inventário da Callink — SOMENTE LEITURA.
 *
 * Grava o estado ORIGINAL de tudo que o provision pode alterar, em
 * docs/calllink-original-state.json. Sem este arquivo o provision se recusa a
 * rodar: sem snapshot não existe caminho de volta.
 *
 * O que é snapshotado:
 *   - sender WhatsApp da Callink (inclusive o voice_application_sid, que é o
 *     ponteiro do WhatsApp Business Calling)
 *   - Conversations Address do sender, se já existir
 *   - TwiML App da Callink, se já existir
 *
 * O que é apenas listado, para deixar explícito o que NÃO tocamos:
 *   - sender e Address da Marisa
 *   - números PSTN das outras demos
 */

import { writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { client, twilioFetch, sendersApi, conversationsApi } from '../server/lib/twilio.js';
import { config, urls, FOREIGN, validateConfig } from '../server/lib/config.js';
import { templateStatus, evaluateVoiceCta } from '../server/lib/whatsapp.js';
import { banner, section, ok, warn, fail, info, line } from './_ui.mjs';

const STATE_FILE = join(process.cwd(), 'docs', 'calllink-original-state.json');

banner('Callink · inventário (somente leitura)');

const snapshot = {
  capturedAt: new Date().toISOString(),
  note:
    'Estado ANTES da demo Callink. Restaurar com: npm run calllink:restore -- --yes. ' +
    'Nenhum segredo é gravado neste arquivo.',
  accountSid: config.twilio.accountSid,
  sender: null,
  addressConfiguration: null,
  twimlApp: null,
  untouched: {},
};

/* ================= Configuração ================= */
section('Configuração');
const check = validateConfig();
if (check.ok) ok('Configuração válida', `${Object.keys(check).length} checagens sem problema`);
check.issues.forEach((i) => fail('config', i));
check.warnings.forEach((w) => warn('config', w));

info(`WhatsApp da Callink : ${config.twilio.whatsappFrom}`);
info(`Webhook inbound     : ${urls.whatsappInbound}`);
info(`Voice inbound       : ${urls.voiceInbound}`);
info(`WebSocket           : ${urls.ws}`);

/* ================= Sender WhatsApp ================= */
section('Sender WhatsApp da Callink');

let sender = null;
try {
  const list = await sendersApi.list();
  sender = (list.senders || []).find(
    (s) => s.sender_id === config.twilio.whatsappFrom || s.sid === config.twilio.whatsappSenderSid
  );
} catch (e) {
  fail('Não foi possível listar os senders', String(e.message).slice(0, 120));
}

if (!sender) {
  fail('Sender não encontrado', config.twilio.whatsappFrom);
  info('Sem sender não há como provisionar. Verifique CALLLINK_WHATSAPP_FROM.');
  process.exit(1);
}

ok('Sender', `${sender.sender_id} · ${sender.sid} · ${sender.status}`);
info(`WABA                : ${sender.configuration?.waba_id || '—'}`);
info(`voice_application   : ${sender.configuration?.voice_application_sid || '(vazio)'}  ← ponteiro do WBC`);
info(`quality rating      : ${sender.properties?.quality_rating || '—'}`);

snapshot.sender = {
  sid: sender.sid,
  senderId: sender.sender_id,
  status: sender.status,
  wabaId: sender.configuration?.waba_id || null,
  // ESTE é o campo que o provision altera. Vazio é valor significativo.
  voiceApplicationSid: sender.configuration?.voice_application_sid || '',
  webhookCallbackUrl: sender.webhook?.callback_url || '',
  webhookCallbackMethod: sender.webhook?.callback_method || '',
  statusCallbackUrl: sender.webhook?.status_callback_url || '',
};

if (snapshot.sender.voiceApplicationSid) {
  try {
    const app = await client.applications(snapshot.sender.voiceApplicationSid).fetch();
    warn(
      'O sender já aponta para um TwiML App de terceiro',
      `${app.sid} "${app.friendlyName}" → ${app.voiceUrl || '(vazio)'}`
    );
    info('O provision NÃO altera esse app: cria um dedicado e só troca o ponteiro do sender.');
    snapshot.sender.voiceApplicationFriendlyName = app.friendlyName;
    snapshot.sender.voiceApplicationVoiceUrl = app.voiceUrl || '';
  } catch {
    warn('voice_application_sid aponta para um app que não pôde ser lido', snapshot.sender.voiceApplicationSid);
  }
}

/* ================= Conversations Address ================= */
section('Conversations Address');

let address = null;
try {
  const list = await conversationsApi.listAddresses();
  address = (list.address_configurations || []).find(
    (a) => a.address === config.twilio.whatsappFrom && a.type === 'whatsapp'
  );
} catch (e) {
  fail('Não foi possível listar os addresses', String(e.message).slice(0, 120));
}

if (address) {
  const auto = address.auto_creation || {};
  const destino = auto.type === 'webhook' ? auto.webhook_url : auto.type === 'studio' ? `Studio ${auto.studio_flow_sid}` : auto.type;
  warn('Já existe um Address para este sender', `${address.sid} → ${destino}`);
  info('O provision vai ATUALIZAR este address e o restore devolve exatamente o que está aqui.');
  snapshot.addressConfiguration = {
    sid: address.sid,
    address: address.address,
    type: address.type,
    existedBefore: true,
    autoCreation: {
      enabled: Boolean(auto.enabled),
      type: auto.type || '',
      webhookUrl: auto.webhook_url || '',
      webhookMethod: auto.webhook_method || '',
      webhookFilters: auto.webhook_filters || [],
      studioFlowSid: auto.studio_flow_sid || '',
      studioRetryCount: auto.studio_retry_count ?? null,
      conversationServiceSid: auto.conversation_service_sid || '',
    },
  };
} else {
  ok('Nenhum Address existente para este sender', 'o provision vai CRIAR um — o restore o remove');
  snapshot.addressConfiguration = { existedBefore: false, address: config.twilio.whatsappFrom };
}

/* ================= TwiML App ================= */
section('TwiML App da Callink');

const APP_NAME = 'Callink WBC Voice (Demo)';
let app = null;
try {
  const apps = await client.applications.list({ limit: 50 });
  app = apps.find((a) => a.friendlyName === APP_NAME) || null;
  if (app) {
    ok('TwiML App já existe', `${app.sid} → ${app.voiceUrl || '(vazio)'}`);
    snapshot.twimlApp = { sid: app.sid, friendlyName: app.friendlyName, voiceUrl: app.voiceUrl || '', existedBefore: true };
  } else {
    ok('TwiML App ainda não existe', `o provision vai criar "${APP_NAME}"`);
    snapshot.twimlApp = { existedBefore: false, friendlyName: APP_NAME };
  }
} catch (e) {
  fail('Não foi possível listar TwiML Apps', String(e.message).slice(0, 120));
}

/* ================= Templates ================= */
section('Content Templates');

const voiceTpl = await templateStatus(config.content.voiceCtaSid);
if (!voiceTpl.configured) {
  warn('CALLLINK_VOICE_CTA_CONTENT_SID vazio', 'o provision vai criar o template com action VOICE_CALL');
} else if (voiceTpl.error) {
  fail('CTA de voz', voiceTpl.error);
} else {
  const verdict = evaluateVoiceCta(voiceTpl);
  const l = `${voiceTpl.friendlyName} · ${voiceTpl.buttonTypes.join(',')} · "${voiceTpl.voiceCallTitle || '—'}" · ${voiceTpl.approvalStatus}`;
  if (verdict.ok && verdict.titleMatches) ok('CTA de voz (VOICE_CALL)', l);
  else warn('CTA de voz precisa de atenção', `${l}${verdict.reason ? ` — ${verdict.reason}` : ''}`);
}

/* Templates pré-existentes com action de voz: registrados, nunca alterados. */
try {
  const todos = await twilioFetch('https://content.twilio.com/v1/Content?PageSize=100');
  const comVoz = [];
  for (const c of todos.contents || []) {
    for (const def of Object.values(c.types || {})) {
      for (const a of def.actions || []) {
        if (String(a.type).startsWith('VOICE_CALL')) {
          comVoz.push({ sid: c.sid, friendlyName: c.friendly_name, action: a.type, title: a.title || null });
        }
      }
    }
  }
  snapshot.untouched.voiceContentTemplates = comVoz;
  comVoz
    .filter((c) => c.sid !== config.content.voiceCtaSid)
    .forEach((c) => info(`pré-existente: ${c.sid} "${c.friendlyName}" ${c.action} "${c.title}" — não alterado`));
} catch {
  /* não crítico */
}

const webTpl = await templateStatus(config.content.webchatSid);
if (!webTpl.configured) {
  info('CALLLINK_WEBCHAT_CONTENT_SID vazio — o convite web vai como mensagem livre (janela de 24h).');
} else {
  ok('Template do convite web', `${webTpl.friendlyName} · ${webTpl.approvalStatus}`);
}

/* ================= O que NÃO tocamos ================= */
section('Recursos de outras demos (apenas registrados, nunca alterados)');

try {
  const list = await conversationsApi.listAddresses();
  const marisa = (list.address_configurations || []).find((a) => a.address === FOREIGN.marisaWhatsApp);
  if (marisa) {
    ok('Address da Marisa preservado', `${marisa.sid} → ${marisa.auto_creation?.webhook_url || marisa.auto_creation?.type}`);
    snapshot.untouched.marisaAddress = {
      sid: marisa.sid,
      address: marisa.address,
      webhookUrl: marisa.auto_creation?.webhook_url || '',
    };
  }
} catch {
  /* não crítico */
}

try {
  const numbers = await client.incomingPhoneNumbers.list({ limit: 50 });
  snapshot.untouched.phoneNumbers = numbers.map((n) => ({
    sid: n.sid,
    phoneNumber: n.phoneNumber,
    voiceUrl: n.voiceUrl || '',
  }));
  info(`${numbers.length} número(s) PSTN registrados — a Callink não altera nenhum deles.`);
  info('O WBC roteia pelo sender do WhatsApp, que é outro objeto.');
} catch {
  /* não crítico */
}

/* ================= Gravação ================= */
if (!existsSync(join(process.cwd(), 'docs'))) await mkdir(join(process.cwd(), 'docs'), { recursive: true });
await writeFile(STATE_FILE, JSON.stringify(snapshot, null, 2) + '\n', 'utf8');

line();
ok('Snapshot gravado', 'docs/calllink-original-state.json');
info('Nada foi modificado. Próximo passo: npm run calllink:provision');
line();
