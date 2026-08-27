/**
 * Roteamento TaskRouter da Callink.
 *
 * Cria recursos DEDICADOS — fila e workflow próprios. Não altera, não reusa e
 * não repriorizada nada de outra demo. O `default_filter` aponta para a fila de
 * fallback já existente da conta ("Everyone"), sem modificá-la.
 *
 * O filtro é agnóstico de canal de propósito: a MESMA fila atende a task de
 * chat (cenário 1) e a de voz (cenário 2).
 *
 * Idempotente: rodar duas vezes não cria duplicata.
 */

import { client } from './twilio.js';
import { config } from './config.js';
import { loadResources, recordCreated } from './resources.js';

const workspace = () => client.taskrouter.v1.workspaces(config.twilio.workspaceSid);

function workflowConfiguration(queueSid) {
  return {
    task_routing: {
      filters: [
        {
          filter_friendly_name: 'Callink — Atendimento (chat e voz)',
          // Agnóstico de canal: chat e voice da Callink caem na mesma fila.
          expression: `demoScenario == '${config.demo.scenario}'`,
          targets: [{ queue: queueSid, priority: 10, timeout: 300 }],
        },
      ],
      default_filter: config.twilio.fallbackQueueSid ? { queue: config.twilio.fallbackQueueSid } : undefined,
    },
  };
}

export async function provision({ log = console.log } = {}) {
  const result = { queueSid: null, workflowSid: null, created: [], reused: [] };

  /* ---------- Fila ---------- */
  const queues = await workspace().taskQueues.list({ limit: 100 });
  let queue = queues.find((q) => q.friendlyName === config.demo.queueFriendlyName);

  if (queue) {
    result.reused.push(`TaskQueue ${queue.sid}`);
    log(`↺ Fila já existe: ${queue.friendlyName} (${queue.sid})`);
  } else {
    queue = await workspace().taskQueues.create({
      friendlyName: config.demo.queueFriendlyName,
      // 1==1 porque NENHUM worker desta conta compartilhada tem skills definidas.
      // Numa operação real seria routing.skills HAS 'calllink_atendimento'.
      targetWorkers: '1==1',
      maxReservedWorkers: 1,
      taskOrder: 'FIFO',
    });
    result.created.push(`TaskQueue ${queue.sid}`);
    log(`✓ Fila criada: ${queue.friendlyName} (${queue.sid})`);
    await recordCreated('taskQueues', { sid: queue.sid, friendlyName: queue.friendlyName });
  }
  result.queueSid = queue.sid;

  /* ---------- Workflow ---------- */
  const configuration = JSON.stringify(workflowConfiguration(queue.sid));
  const workflows = await workspace().workflows.list({ limit: 100 });
  let workflow = workflows.find((w) => w.friendlyName === config.demo.workflowFriendlyName);

  if (workflow) {
    workflow = await workspace().workflows(workflow.sid).update({ configuration });
    result.reused.push(`Workflow ${workflow.sid}`);
    log(`↺ Workflow já existe (config sincronizada): ${workflow.friendlyName} (${workflow.sid})`);
  } else {
    workflow = await workspace().workflows.create({
      friendlyName: config.demo.workflowFriendlyName,
      configuration,
      taskReservationTimeout: 300,
    });
    result.created.push(`Workflow ${workflow.sid}`);
    log(`✓ Workflow criado: ${workflow.friendlyName} (${workflow.sid})`);
    await recordCreated('workflows', { sid: workflow.sid, friendlyName: workflow.friendlyName });
  }
  result.workflowSid = workflow.sid;

  return result;
}

/* Cache de processo: o handoff não pode gastar chamadas de API na hora H. */
let cached = null;

/**
 * SIDs de roteamento da Callink, provisionando se necessário.
 * Valida que os SIDs registrados ainda existem antes de confiar neles.
 */
export async function ensureRouting({ log = () => {} } = {}) {
  if (cached) return cached;

  // Um SID explícito no .env vence — permite fixar o roteamento sem provisionar.
  const envWorkflow = (process.env.CALLLINK_FLEX_WORKFLOW_SID || '').trim();
  const envQueue = (process.env.CALLLINK_FLEX_QUEUE_SID || '').trim();
  if (envWorkflow && envQueue) {
    cached = { queueSid: envQueue, workflowSid: envWorkflow, source: 'env' };
    return cached;
  }

  const data = await loadResources();
  const q = data.created.taskQueues?.[0]?.sid;
  const w = data.created.workflows?.[0]?.sid;

  if (q && w) {
    try {
      await workspace().taskQueues(q).fetch();
      await workspace().workflows(w).fetch();
      cached = { queueSid: q, workflowSid: w, source: 'resources' };
      return cached;
    } catch {
      log('Recursos registrados não existem mais — reprovisionando.');
    }
  }

  const p = await provision({ log });
  cached = { queueSid: p.queueSid, workflowSid: p.workflowSid, source: 'provisioned' };
  return cached;
}

export function clearCache() {
  cached = null;
}
