/**
 * Registro do que a demo Callink criou ou modificou na conta Twilio.
 *
 * A conta é COMPARTILHADA (Marisa, Bourbon, HCor, WhatsApp Group, DPSP, Pague
 * Menos e outras). A regra é inegociável: qualquer script destrutivo desta demo
 * só pode tocar no que está registrado aqui.
 *
 * `modified` guarda o valor ORIGINAL — inclusive quando o original é vazio,
 * que é um valor significativo e precisa voltar como vazio no restore.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FILE = join(ROOT, 'CALLLINK_RESOURCES.json');

const EMPTY = {
  project: 'calllink-channel-orchestration-demo',
  note:
    'Somente recursos criados ou modificados pela demo Callink. ' +
    'Nenhum script desta demo toca em recurso fora desta lista.',
  accountSid: null,
  created: {
    taskQueues: [],
    workflows: [],
    addressConfigurations: [],
    twimlApps: [],
    contentTemplates: [],
    conversations: [],
    interactions: [],
    tasks: [],
  },
  modified: [],
  preExisting: {},
  updatedAt: null,
};

export async function loadResources() {
  if (!existsSync(FILE)) return structuredClone(EMPTY);
  try {
    const raw = JSON.parse(await readFile(FILE, 'utf8'));
    return { ...structuredClone(EMPTY), ...raw, created: { ...EMPTY.created, ...(raw.created || {}) } };
  } catch {
    return structuredClone(EMPTY);
  }
}

export async function saveResources(data) {
  data.updatedAt = new Date().toISOString();
  await writeFile(FILE, JSON.stringify(data, null, 2) + '\n', 'utf8');
  return data;
}

/** Registra um recurso criado. Idempotente por SID. */
export async function recordCreated(bucket, entry) {
  const data = await loadResources();
  if (!data.created[bucket]) data.created[bucket] = [];
  if (!data.created[bucket].some((e) => e.sid === entry.sid)) {
    data.created[bucket].push({ ...entry, createdAt: new Date().toISOString() });
    await saveResources(data);
  }
  return data;
}

/**
 * Registra a modificação de um recurso pré-existente.
 *
 * Só a PRIMEIRA modificação de cada (sid, field) é registrada: é ela que
 * carrega o valor verdadeiramente original. Rodar o provision duas vezes não
 * pode sobrescrever o original com o valor que nós mesmos gravamos.
 */
export async function recordModified(entry) {
  const data = await loadResources();
  const i = data.modified.findIndex((e) => e.sid === entry.sid && e.field === entry.field);
  if (i === -1) {
    data.modified.push({ ...entry, modifiedAt: new Date().toISOString() });
    await saveResources(data);
  }
  return data;
}

/** Snapshot nomeado de estado pré-existente (ex.: voice app do sender). */
export async function recordPreExisting(key, value) {
  const data = await loadResources();
  if (data.preExisting[key] === undefined) {
    data.preExisting[key] = { ...value, capturedAt: new Date().toISOString() };
    await saveResources(data);
  }
  return data;
}

/** O que precisa ser desfeito por `calllink:restore`. */
export async function pendingRestores() {
  const data = await loadResources();
  return {
    modified: data.modified,
    createdAddressConfigurations: data.created.addressConfigurations || [],
    createdTwimlApps: data.created.twimlApps || [],
    preExisting: data.preExisting,
  };
}

export { FILE as RESOURCES_FILE };
