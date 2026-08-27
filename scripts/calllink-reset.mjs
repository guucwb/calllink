#!/usr/bin/env node
/**
 * Reset da demo Callink — estado TRANSITÓRIO apenas.
 *
 * Limpa:
 *   - sessões da jornada e event timeline (memória + .calllink-state/)
 *   - cenário ativo (volta para WEB)
 *   - Conversations criadas por esta demo, quando seguro
 *   - Tasks desta demo, quando seguro
 *
 * NÃO destrói, por construção: WABA, sender, Conversations Address, TwiML App,
 * Flex Workspace, workers, fila/workflow, o snapshot em docs/ nem qualquer
 * recurso de outra demo.
 *
 * A trava de segurança nesta conta compartilhada é dupla: só mexemos em
 * Conversations com `attributes.demoProject === 'calllink-demo'` e em Tasks com
 * `demoScenario == 'calllink-channel-orchestration'`.
 */

import { rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../server/lib/config.js';
import { twilioFetch, conversationsService, listInteractionChannels, closeInteractionChannel, TR } from '../server/lib/twilio.js';
import { STATE_DIR } from '../server/lib/events.js';
import { banner, section, ok, warn, info, line } from './_ui.mjs';

const LOCAL = `http://localhost:${config.port}`;
const KEEP_CONVERSATIONS = process.argv.includes('--keep-conversations');

banner('Callink · reset');

const summary = { tasks: 0, interactions: 0, conversations: 0, errors: [] };

/* ================= 1. Estado local ================= */
section('Estado local');

try {
  const res = await fetch(`${LOCAL}/internal/calllink/reset`, { method: 'POST', signal: AbortSignal.timeout(6000) });
  if (res.ok) {
    const j = await res.json();
    ok('Memória limpa', `${j.journeys} jornada(s) · ${j.sessions} sessão(ões) · ${j.streams} stream(s)`);
    ok('Cenário', `voltou para ${j.scenario}`);
  } else {
    warn('Backend recusou o reset', `HTTP ${res.status}`);
  }
} catch {
  info('Backend não está no ar — limpando apenas o disco.');
}

if (existsSync(STATE_DIR)) {
  rmSync(STATE_DIR, { recursive: true, force: true });
  ok('.calllink-state removido', STATE_DIR.replace(process.cwd() + '/', ''));
} else {
  info('.calllink-state já não existia');
}

/* ================= 2. Tasks desta demo ================= */
section('Tasks da Callink');

let tasks = [];
try {
  const expr = encodeURIComponent(`demoScenario == '${config.demo.scenario}'`);
  const r = await twilioFetch(`${TR}/Tasks?EvaluateTaskAttributes=${expr}&PageSize=200`);
  tasks = r.tasks || [];
} catch (e) {
  summary.errors.push(`listar tasks: ${String(e.message).slice(0, 100)}`);
}

if (!tasks.length) {
  ok('Nenhuma task da Callink aberta', 'nada a encerrar');
} else {
  /* Fecha antes os canais de Interaction: libera a conversa e evita task presa. */
  const interactionSids = new Set();
  for (const t of tasks) {
    try {
      const a = JSON.parse(t.attributes || '{}');
      if (a.flexInteractionSid) interactionSids.add(a.flexInteractionSid);
    } catch {
      /* ignore */
    }
  }

  for (const sid of interactionSids) {
    try {
      const channels = await listInteractionChannels(sid);
      for (const ch of channels.channels || []) {
        if (ch.status === 'closed') continue;
        await closeInteractionChannel(sid, ch.sid);
        summary.interactions++;
      }
    } catch (e) {
      // Canal em 'setup' não aceita fechamento; a task é encerrada abaixo.
      summary.errors.push(`interaction ${sid}: ${String(e.message).slice(0, 80)}`);
    }
  }

  for (const t of tasks) {
    if (['completed', 'canceled'].includes(t.assignment_status)) continue;
    let done = false;
    for (const status of ['canceled', 'completed']) {
      try {
        await twilioFetch(`${TR}/Tasks/${t.sid}`, {
          method: 'POST',
          form: { AssignmentStatus: status, Reason: 'Callink demo reset' },
        });
        summary.tasks++;
        done = true;
        break;
      } catch {
        /* tenta o próximo status */
      }
    }
    if (!done) summary.errors.push(`não foi possível encerrar ${t.sid}`);
  }

  ok('Tasks encerradas', `${summary.tasks} de ${tasks.length}`);
  if (summary.interactions) ok('Canais de Interaction fechados', String(summary.interactions));
}

/* ================= 3. Conversations desta demo ================= */
section('Conversations da Callink');

if (KEEP_CONVERSATIONS) {
  info('--keep-conversations: nenhuma conversa foi removida.');
} else {
  try {
    const svc = conversationsService();
    const convos = await svc.conversations.list({ limit: 200 });
    let candidatas = 0;

    for (const c of convos) {
      let attrs = {};
      try {
        attrs = JSON.parse(c.attributes || '{}');
      } catch {
        continue;
      }

      /* Trava de segurança: SÓ o que esta demo marcou. */
      if (attrs.demoProject !== config.demo.prefix) continue;
      candidatas++;

      try {
        await svc.conversations(c.sid).remove();
        summary.conversations++;
      } catch (e) {
        summary.errors.push(`conversation ${c.sid}: ${String(e.message).slice(0, 80)}`);
      }
    }

    if (!candidatas) ok('Nenhuma conversa da Callink encontrada', 'nada a remover');
    else ok('Conversas removidas', `${summary.conversations} de ${candidatas} marcadas como calllink-demo`);
  } catch (e) {
    warn('Não foi possível listar conversations', String(e.message).slice(0, 100));
  }
}

/* ================= 4. Preservado ================= */
section('Preservado de propósito');
ok('Snapshot original', existsSync(join(process.cwd(), 'docs', 'calllink-original-state.json')) ? 'presente' : 'AUSENTE — rode calllink:inventory');
ok('CALLLINK_RESOURCES.json', existsSync(join(process.cwd(), 'CALLLINK_RESOURCES.json')) ? 'presente' : 'ausente');
info('Sender, Address, TwiML App, fila, workflow e workers permanecem como estão.');
info('Nenhum recurso de outra demo foi tocado.');

/* ================= Resultado ================= */
line();
if (summary.errors.length) {
  warn(`${summary.errors.length} aviso(s)`);
  summary.errors.slice(0, 6).forEach((e) => info(`- ${e}`));
  line();
}
console.log('CALLINK DEMO RESET');
console.log('READY\n');
