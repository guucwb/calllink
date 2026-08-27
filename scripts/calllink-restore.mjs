#!/usr/bin/env node
/**
 * Restaura a conta ao estado anterior à demo Callink.
 *
 * Desfaz, na ordem inversa do provision:
 *   1. o ponteiro `voice_application_sid` do sender
 *   2. o Conversations Address — atualizado volta ao original; criado é removido
 *   3. o TwiML App criado por nós
 *
 * O que NÃO desfaz, e por quê:
 *   - fila e workflow da Callink: são recursos DEDICADOS, não atrapalham
 *     ninguém e serem removidos toda vez tornaria a demo lenta de remontar.
 *     Use `--purge-routing` se quiser removê-los também.
 *
 * Campo vazio é valor significativo: se o original era "", voltamos para "".
 *
 * Dry-run por padrão. Para aplicar: npm run calllink:restore -- --yes
 */

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { client, conversationsApi, sendersApi, twilioFetch } from '../server/lib/twilio.js';
import { config } from '../server/lib/config.js';
import { loadResources, saveResources } from '../server/lib/resources.js';
import { banner, section, ok, fail, warn, info, line } from './_ui.mjs';

const STATE_FILE = join(process.cwd(), 'docs', 'calllink-original-state.json');
const APPLY = process.argv.includes('--yes');
const PURGE_ROUTING = process.argv.includes('--purge-routing');

banner('Callink · restore');

if (!existsSync(STATE_FILE)) {
  fail('Snapshot não encontrado — não há para onde restaurar');
  info(STATE_FILE);
  process.exit(1);
}

const snapshot = JSON.parse(await readFile(STATE_FILE, 'utf8'));
const resources = await loadResources();
const planned = [];

/* ================= 1. Ponteiro de voz do sender ================= */
section('Ponteiro de voz do sender');

const senderSid = snapshot.sender?.sid || config.twilio.whatsappSenderSid;
let sender = null;
try {
  sender = await sendersApi.get(senderSid);
} catch (e) {
  fail('Não foi possível ler o sender', String(e.message).slice(0, 120));
}

if (sender) {
  const current = sender.configuration?.voice_application_sid || '';
  const original = snapshot.sender?.voiceApplicationSid ?? '';

  info(`atual    : ${current || '(vazio)'}`);
  info(`original : ${original || '(vazio)'}`);

  if (current === original) {
    ok('Já está no valor original', current || '(vazio)');
  } else {
    planned.push({
      what: 'sender.voice_application_sid',
      from: current,
      to: original,
      apply: async () => {
        // A API não aceita string vazia para limpar o ponteiro; quando o
        // original era vazio, avisamos em vez de fingir que restauramos.
        if (!original) {
          warn(
            'O original era vazio e a API não permite limpar este campo',
            'ajuste manualmente no Console se precisar do estado exatamente vazio'
          );
          return { ok: false, reason: 'original vazio' };
        }
        const r = await sendersApi.update(senderSid, { configuration: { voice_application_sid: original } });
        const applied = r.configuration?.voice_application_sid || '';
        return { ok: applied === original, applied };
      },
    });
  }
}

/* ================= 2. Conversations Address ================= */
section('Conversations Address');

const addresses = await conversationsApi.listAddresses().catch(() => ({ address_configurations: [] }));
const live = (addresses.address_configurations || []).find(
  (a) => a.address === config.twilio.whatsappFrom && a.type === 'whatsapp'
);

const createdByUs = (resources.created.addressConfigurations || []).find((a) => a.sid === live?.sid);

if (!live) {
  ok('Não existe Address para este sender', 'nada a restaurar');
} else if (createdByUs || snapshot.addressConfiguration?.existedBefore === false) {
  /* Criado por nós: não existia antes, então o estado original é "não existir". */
  planned.push({
    what: `Address ${live.sid} (criado pela Callink)`,
    from: live.auto_creation?.webhook_url || live.auto_creation?.type,
    to: '(removido — não existia antes)',
    apply: async () => {
      await conversationsApi.deleteAddress(live.sid);
      return { ok: true, applied: 'removido' };
    },
  });
} else {
  const original = snapshot.addressConfiguration?.autoCreation;
  const current = live.auto_creation || {};
  if (!original) {
    warn('Address pré-existente sem snapshot de auto_creation', live.sid);
  } else if (current.type === original.type && (current.webhook_url || '') === (original.webhookUrl || '')) {
    ok('Address já está no estado original', live.sid);
  } else {
    planned.push({
      what: `Address ${live.sid}`,
      from: current.webhook_url || current.type,
      to: original.type === 'studio' ? `Studio ${original.studioFlowSid}` : original.webhookUrl,
      apply: async () => {
        const form = {
          'AutoCreation.Enabled': String(original.enabled ?? true),
          'AutoCreation.Type': original.type || 'webhook',
        };
        if (original.type === 'studio' && original.studioFlowSid) {
          form['AutoCreation.StudioFlowSid'] = original.studioFlowSid;
          if (original.studioRetryCount != null) {
            form['AutoCreation.StudioRetryCount'] = String(original.studioRetryCount);
          }
        }
        if (original.type === 'webhook') {
          if (original.webhookUrl) form['AutoCreation.WebhookUrl'] = original.webhookUrl;
          if (original.webhookMethod) form['AutoCreation.WebhookMethod'] = original.webhookMethod;
          if (original.webhookFilters?.length) form['AutoCreation.WebhookFilters'] = original.webhookFilters;
        }
        if (original.conversationServiceSid) {
          form['AutoCreation.ConversationServiceSid'] = original.conversationServiceSid;
        }
        const r = await conversationsApi.updateAddress(live.sid, form);
        return { ok: true, applied: r.auto_creation?.webhook_url || r.auto_creation?.type };
      },
    });
  }
}

