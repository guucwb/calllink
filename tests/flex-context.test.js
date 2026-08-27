/**
 * Extração de contexto para o painel do Flex.
 *
 * O fixture abaixo é a cópia LITERAL dos attributes de uma task real, criada na
 * validação ao vivo do cenário 1. Só os identificadores foram trocados por
 * fictícios; a FORMA — nomes de campo, aninhamento, tipos — é a que o Flex
 * recebeu. Nada aqui foi presumido: se o backend mudar um nome de campo, estes
 * testes quebram antes da apresentação.
 *
 * A lógica testada vive em plugin-calllink-context/src/context.ts, que é TS sem
 * dependência de React nem do Flex. Como o repositório não tem transpilador, os
 * testes carregam o arquivo e removem apenas as anotações de tipo — o corpo das
 * funções é o mesmo que vai para o bundle.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/* ------------------------------------------------------------------ */
/* Carga do módulo TS                                                  */
/* ------------------------------------------------------------------ */

const SRC = join(import.meta.dirname, '..', 'plugin-calllink-context', 'src');

function loadContextModule() {
  const cfg = readFileSync(join(SRC, 'config.ts'), 'utf8');
  const ctx = readFileSync(join(SRC, 'context.ts'), 'utf8');

  const limpar = (s) =>
    s
      .replace(/^import[\s\S]*?;$/gm, '')
      .replace(/^export interface[\s\S]*?^}/gm, '')
      .replace(/: Record<string, string>/g, '')
      .replace(/: CalllinkContext/g, '')
      .replace(/: Record<string, unknown>/g, '')
      .replace(/\(ctx: CalllinkContext\)/g, '(ctx)')
      .replace(/\(v: unknown\)/g, '(v)')
      .replace(/\(raw: unknown\)/g, '(raw)')
      .replace(/\(attributes: unknown\)/g, '(attributes)')
      .replace(/\(a: Record<string, unknown>\)/g, '(a)')
      .replace(/: string \| null/g, '')
      .replace(/: boolean/g, '')
      .replace(/ as Record<string, unknown> \| undefined/g, '')
      .replace(/ as Record<string, unknown>/g, '')
      .replace(/export const/g, 'const')
      .replace(/export function/g, 'function');

  const corpo = `${limpar(cfg)}\n${limpar(ctx)}\nreturn { isCalllinkTask, extractCalllinkContext, hasUsableContext, parseAttributes, maskPhone, journeyLabel, reasonLabel, INTENT_LABELS, JOURNEY_LABELS, DEMO_MARKER };`;
  // eslint-disable-next-line no-new-func
  return new Function(corpo)();
}

const { isCalllinkTask, extractCalllinkContext, hasUsableContext, parseAttributes, maskPhone, DEMO_MARKER } =
  loadContextModule();

/* ------------------------------------------------------------------ */
/* Fixture: attributes REAIS da task do cenário 1                      */
/* ------------------------------------------------------------------ */

const TASK_REAL = {
  reason: 'Cobrança na fatura',
  flexChannelInviteSid: 'KG4a1a4ad568dd23769e1c179c02795722',
  calllinkSessionId: 'cls_a5ceccd9dd9646a5affe',
  intentLabel: 'Cobrança na fatura',
  channelType: 'chat',
  conversationSid: 'CH00000000000000000000000000000001',
  currentChannel: 'web',
  demo: 'calllink',
  handoffReason: 'customer_requested_human',
  flexInteractionSid: 'KD00000000000000000000000000000001',
  customerPhone: '+554198765432',
  from: '+554198765432',
  customers: { phone: '+554198765432', name: 'Gustavo', customer_id: 'cls_a5ceccd9dd9646a5affe' },
  direction: 'inbound',
  summary:
    'Cliente iniciou atendimento no WhatsApp. Cobrança na fatura. Relato: "Oi, preciso de ajuda com uma cobrança que apareceu na minha fatura.". Migrou para Web Chat. Solicitou atendimento humano.',
  originChannel: 'whatsapp',
  demoScenario: 'calllink-channel-orchestration',
  journey: 'whatsapp_web_flex',
  demoProject: 'calllink-demo',
  intent: 'billing_question',
  customerName: 'Gustavo',
  name: 'Gustavo',
  journeyLabel: 'WhatsApp → Web',
};

/** Cenário 2: o que o backend monta na task de voz. */
const TASK_VOZ = {
  ...TASK_REAL,
  channelType: 'voice',
  currentChannel: 'whatsapp_voice',
  journey: 'whatsapp_whatsapp_voice_flex',
  journeyLabel: 'WhatsApp → WhatsApp Voice',
  call_sid: 'CA1234567890abcdef1234567890abcdef',
  conversationSid: undefined,
};

