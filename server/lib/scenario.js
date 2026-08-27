/**
 * Cenário ativo da demonstração.
 *
 * Requisito de operação: trocar entre os dois cenários no dia da apresentação
 * NÃO pode exigir edição de `.env` nem de código. O Control Center escreve
 * aqui, o webhook de WhatsApp lê daqui, e o valor sobrevive a restart do
 * backend (arquivo em .calllink-state/).
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { STATE_DIR } from './events.js';

const FILE = join(STATE_DIR, 'scenario.json');

export const SCENARIOS = {
  WEB: {
    key: 'WEB',
    label: 'WhatsApp → Web → Flex',
    journey: 'whatsapp_web_flex',
    targetChannel: 'web',
  },
  VOICE: {
    key: 'VOICE',
    label: 'WhatsApp → Voice → Flex',
    journey: 'whatsapp_voice_flex',
    targetChannel: 'whatsapp_voice',
  },
};

const DEFAULT = 'WEB';

let current = null;

function readDisk() {
  try {
    if (!existsSync(FILE)) return null;
    const { scenario } = JSON.parse(readFileSync(FILE, 'utf8'));
    return SCENARIOS[scenario] ? scenario : null;
  } catch {
    return null;
  }
}

/** Cenário ativo. Lê o disco na primeira consulta e mantém em memória. */
export function activeScenario() {
  if (!current) current = readDisk() || DEFAULT;
  return SCENARIOS[current];
}

/**
 * Troca o cenário ativo.
 * @returns {{ok:boolean, scenario?:object, reason?:string}}
 */
export function setScenario(key) {
  const upper = String(key || '').toUpperCase();
  if (!SCENARIOS[upper]) {
    return { ok: false, reason: `cenário desconhecido: ${key}. Use WEB ou VOICE.` };
  }
  current = upper;
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(FILE, JSON.stringify({ scenario: upper, at: new Date().toISOString() }, null, 2), 'utf8');
  } catch {
    /* sem disco a troca ainda vale nesta execução */
  }
  return { ok: true, scenario: SCENARIOS[upper] };
}

/** Volta ao padrão. Usado pelo reset. */
export function resetScenario() {
  current = DEFAULT;
  try {
    if (existsSync(FILE)) rmSync(FILE, { force: true });
  } catch {
    /* ignore */
  }
  return SCENARIOS[DEFAULT];
}

export { FILE as SCENARIO_FILE };