/* ================= 3. TwiML App ================= */
section('TwiML App');

for (const entry of resources.created.twimlApps || []) {
  let exists = true;
  try {
    await client.applications(entry.sid).fetch();
  } catch {
    exists = false;
  }
  if (!exists) {
    ok('TwiML App já não existe', entry.sid);
    continue;
  }
  planned.push({
    what: `TwiML App ${entry.sid} (${entry.friendlyName})`,
    from: 'existe',
    to: '(removido — criado pela Callink)',
    apply: async () => {
      await client.applications(entry.sid).remove();
      return { ok: true, applied: 'removido' };
    },
  });
}

/* ================= 3b. Content Templates ================= */
section('Content Templates');

for (const entry of resources.created.contentTemplates || []) {
  let exists = true;
  try {
    await twilioFetch(`https://content.twilio.com/v1/Content/${entry.sid}`);
  } catch {
    exists = false;
  }
  if (!exists) {
    ok('Template já não existe', entry.sid);
    continue;
  }
  planned.push({
    what: `Content Template ${entry.sid} (${entry.friendlyName})`,
    from: `action ${entry.action}`,
    to: '(removido — criado pela Callink)',
    apply: async () => {
      await twilioFetch(`https://content.twilio.com/v1/Content/${entry.sid}`, { method: 'DELETE' });
      return { ok: true, applied: 'removido' };
    },
  });
}
if (!(resources.created.contentTemplates || []).length) {
  info('Nenhum template criado por esta demo — os pré-existentes da conta não são tocados.');
}

/* ================= 4. Roteamento (opcional) ================= */
if (PURGE_ROUTING) {
  section('TaskRouter (--purge-routing)');
  const ws = client.taskrouter.v1.workspaces(config.twilio.workspaceSid);
  for (const w of resources.created.workflows || []) {
    planned.push({
      what: `Workflow ${w.sid}`,
      from: 'existe',
      to: '(removido)',
      apply: async () => {
        await ws.workflows(w.sid).remove();
        return { ok: true, applied: 'removido' };
      },
    });
  }
  for (const q of resources.created.taskQueues || []) {
    planned.push({
      what: `TaskQueue ${q.sid}`,
      from: 'existe',
      to: '(removido)',
      apply: async () => {
        await ws.taskQueues(q.sid).remove();
        return { ok: true, applied: 'removido' };
      },
    });
  }
} else {
  section('TaskRouter');
  info('Fila e workflow da Callink são dedicados e ficam. Para removê-los: --purge-routing');
}

/* ================= Execução ================= */
line();

if (!planned.length) {
  ok('Nada a restaurar', 'a conta já está no estado anterior à demo');
  line();
  process.exit(0);
}

section('Plano');
planned.forEach((p) => info(`${p.what}\n      ${p.from || '(vazio)'}  →  ${p.to || '(vazio)'}`));

if (!APPLY) {
  line();
  warn('Dry-run — nada foi alterado');
  console.log('  Para aplicar: npm run calllink:restore -- --yes\n');
  process.exit(0);
}

section('Aplicando');
let allOk = true;
for (const p of planned) {
  try {
    const r = await p.apply();
    if (r.ok) ok(p.what, r.applied || 'restaurado');
    else {
      allOk = false;
      fail(p.what, r.reason || `ficou "${r.applied}"`);
    }
  } catch (err) {
    allOk = false;
    fail(p.what, String(err.message).slice(0, 140));
  }
}

/* Limpa o registro do que foi efetivamente desfeito. */
if (allOk) {
  const data = await loadResources();
  data.modified = [];
  data.created.addressConfigurations = [];
  data.created.twimlApps = [];
    data.created.contentTemplates = [];
  if (PURGE_ROUTING) {
    data.created.workflows = [];
    data.created.taskQueues = [];
  }
  await saveResources(data);
}

line();
console.log(allOk ? 'Configuração original restaurada.\n' : 'Restauração incompleta — confira os itens acima.\n');
process.exit(allOk ? 0 : 1);