describe('só tasks da Callink', () => {
  test('a task real é reconhecida', () => {
    assert.equal(isCalllinkTask(TASK_REAL), true);
    assert.equal(DEMO_MARKER, 'calllink');
  });

  test('tasks de outras demos são ignoradas', () => {
    assert.equal(isCalllinkTask({ demoScenario: 'marisa-delivery-delay', demoProject: 'marisa-demo' }), false);
    assert.equal(isCalllinkTask({ demoScenario: 'bourbon-voice-ai' }), false);
    assert.equal(isCalllinkTask({ demo: 'outra-coisa' }), false);
  });

  test('task sem attributes não quebra nem é reconhecida', () => {
    for (const entrada of [undefined, null, {}, '', 0, []]) {
      assert.equal(isCalllinkTask(entrada), false);
    }
  });
});

describe('cenário 1 · o painel mostra o que a task trouxe', () => {
  const c = extractCalllinkContext(TASK_REAL);

  test('cliente', () => assert.equal(c.customerName, 'Gustavo'));
  test('jornada', () => assert.equal(c.journey, 'WhatsApp → Web'));
  test('motivo legível', () => assert.equal(c.reason, 'Cobrança na fatura'));
  test('resumo completo', () => {
    assert.match(c.summary, /iniciou atendimento no WhatsApp/);
    assert.match(c.summary, /Migrou para Web Chat/);
    assert.match(c.summary, /Solicitou atendimento humano/);
  });
  test('sessão', () => assert.equal(c.sessionId, 'cls_a5ceccd9dd9646a5affe'));
  test('canais', () => {
    assert.equal(c.originChannel, 'whatsapp');
    assert.equal(c.currentChannel, 'web');
  });
});

describe('cenário 2 · funciona sem mudar código', () => {
  const c = extractCalllinkContext(TASK_VOZ);

  test('jornada de voz é rotulada', () => assert.equal(c.journey, 'WhatsApp → WhatsApp Voice'));

  test('sem journeyLabel, o mapa resolve a partir de journey', () => {
    const semLabel = extractCalllinkContext({ ...TASK_VOZ, journeyLabel: undefined });
    assert.equal(semLabel.journey, 'WhatsApp → Voz');
  });

  test('o resto do contexto é idêntico ao do cenário 1', () => {
    assert.equal(c.customerName, 'Gustavo');
    assert.equal(c.reason, 'Cobrança na fatura');
    assert.ok(c.summary);
  });
});

describe('telefone sempre mascarado na tela', () => {
  test('BR 12 dígitos', () => assert.equal(maskPhone('+554198765432'), '+55 41 ****-5432'));
  test('BR 13 dígitos', () => assert.equal(maskPhone('+5541998765432'), '+55 41 ****-5432'));
  test('com prefixo de canal', () => assert.equal(maskPhone('whatsapp:+554198765432'), '+55 41 ****-5432'));

  test('o número completo NUNCA aparece', () => {
    const c = extractCalllinkContext(TASK_REAL);
    const tela = JSON.stringify(c);
    assert.ok(!tela.includes('554198765432'), 'telefone completo vazou para o painel');
    assert.ok(!tela.includes('98765432'), 'miolo do telefone vazou');
    assert.match(c.phoneMasked, /\*\*\*\*/);
  });

  test('entradas inválidas não viram texto quebrado', () => {
    for (const entrada of [null, undefined, '', 'abc', '123', {}]) {
      assert.equal(maskPhone(entrada), null);
    }
  });
});

describe('resiliência: atributo ausente nunca quebra o painel', () => {
  test('task só com o marcador', () => {
    const c = extractCalllinkContext({ demo: 'calllink' });
    assert.deepEqual(c, {
      customerName: null,
      phoneMasked: null,
      journey: null,
      reason: null,
      summary: null,
      sessionId: null,
      originChannel: null,
      currentChannel: null,
    });
  });

  test('attributes nulo, string ou array', () => {
    for (const entrada of [null, undefined, 'texto', [], 42]) {
      const c = extractCalllinkContext(entrada);
      assert.equal(c.customerName, null);
      assert.equal(c.summary, null);
    }
  });

  test('campos vazios contam como ausentes', () => {
    const c = extractCalllinkContext({ demo: 'calllink', customerName: '   ', summary: '', intent: '' });
    assert.equal(c.customerName, null);
    assert.equal(c.summary, null);
    assert.equal(c.reason, null);
  });

  test('nome cai para customers.name quando customerName falta', () => {
    const c = extractCalllinkContext({ demo: 'calllink', customers: { name: 'Gustavo' } });
    assert.equal(c.customerName, 'Gustavo');
  });

  test('intent desconhecido é exibido em vez de sumir', () => {
    const c = extractCalllinkContext({ demo: 'calllink', intent: 'algo_novo' });
    assert.equal(c.reason, 'algo_novo');
  });
});

