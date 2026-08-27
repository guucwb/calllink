#!/usr/bin/env node
/**
 * Deploy + release do plugin Callink no Flex.
 *
 * REGRA CRÍTICA desta conta compartilhada: a nova Configuration PRESERVA todos
 * os plugins já habilitados no release ativo. Sem isso, publicar esta demo
 * desabilitaria os plugins de outros projetos — hoje o release ativo carrega
 * `plugin-flex-ts-template-v2` e `plugin-bourbon-reservas`.
 *
 * O release ativo ANTES do primeiro deploy é gravado em CALLLINK_RESOURCES.json
 * e é o alvo de `npm run calllink:plugin-rollback`.
 */

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { twilioFetch } from '../server/lib/twilio.js';
import { recordCreated, recordPreExisting } from '../server/lib/resources.js';
import { banner, section, ok, warn, fail, info, line } from './_ui.mjs';

const UNIQUE_NAME = 'plugin-calllink-context';
const PLUGIN_DIR = join(process.cwd(), UNIQUE_NAME);
const PS = 'https://flex-api.twilio.com/v1/PluginService';

const semver = (v) => v.split('.').map(Number);
const cmp = (a, b) => {
  const [x, y, z] = semver(a);
  const [p, q, r] = semver(b);
  return x - p || y - q || z - r;
};

banner('Callink · deploy do plugin do Flex');

/* ---------- 1. Snapshot do release ativo, ANTES de tudo ---------- */
section('Estado atual do Flex');
const activeBefore = await twilioFetch(`${PS}/Releases/Active`).catch(() => null);

if (activeBefore) {
  info(`release ativo : ${activeBefore.sid}`);
  info(`configuration : ${activeBefore.configuration_sid}`);
  await recordPreExisting('flexReleaseBeforeCalllink', {
    releaseSid: activeBefore.sid,
    configurationSid: activeBefore.configuration_sid,
  });
  ok('Release anterior registrado para rollback', activeBefore.sid);
} else {
  warn('Nenhum release ativo', 'esta será a primeira configuração de plugins da conta');
}

const currentPlugins = activeBefore
  ? await twilioFetch(`${PS}/Configurations/${activeBefore.configuration_sid}/Plugins?PageSize=50`)
  : { plugins: [] };

const carried = (currentPlugins.plugins || []).filter((p) => p.unique_name !== UNIQUE_NAME);

section('Plugins de outros projetos a PRESERVAR');
if (!carried.length) info('(nenhum)');
carried.forEach((p) => ok(p.unique_name, p.plugin_version_sid || p.version_sid || '(sem version sid)'));

/* ---------- 2. Próxima versão ---------- */
section('Versão');
let nextVersion = '1.0.0';
try {
  const versions = await twilioFetch(`${PS}/Plugins/${UNIQUE_NAME}/Versions?PageSize=50`);
  const list = (versions.plugin_versions || [])
    .map((v) => v.version)
    .filter((v) => /^\d+\.\d+\.\d+$/.test(v))
    .sort(cmp);
  if (list.length) {
    const [maj, min, patch] = semver(list[list.length - 1]);
    nextVersion = `${maj}.${min}.${patch + 1}`;
  }
  info(`versões existentes: ${list.join(', ') || '—'}`);
} catch (err) {
  if (err.status === 404) info('plugin ainda não existe na conta — primeiro deploy');
  else throw err;
}
ok('Versão a publicar', nextVersion);

/* ---------- 3. Deploy pelo CLI oficial ---------- */
section('Upload');
const proc = spawnSync(
  'twilio',
  [
    'flex:plugins:deploy',
    '--version',
    nextVersion,
    // O CLI rejeita caracteres não-ASCII no changelog ("encoding not
    // compatible"), por isso estes textos vão sem acento.
    '--changelog',
    `Demo Callink - painel de contexto da jornada (v${nextVersion})`,
    '--description',
    'Painel de contexto da jornada Callink para o agente do Flex.',
  ],
  { cwd: PLUGIN_DIR, input: 'y\n', stdio: ['pipe', 'inherit', 'inherit'] }
);

if (proc.status !== 0) {
  fail('twilio flex:plugins:deploy', `exit ${proc.status}`);
  process.exit(1);
}

const plugin = await twilioFetch(`${PS}/Plugins/${UNIQUE_NAME}`);
const versions = await twilioFetch(`${PS}/Plugins/${UNIQUE_NAME}/Versions?PageSize=50`);
const deployed = (versions.plugin_versions || []).find((v) => v.version === nextVersion);

if (!deployed) {
  fail('Versão registrada na Plugins API', `${nextVersion} não apareceu`);
  process.exit(1);
}

await recordCreated('plugins', { sid: plugin.sid, uniqueName: plugin.unique_name });
await recordCreated('pluginVersions', { sid: deployed.sid, version: deployed.version, pluginSid: plugin.sid });
ok('Plugin publicado', `${plugin.sid} · v${nextVersion} · ${deployed.sid}`);

/* ---------- 4. Configuration preservando os outros ---------- */
section('Release');
const pluginList = [
  ...carried.map((p) => ({ plugin_version: p.plugin_version_sid })),
  { plugin_version: deployed.sid },
];

const configuration = await twilioFetch(`${PS}/Configurations`, {
  method: 'POST',
  form: {
    // A Plugins API rejeita não-ASCII em Name e Description (erro 70001).
    Name: `Callink Demo - ${UNIQUE_NAME} v${nextVersion} - ${Date.now()}`,
    Description: 'Configuracao da demo Callink. Preserva os plugins ja habilitados nesta conta compartilhada.',
    Plugins: pluginList,
  },
});
ok('Configuration criada', configuration.sid);
await recordCreated('configurations', { sid: configuration.sid, name: configuration.name });

const release = await twilioFetch(`${PS}/Releases`, {
  method: 'POST',
  // A Releases API usa ConfigurationId, não ConfigurationSid.
  form: { ConfigurationId: configuration.sid },
});
ok('Release criado', release.sid);
await recordCreated('releases', {
  sid: release.sid,
  configurationSid: configuration.sid,
  replacedReleaseSid: activeBefore?.sid || null,
});

/* ---------- 5. Conferência ---------- */
section('Estado final');
const nowActive = await twilioFetch(`${PS}/Releases/Active`);
const nowPlugins = await twilioFetch(`${PS}/Configurations/${nowActive.configuration_sid}/Plugins?PageSize=50`);

info(`release ativo : ${nowActive.sid}`);
(nowPlugins.plugins || []).forEach((p) => ok(p.unique_name, p.plugin_version_sid || ''));

const preservados = carried.every((c) => (nowPlugins.plugins || []).some((p) => p.unique_name === c.unique_name));
if (preservados) ok('Nenhum plugin de terceiro foi desabilitado', `${carried.length} preservado(s)`);
else fail('Plugins de terceiros', 'algum plugin pré-existente sumiu da configuração ativa');

const nosso = (nowPlugins.plugins || []).some((p) => p.unique_name === UNIQUE_NAME);
if (nosso) ok('Plugin da Callink habilitado', UNIQUE_NAME);
else fail('Plugin da Callink', 'não apareceu na configuração ativa');

line();
console.log('Recarregue https://flex.twilio.com/agent-desktop (hard refresh)');
console.log('Rollback: npm run calllink:plugin-rollback -- --yes\n');
process.exitCode = preservados && nosso ? 0 : 1;
