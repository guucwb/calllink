/**
 * Identidade telefônica.
 *
 * Estes testes existem por causa de uma falha real na validação ao vivo: o
 * WhatsApp entregou o número da demo na forma legada de 8 dígitos enquanto o
 * `.env` tinha a forma de 9, e o cliente deixou de ser reconhecido.
 *
 *   .env      +55 41 99876-5432   →  5541998765432
 *   WhatsApp  +55 41 9876-5432    →  554198765432
 *
 * A tolerância aqui é ESTREITA de propósito. Comparar "os últimos N dígitos"
 * resolveria este caso e criaria outro pior: casaria linhas de DDDs diferentes.
 * Identidade é justamente onde não se pode ser permissivo.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { phoneIdentity, identityKey, samePhone, canonical, normalizePhone, maskPhone } from '../server/lib/phone.js';

/* Números da demo, nas duas formas em que aparecem no mundo real. */
const COM_NONO = '+5541998765432';
const SEM_NONO = '+554198765432';

describe('nono dígito móvel brasileiro', () => {
  test('as duas formas do MESMO móvel são a mesma linha', () => {
    assert.equal(samePhone(COM_NONO, SEM_NONO), true);
    assert.equal(samePhone(SEM_NONO, COM_NONO), true, 'a comparação é simétrica');
  });

  test('as duas formas produzem a MESMA chave de identidade', () => {
    assert.equal(identityKey(COM_NONO), identityKey(SEM_NONO));
    assert.equal(identityKey(SEM_NONO), '5541998765432', 'a chave canônica é a forma COM nono dígito');
  });

  test('o prefixo whatsapp: não muda a identidade', () => {
    assert.equal(samePhone(`whatsapp:${SEM_NONO}`, COM_NONO), true);
    assert.equal(samePhone('whatsapp:+55 41 9876-5432', COM_NONO), true);
    assert.equal(samePhone('WhatsApp:+554198765432', COM_NONO), true);
  });

  test('formatação e pontuação não mudam a identidade', () => {
    assert.equal(samePhone('+55 (41) 99876-5432', SEM_NONO), true);
    assert.equal(samePhone('55 41 9876 5432', COM_NONO), true);
  });

  test('número idêntico casa consigo mesmo', () => {
    assert.equal(samePhone(COM_NONO, COM_NONO), true);
    assert.equal(samePhone(SEM_NONO, SEM_NONO), true);
  });
});

describe('o que NÃO pode ser considerado a mesma linha', () => {
  test('DDD diferente nunca casa', () => {
    assert.equal(samePhone('+5511998765432', '+554198765432'), false);
    assert.equal(samePhone('+5511998765432', '+5541998765432'), false);
    assert.equal(samePhone('+551198765432', '+554198765432'), false);
  });

  test('subscriber diferente nunca casa', () => {
    // O exemplo do escopo: 88876-5432 não é 98765-432 com nono dígito.
    assert.equal(samePhone('+5541888765432', '+554198765432'), false);
    assert.equal(samePhone('+5541998765431', '+554198765432'), false);
    assert.equal(samePhone('+554198765431', '+5541998765432'), false);
  });

  test('a tolerância é SÓ do nono dígito — não dos últimos 8', () => {
    // Mesmos 8 dígitos finais, DDDs diferentes: um fallback por sufixo
    // casaria os dois. Aqui não casa.
    assert.equal(samePhone('+5541998765432', '+5511998765432'), false);
    assert.equal(samePhone('+554198765432', '+551198765432'), false);
  });

  test('fixo brasileiro NÃO é promovido a móvel', () => {
    // Fixos (8 dígitos começando em 2-5) nunca ganharam nono dígito. Promover
    // criaria equivalência com um móvel que existe de verdade.
    assert.equal(samePhone('+554133335432', '+5541933335432'), false);
    assert.equal(phoneIdentity('+554133335432').isBRMobile, false);
    assert.equal(identityKey('+554133335432'), '554133335432', 'fixo fica como está');
  });

  test('9 dígitos que não começam com 9 não são tratados como móvel', () => {
    const id = phoneIdentity('+5541888765432');
    assert.equal(id.isBRMobile, false);
    assert.equal(id.key, '5541888765432');
  });
});

describe('números não brasileiros: comparação estrita', () => {
  test('EUA idêntico casa', () => {
    assert.equal(samePhone('+14253294891', '+1 425 329-4891'), true);
  });

  test('EUA diferente não casa', () => {
    assert.equal(samePhone('+14253294891', '+14253294892'), false);
  });

  test('nenhuma tolerância de nono dígito fora do Brasil', () => {
    // Se a regra vazasse para outros países, estes dois casariam.
    assert.equal(samePhone('+142998765432', '+14998765432'), false);
    assert.equal(phoneIdentity('+351912345678').isBR, false);
  });

  test('número que começa com 55 mas não é BR fica estrito', () => {
    // 55 seguido de "DDD" inválido (0x) não vira telefone brasileiro.
    const id = phoneIdentity('+5501912345678');
    assert.equal(id.isBR, false);
    assert.equal(id.key, '5501912345678');
  });
});

