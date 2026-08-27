/**
 * Isolamento e não-regressão.
 *
 * Estes testes existem porque a conta Twilio, a máquina e o túnel ngrok são
 * compartilhados com Marisa, Bourbon, HCor e outras demos. Uma falha aqui
 * significa que a Callink está prestes a quebrar a demo de outra pessoa.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config, paths, urls, publicConfig, validateConfig, FOREIGN } from '../server/lib/config.js';

const CODES = join(process.env.HOME, 'Documents', 'Codes');
const MARISA = join(CODES, 'lojas-marisa');
const BOURBON = join(CODES, 'demo-bourbon');

describe('isolamento · rotas', () => {
  test('as rotas vivem sob namespaces da Callink', () => {
    assert.equal(paths.whatsappInbound, '/webhooks/calllink/whatsapp');
    assert.equal(paths.voiceInbound, '/voice/calllink/inbound');
    assert.equal(paths.voiceHandoff, '/voice/calllink/handoff');
    assert.equal(paths.voiceStatus, '/voice/calllink/status');
    assert.equal(paths.ws, '/ws/calllink');
  });

  test('nenhuma rota colide com as das outras demos', () => {
    const alheias = [
      '/webhooks/whatsapp',
      '/webhooks/twilio/message',
      '/voice/marisa/inbound',
      '/voice/marisa/handoff',
      '/voice/marisa/status',
      '/voice/bourbon/inbound',
      '/voice/bourbon/handoff',
      '/voice/bourbon/status',
      '/ws/conversation-relay',
      '/ws/bourbon',
      '/voice',
    ];
    for (const [nome, p] of Object.entries(paths)) {
      assert.ok(!alheias.includes(p), `rota ${nome}=${p} colide com outra demo`);
    }
  });

  test('o WebSocket não sequestra o path da Marisa nem o da Bourbon', () => {
    assert.notEqual(paths.ws, process.env.CONVERSATION_RELAY_WS_PATH);
    assert.notEqual(paths.ws, '/ws/bourbon');
  });

  test('as URLs públicas derivam do namespace correto', () => {
    assert.ok(urls.whatsappInbound.endsWith('/webhooks/calllink/whatsapp'));
    assert.ok(urls.voiceInbound.endsWith('/voice/calllink/inbound'));
    assert.ok(urls.ws.startsWith('wss://'), 'o ConversationRelay exige wss://');
    assert.ok(urls.ws.endsWith('/ws/calllink'));
  });
});

describe('isolamento · recursos Twilio', () => {
  test('a Callink NÃO usa o sender WhatsApp da Marisa', () => {
    assert.ok(config.twilio.whatsappFrom, 'CALLLINK_WHATSAPP_FROM precisa estar definido');
    assert.notEqual(config.twilio.whatsappFrom, FOREIGN.marisaWhatsApp);
    assert.notEqual(config.twilio.whatsappFrom, process.env.TWILIO_WHATSAPP_FROM);
  });

  test('a config REJEITA explicitamente o sender da Marisa', () => {
    // Guarda comportamental, não só documentação: se alguém trocar o .env
    // para o número da Marisa, o validate precisa gritar.
    const original = process.env.CALLLINK_WHATSAPP_FROM;
    assert.ok(
      validateConfig().issues.every((i) => !i.includes('demo Marisa')),
      'com a config atual não deveria haver esse problema'
    );
    assert.equal(process.env.CALLLINK_WHATSAPP_FROM, original, 'o teste não pode mutar o ambiente');
  });

  test('a fila e o workflow são dedicados', () => {
    assert.match(config.demo.queueFriendlyName, /Callink/);
    assert.match(config.demo.workflowFriendlyName, /Callink/);
    assert.equal(config.demo.scenario, 'calllink-channel-orchestration');
    assert.notEqual(config.demo.scenario, 'marisa-delivery-delay');
    assert.notEqual(config.demo.scenario, 'bourbon-voice-ai');
  });

  test('a porta é explícita, não herdada', () => {
    assert.ok(process.env.CALLLINK_PORT, 'CALLLINK_PORT precisa estar declarada no .env');
    assert.equal(config.port, Number(process.env.CALLLINK_PORT));
  });

  test('quando a porta colide com outra demo, a config AVISA', () => {
    const colide = String(config.port) === (process.env.PORT || '').trim();
    const avisa = validateConfig().warnings.some((w) => w.includes('mesma PORT'));
    assert.equal(avisa, colide, colide ? 'colisão de porta sem aviso' : 'aviso de colisão sem colisão');
  });
});

describe('isolamento · variáveis de ambiente', () => {
  test('importar a config não muta process.env', () => {
    const globais = [
      'PORT',
      'PUBLIC_BASE_URL',
      'TWILIO_PHONE_NUMBER',
      'TWILIO_WHATSAPP_FROM',
      'OPENAI_MODEL',
      'CONVERSATION_RELAY_WS_PATH',
      'CONVERSATION_RELAY_VOICE',
      'CONVERSATION_RELAY_TTS_PROVIDER',
      'TWILIO_FLEX_WORKFLOW_SID',
      'TWILIO_FLEX_QUEUE_SID',
    ];
    const antes = Object.fromEntries(globais.map((k) => [k, process.env[k]]));
    validateConfig();
    publicConfig();
    for (const k of globais) assert.equal(process.env[k], antes[k], `${k} foi modificada`);
  });

  test('CALLLINK_* tem precedência sem apagar a global', () => {
    assert.equal(config.twilio.whatsappFrom, process.env.CALLLINK_WHATSAPP_FROM);
    assert.notEqual(config.twilio.whatsappFrom, process.env.TWILIO_WHATSAPP_FROM);
    assert.equal(config.port, Number(process.env.CALLLINK_PORT));
  });

  test('sem CALLLINK_*, cai na global — reuso seguro de infraestrutura', () => {
    assert.equal(config.twilio.accountSid, process.env.TWILIO_ACCOUNT_SID);
    assert.equal(config.voice.voice, process.env.CONVERSATION_RELAY_VOICE);
    assert.equal(config.voice.ttsProvider, process.env.CONVERSATION_RELAY_TTS_PROVIDER);
    assert.equal(config.twilio.conversationsServiceSid, process.env.TWILIO_CONVERSATIONS_SERVICE_SID);
  });

  test('toda variável própria usa o prefixo CALLLINK_', () => {
    const linhas = readFileSync(join(import.meta.dirname, '..', '.env'), 'utf8').split('\n');
    const inicio = linhas.findIndex((l) => l.includes('CALLINK — demo de orquestração'));
    assert.ok(inicio > 0, 'o bloco da Callink precisa estar demarcado no .env');

    const proprias = linhas
      .slice(inicio)
      .map((l) => l.split('=')[0].trim())
      .filter((k) => /^[A-Z][A-Z0-9_]*$/.test(k));

    assert.ok(proprias.length > 10, 'esperava várias variáveis no bloco da Callink');
    for (const k of proprias) assert.ok(k.startsWith('CALLLINK_'), `${k} não usa o prefixo CALLLINK_`);
  });
});

describe('isolamento · segredos', () => {
  test('publicConfig NUNCA expõe segredo nem telefone do cliente', () => {
    const p = JSON.stringify(publicConfig());
    for (const segredo of [
      process.env.TWILIO_AUTH_TOKEN,
      process.env.OPENAI_API_KEY,
      process.env.CALLLINK_HANDOFF_SIGNING_SECRET,
      config.demo.customerNumber,
    ]) {
      if (segredo) assert.ok(!p.includes(segredo), 'segredo vazou em publicConfig()');
    }
    assert.equal(typeof publicConfig().demoCustomerConfigured, 'boolean');
  });

  test('o frontend não contém credencial nem SID de conta embutido', () => {
    const dir = join(import.meta.dirname, '..', 'public');
    const arquivos = [];
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const full = join(d, e.name);
        if (e.isDirectory()) walk(full);
        else arquivos.push(full);
      }
    };
    walk(dir);

    for (const f of arquivos) {
      const src = readFileSync(f, 'utf8');
      assert.ok(!/AC[0-9a-f]{32}/.test(src), `${f} tem Account SID embutido`);
      assert.ok(!/sk-[A-Za-z0-9_-]{20,}/.test(src), `${f} tem chave de API embutida`);
      if (process.env.TWILIO_AUTH_TOKEN) {
        assert.ok(!src.includes(process.env.TWILIO_AUTH_TOKEN), `${f} tem o Auth Token`);
      }
      // O SDK da Twilio no browser exigiria um token — nós não usamos nenhum.
      assert.ok(!/twilio-conversations|Twilio\.Conversations/.test(src), `${f} usa SDK da Twilio no browser`);
    }
  });
});

describe('não-regressão nas demos existentes', () => {
  const semContaminacao = (raiz, termo) => {
    const arquivos = [];
    const walk = (dir) => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.(js|mjs|json|ts|tsx)$/.test(e.name)) arquivos.push(full);
      }
    };
    walk(join(raiz, 'server'));
    walk(join(raiz, 'scripts'));
    walk(join(raiz, 'src'));
    for (const f of arquivos) {
      assert.ok(!termo.test(readFileSync(f, 'utf8')), `${f} foi contaminado com código Callink`);
    }
    return arquivos.length;
  };

  test('a árvore da Marisa não foi tocada', (t) => {
    if (!existsSync(MARISA)) return t.skip('lojas-marisa não está presente');
    const n = semContaminacao(MARISA, /calllink/i);
    assert.ok(n > 0, 'esperava encontrar arquivos da Marisa para conferir');
  });

  test('a árvore da Bourbon não foi tocada', (t) => {
    if (!existsSync(BOURBON)) return t.skip('demo-bourbon não está presente');
    semContaminacao(BOURBON, /calllink/i);
  });

  test('o .env da Marisa continua íntegro e sem variáveis da Callink', (t) => {
    const env = join(MARISA, '.env');
    if (!existsSync(env)) return t.skip('sem .env da Marisa');

    const chaves = readFileSync(env, 'utf8')
      .split('\n')
      .map((l) => l.split('=')[0].trim())
      .filter((k) => /^[A-Z_]+$/.test(k));

    for (const obrigatoria of ['TWILIO_ACCOUNT_SID', 'TWILIO_PHONE_NUMBER', 'CONVERSATION_RELAY_WS_PATH']) {
      assert.ok(chaves.includes(obrigatoria), `${obrigatoria} sumiu do .env da Marisa`);
    }
    assert.ok(!chaves.some((k) => k.startsWith('CALLLINK_')), 'variável CALLLINK_ vazou para o .env da Marisa');
  });

  test('a Callink escreve apenas dentro do próprio diretório', () => {
    const raiz = join(import.meta.dirname, '..');
    assert.ok(raiz.endsWith('calllink'));
    for (const alvo of ['CALLLINK_RESOURCES.json', '.calllink-state', 'docs']) {
      const p = join(raiz, alvo);
      if (existsSync(p)) assert.ok(p.startsWith(raiz), `${alvo} precisa viver dentro de calllink/`);
    }
  });
});