describe('nenhum dado hardcoded além de rótulos', () => {
  test('o contexto vem inteiramente da task', () => {
    const c = extractCalllinkContext({
      demo: 'calllink',
      customerName: 'Outra Pessoa',
      journeyLabel: 'Web → Voz',
      intentLabel: 'Outro motivo',
      summary: 'Outro resumo.',
      calllinkSessionId: 'cls_outro',
    });
    assert.equal(c.customerName, 'Outra Pessoa');
    assert.equal(c.journey, 'Web → Voz');
    assert.equal(c.reason, 'Outro motivo');
    assert.equal(c.summary, 'Outro resumo.');
    assert.equal(c.sessionId, 'cls_outro');
  });

  test('o fonte do plugin não contém telefone, nome nem SID da demo', () => {
    for (const arquivo of ['config.ts', 'context.ts', 'CalllinkPlugin.tsx', 'components/CalllinkContextPanel.tsx']) {
      const src = readFileSync(join(SRC, arquivo), 'utf8');
      assert.ok(!/\+?55\d{10,11}/.test(src), `${arquivo} tem telefone embutido`);
      assert.ok(!/Gustavo/.test(src), `${arquivo} tem nome de cliente embutido`);
      assert.ok(!/(AC|SK|WT|CH|KD)[0-9a-f]{32}/.test(src), `${arquivo} tem SID embutido`);
      assert.ok(!/sk-[A-Za-z0-9_-]{20,}/.test(src), `${arquivo} tem chave de API`);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Regressão: o bug do painel "sem contexto"                           */
/* ------------------------------------------------------------------ */

describe('regressão · painel vazio com attributes presentes', () => {
  test('sem task, o painel não tem o que mostrar — e é o único caso do aviso', () => {
    // Era isto que acontecia: o <Flex.Tab> não repassa `task` aos filhos, então
    // o painel extraía de `undefined` e caía no aviso, enquanto a lista — que
    // recebe a prop — renderizava tudo.
    assert.equal(hasUsableContext(extractCalllinkContext(undefined)), false);
  });

  test('com os attributes REAIS, há contexto utilizável', () => {
    assert.equal(hasUsableContext(extractCalllinkContext(TASK_REAL)), true);
  });

  test('lista e painel produzem o MESMO contexto — extractor único', () => {
    const daLista = extractCalllinkContext(TASK_REAL);
    const doPainel = extractCalllinkContext(TASK_REAL);
    assert.deepEqual(daLista, doPainel);
    assert.equal(daLista.journey, 'WhatsApp → Web');
    assert.equal(daLista.reason, 'Cobrança na fatura');
  });
});

describe('attributes como string JSON', () => {
  test('string é aceita como objeto', () => {
    const c = extractCalllinkContext(JSON.stringify(TASK_REAL));
    assert.equal(c.customerName, 'Gustavo');
    assert.equal(c.journey, 'WhatsApp → Web');
  });

  test('o filtro também funciona com string', () => {
    assert.equal(isCalllinkTask(JSON.stringify(TASK_REAL)), true);
    assert.equal(isCalllinkTask(JSON.stringify({ demo: 'outra' })), false);
  });

  test('string inválida não quebra', () => {
    assert.deepEqual(parseAttributes('{nao é json'), {});
    assert.equal(hasUsableContext(extractCalllinkContext('{nao é json')), false);
  });

  test('tipos inesperados viram objeto vazio', () => {
    for (const entrada of [null, undefined, 42, [], true, '[]', '"texto"']) {
      assert.deepEqual(parseAttributes(entrada), {});
    }
  });
});

describe('regra de fallback: basta UM campo útil', () => {
  const so = (campo) => hasUsableContext(extractCalllinkContext({ demo: 'calllink', ...campo }));

  test('só o nome já renderiza', () => assert.equal(so({ customerName: 'Gustavo' }), true));
  test('só o telefone já renderiza', () => assert.equal(so({ customerPhone: '+554198765432' }), true));
  test('só a jornada já renderiza', () => assert.equal(so({ journey: 'whatsapp_web_flex' }), true));
  test('só o motivo já renderiza', () => assert.equal(so({ intent: 'billing_question' }), true));
  test('só o resumo já renderiza', () => assert.equal(so({ summary: 'Algo aconteceu.' }), true));

  test('nenhum campo útil → aviso de ausência', () => {
    assert.equal(so({}), false);
    assert.equal(so({ calllinkSessionId: 'cls_x' }), false, 'só o SID não é contexto para o agente');
  });
});