describe('entradas inválidas falham fechadas', () => {
  for (const entrada of [null, undefined, '', '   ', 'abc', 'whatsapp:', '+', '12345']) {
    test(`${JSON.stringify(entrada)} não produz identidade`, () => {
      const id = phoneIdentity(entrada);
      assert.equal(id.valid, false);
      assert.equal(id.key, null);
      assert.ok(id.reason, 'a razão da invalidez precisa estar explícita');
    });
  }

  test('inválido nunca casa com válido', () => {
    assert.equal(samePhone(null, COM_NONO), false);
    assert.equal(samePhone('abc', COM_NONO), false);
    assert.equal(samePhone('', ''), false);
  });

  test('dois inválidos NÃO casam entre si', () => {
    assert.equal(samePhone(null, null), false);
    assert.equal(samePhone('abc', 'abc'), false, 'sem identidade não há igualdade');
  });
});

describe('decomposição', () => {
  test('móvel BR com nono dígito', () => {
    const id = phoneIdentity(COM_NONO);
    assert.deepEqual(
      { cc: id.countryCode, ddd: id.ddd, sub: id.subscriber, br: id.isBR, mob: id.isBRMobile },
      { cc: '55', ddd: '41', sub: '998765432', br: true, mob: true }
    );
  });

  test('móvel BR sem nono dígito', () => {
    const id = phoneIdentity(SEM_NONO);
    assert.deepEqual(
      { cc: id.countryCode, ddd: id.ddd, sub: id.subscriber, br: id.isBR, mob: id.isBRMobile },
      { cc: '55', ddd: '41', sub: '98765432', br: true, mob: true }
    );
    assert.equal(id.key, '5541998765432', 'a chave promove ao formato com nono dígito');
  });

  test('country code e DDD são preservados na decomposição', () => {
    for (const ddd of ['11', '21', '41', '85', '99']) {
      const id = phoneIdentity(`+55${ddd}998765432`);
      assert.equal(id.countryCode, '55');
      assert.equal(id.ddd, ddd);
    }
  });
});

describe('a identidade é usada em UM lugar só', () => {
  test('o índice de sessões usa a mesma chave que samePhone', async () => {
    const { createSession, findByPhone, clearSessions } = await import('../server/lib/sessions.js');
    clearSessions();

    // Sessão criada com o número do .env (13 dígitos)…
    const s = createSession({ customerPhone: COM_NONO, customerName: 'Gustavo' });
    // …e encontrada pelo número que o WhatsApp entrega (12 dígitos).
    assert.equal(findByPhone(SEM_NONO)?.sessionId, s.sessionId);
    assert.equal(findByPhone(`whatsapp:${SEM_NONO}`)?.sessionId, s.sessionId);

    // Mas não por outra linha.
    assert.equal(findByPhone('+5511998765432'), null);
    assert.equal(findByPhone('+554198765431'), null);
    clearSessions();
  });

  test('a jornada criada pelo WhatsApp é encontrada pela chamada de voz', async () => {
    // É esta correlação que faz o contexto acompanhar o cenário 2.
    const { createSession, findByPhone, clearSessions } = await import('../server/lib/sessions.js');
    clearSessions();
    const s = createSession({ customerPhone: `whatsapp:${SEM_NONO}` });
    assert.equal(findByPhone(COM_NONO)?.sessionId, s.sessionId);
    clearSessions();
  });

  test('o reconhecimento do cliente da demo usa samePhone', async (t) => {
    const { config } = await import('../server/lib/config.js');
    assert.ok(config.demo.customerNumber, 'CALLLINK_DEMO_CUSTOMER_NUMBER precisa estar definido');

    // A propriedade sob teste é a da falha real: o WhatsApp entrega o número
    // configurado na forma LEGADA de 8 dígitos, e ele ainda precisa ser
    // reconhecido como o cliente da demo.
    //
    // A forma legada é derivada do número configurado, não escrita à mão — o
    // teste vale em qualquer conta, sem carregar um telefone real no código.
    const id = phoneIdentity(config.demo.customerNumber);
    if (!id.isBRMobile) {
      return t.skip('CALLLINK_DEMO_CUSTOMER_NUMBER não é um móvel BR — o nono dígito não se aplica');
    }
    const legado = `+${id.countryCode}${id.ddd}${id.subscriber.replace(/^9/, '')}`;

    assert.equal(samePhone(`whatsapp:${legado}`, config.demo.customerNumber), true);
    assert.equal(samePhone(legado, config.demo.customerNumber), true, 'sem o prefixo de canal também');
  });
});

describe('funções auxiliares seguem intactas', () => {
  test('canonical devolve só os dígitos, sem promover nada', () => {
    assert.equal(canonical('whatsapp:+55 (41) 9876-5432'), '554198765432');
    assert.equal(canonical(null), null);
  });

  test('normalizePhone NÃO reescreve o número — o que enviamos é o que recebemos', () => {
    // Só a identidade é canonizada. O destino de envio continua literal.
    assert.equal(normalizePhone(SEM_NONO), '+554198765432');
    assert.equal(normalizePhone(COM_NONO), '+5541998765432');
  });

  test('maskPhone continua escondendo o miolo', () => {
    assert.equal(maskPhone(COM_NONO), '+5541****5432');
    assert.equal(maskPhone(null), '—');
  });
});
