/**
 * Registro das validações LIVE.
 *
 * Existe porque "estruturalmente pronto" e "comprovado com telefone real" são
 * afirmações diferentes, e o preflight não pode misturá-las. Só o e2e ao vivo
 * escreve aqui, e é este arquivo que autoriza o preflight a dizer
 * READY FOR DEMO.
 *
 * O registro carrega uma IMPRESSÃO DIGITAL do ambiente validado. Se o sender,
 * o TwiML App, o template do CTA ou a URL pública mudarem, a validação anterior
 * deixa de valer — validação de um ambiente não prova outro.
 *
 * Fica em docs/ e não em .calllink-state/ de propósito: é evidência, e
 * sobrevive ao reset.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, urls } from './config.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOCS = join(ROOT, 'docs');
const FILE = join(DOCS, 'live-validation.json');

/** O que precisa ser igual para que a validação anterior continue valendo. */
export function fingerprint() {
  return {
    publicBaseUrl: config.publicBaseUrl,
    whatsappFrom: config.twilio.whatsappFrom,
    twimlAppSid: config.twilio.twimlAppSid || null,
    voiceCtaContentSid: config.content.voiceCtaSid || null,
    wbcMode: config.voice.wbcMode,
    wsUrl: urls.ws,
  };
}

function read() {
  if (!existsSync(FILE)) return { scenarios: {} };
  try {
    const raw = JSON.parse(readFileSync(FILE, 'utf8'));
    return { scenarios: {}, ...raw };
  } catch {
    return { scenarios: {} };
  }
}

/**
 * Registra que um cenário passou no e2e ao vivo.
 *
 * @param {'WEB'|'VOICE'} scenario
 * @param {{evidence: Array<{label:string, valor:string}>}} data
 */
export function recordLiveValidation(scenario, { evidence = [] } = {}) {
  const state = read();
  state.scenarios[scenario] = {
    validatedAt: new Date().toISOString(),
    fingerprint: fingerprint(),
    evidence,
  };
  state.updatedAt = new Date().toISOString();
  mkdirSync(DOCS, { recursive: true });
  writeFileSync(FILE, JSON.stringify(state, null, 2) + '\n', 'utf8');
  return state.scenarios[scenario];
}

/**
 * Estado da validação live de um cenário.
 *
 * @returns {{status:'VALIDATED'|'STALE'|'UNVERIFIED', validatedAt?:string, changed?:string[]}}
 */
export function liveStatus(scenario) {
  const entry = read().scenarios?.[scenario];
  if (!entry) return { status: 'UNVERIFIED' };

  const atual = fingerprint();
  const changed = Object.keys(atual).filter((k) => String(atual[k]) !== String(entry.fingerprint?.[k]));

  if (changed.length) return { status: 'STALE', validatedAt: entry.validatedAt, changed };
  return { status: 'VALIDATED', validatedAt: entry.validatedAt, evidence: entry.evidence };
}

/** Descarta as validações — usado quando o ambiente muda de propósito. */
export function clearLiveValidation() {
  if (existsSync(FILE)) rmSync(FILE, { force: true });
}

export { FILE as LIVE_VALIDATION_FILE };
