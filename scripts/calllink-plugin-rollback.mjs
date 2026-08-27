#!/usr/bin/env node
/**
 * Rollback do release de plugins do Flex.
 *
 * Volta a conta EXATAMENTE para a Configuration que estava ativa antes do
 * primeiro deploy da Callink. Não arquiva nem apaga o plugin — só deixa de
 * habilitá-lo, que é a operação reversível.
 *
 * Uso: npm run calllink:plugin-rollback -- --yes
 */

import { twilioFetch } from '../server/lib/twilio.js';
import { loadResources } from '../server/lib/resources.js';
import { banner, section, ok, fail, warn, info, line } from './_ui.mjs';

const PS = 'https://flex-api.twilio.com/v1/PluginService';
const CONFIRMED = process.argv.includes('--yes');

banner('Callink · rollback dos plugins do Flex');

const res = await loadResources();
const snapshot = res.preExisting?.flexReleaseBeforeCalllink;

if (!snapshot?.configurationSid) {
  fail('Sem snapshot de release anterior', 'a Callink nunca publicou plugin nesta conta — nada a reverter');
  process.exit(1);
}

section('Alvo');
info(`configuration original : ${snapshot.configurationSid}`);
info(`release original       : ${snapshot.releaseSid}`);
info(`capturado em           : ${snapshot.capturedAt}`);

const active = await twilioFetch(`${PS}/Releases/Active`);
section('Estado atual');
info(`release ativo : ${active.sid}`);
info(`configuration : ${active.configuration_sid}`);
const atuais = await twilioFetch(`${PS}/Configurations/${active.configuration_sid}/Plugins?PageSize=50`);
(atuais.plugins || []).forEach((p) => info(`  • ${p.unique_name}`));

if (active.configuration_sid === snapshot.configurationSid) {
  line();
  ok('Já está na configuração original', snapshot.configurationSid);
  process.exit(0);
}

const alvo = await twilioFetch(`${PS}/Configurations/${snapshot.configurationSid}/Plugins?PageSize=50`);
section('Ficará assim');
if (!(alvo.plugins || []).length) warn('A configuração original não tinha plugin nenhum habilitado');
(alvo.plugins || []).forEach((p) => info(`  • ${p.unique_name}`));

if (!CONFIRMED) {
  line();
  warn('Dry-run — nada foi alterado');
  console.log('  Para aplicar: npm run calllink:plugin-rollback -- --yes\n');
  process.exit(0);
}

section('Aplicando');
const release = await twilioFetch(`${PS}/Releases`, {
  method: 'POST',
  form: { ConfigurationId: snapshot.configurationSid },
});
ok('Release criado apontando para a configuração original', release.sid);

const nowActive = await twilioFetch(`${PS}/Releases/Active`);
const nowPlugins = await twilioFetch(`${PS}/Configurations/${nowActive.configuration_sid}/Plugins?PageSize=50`);

section('Estado final');
info(`release ativo : ${nowActive.sid}`);
(nowPlugins.plugins || []).forEach((p) => ok(p.unique_name, ''));

const voltou = nowActive.configuration_sid === snapshot.configurationSid;
line();
console.log(voltou ? 'Configuração de plugins restaurada.\n' : 'Rollback divergente — confira no Console.\n');
process.exit(voltou ? 0 : 1);
