/** Saída padronizada dos scripts da Callink. Nenhum segredo passa por aqui. */

const C = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

export const banner = (t) =>
  console.log(`\n${C.bold}${t}${C.reset}\n${C.dim}${'─'.repeat(Math.min(70, t.length + 22))}${C.reset}`);
export const section = (t) => console.log(`\n${C.cyan}▸ ${t}${C.reset}`);
export const ok = (t, e) => console.log(`${C.green}✔${C.reset} ${t}${e ? `  ${C.dim}${e}${C.reset}` : ''}`);
export const fail = (t, e) => console.log(`${C.red}✘${C.reset} ${t}${e ? `  ${C.dim}${e}${C.reset}` : ''}`);
export const warn = (t, e) => console.log(`${C.yellow}⚠${C.reset} ${t}${e ? `  ${C.dim}${e}${C.reset}` : ''}`);
export const info = (t) => console.log(`  ${C.dim}${t}${C.reset}`);
export const line = () => console.log('');

/**
 * Coletor de resultados.
 *
 * `pass()` LANÇA se não houver evidência: é a trava que impede marcar ✔ por
 * inferência. `blocked()` existe para separar dependência externa de bug
 * nosso — a distinção que o preflight precisa deixar clara.
 */
export function checklist() {
  const results = [];
  return {
    pass(label, evidence) {
      if (!evidence) throw new Error(`check "${label}" sem evidência — proibido marcar ✔ por inferência`);
      results.push({ label, status: 'pass', evidence });
      ok(label, evidence);
    },
    fail(label, evidence) {
      results.push({ label, status: 'fail', evidence });
      fail(label, evidence);
    },
    /** Dependência EXTERNA não satisfeita (Meta, template, capability). */
    blocked(label, evidence) {
      results.push({ label, status: 'blocked', evidence });
      console.log(`${C.yellow}✖${C.reset} ${label}  ${C.dim}${evidence}${C.reset}`);
    },
    warn(label, evidence) {
      results.push({ label, status: 'warn', evidence });
      warn(label, evidence);
    },
    skip(label, evidence) {
      results.push({ label, status: 'skip', evidence });
      console.log(`${C.dim}·${C.reset} ${C.dim}${label}  ${evidence || ''}${C.reset}`);
    },
    get results() {
      return results;
    },
    get failed() {
      return results.filter((r) => r.status === 'fail');
    },
    get blockedItems() {
      return results.filter((r) => r.status === 'blocked');
    },
    get warned() {
      return results.filter((r) => r.status === 'warn');
    },
  };
}

/** Pergunta sim/não no terminal. Usado onde só o humano pode julgar. */
export async function ask(question) {
  process.stdout.write(`\n  ${C.bold}${question}${C.reset} [s/N] `);
  const answer = await new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', (d) => {
      process.stdin.pause();
      resolve(String(d).trim().toLowerCase());
    });
  });
  return ['s', 'sim', 'y', 'yes'].includes(answer);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Espera uma condição virar verdadeira, mostrando progresso. */
export async function waitFor(label, fn, { timeoutMs = 180000, intervalMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  process.stdout.write(`  ${C.dim}aguardando: ${label}${C.reset}`);
  while (Date.now() < deadline) {
    try {
      const r = await fn();
      if (r) {
        process.stdout.write('\n');
        return r;
      }
    } catch {
      /* segue tentando */
    }
    process.stdout.write('.');
    await sleep(intervalMs);
  }
  process.stdout.write('\n');
  throw new Error(`timeout aguardando: ${label}`);
}

export { C };
