#!/usr/bin/env node
/**
 * Smoke-test the packed public surface in a clean consumer directory.
 *
 * Install only the root CLI tarball, offline with an empty cache. The public package must bundle
 * its runtime dependencies rather than rely on unpublished workspace packages in the registry.
 */
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { eventSegmentIndex } from '../packages/schema/dist/index.js';
import { spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { verifyToolCorrelation } from './tool-correlation-smoke.mjs';

const exec = promisify(execFile);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const consumerDir = await mkdtemp(join(tmpdir(), 'agenticreplay-smoke-consumer-'));
const npmCache = await mkdtemp(join(tmpdir(), 'agenticreplay-smoke-cache-'));
const node = process.execPath;

async function run(command, args, options = {}) {
  return exec(command, args, {
    cwd: root,
    env: { ...process.env, ...options.env },
    timeout: 30_000,
    killSignal: 'SIGTERM',
    maxBuffer: 16 * 1024 * 1024,
  });
}

function commandOptions(cwd, env = {}) {
  return {
    cwd,
    env: { ...process.env, ...env },
    timeout: 30_000,
    killSignal: 'SIGTERM',
    maxBuffer: 16 * 1024 * 1024,
  };
}

const rootManifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const packageDirs = (await readdir(join(root, 'packages'), { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(root, 'packages', entry.name));
const manifests = await Promise.all(
  packageDirs.map(async (dir) => {
    try {
      return { dir, manifest: JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) };
    } catch {
      return undefined;
    }
  }),
);
const packages = manifests.filter((item) => item?.manifest?.name && item.manifest.private !== true);
if (packages.length === 0 || !rootManifest.workspaces)
  throw new Error('no public workspace packages found');

async function packCli() {
  const packDir = await mkdtemp(join(tmpdir(), 'agenticreplay-smoke-pack-'));
  await run('npm', ['pack', '--pack-destination', packDir, '--cache', npmCache, '--silent']);
  const tarballs = (await readdir(packDir)).filter((name) => name.endsWith('.tgz'));
  if (tarballs.length !== 1)
    throw new Error(`packed ${tarballs.length} packages, expected one CLI`);
  return join(packDir, tarballs[0]);
}

const archive = process.argv[2] ? resolve(process.argv[2]) : await packCli();

await writeFile(
  join(consumerDir, 'package.json'),
  JSON.stringify({ name: 'agenticreplay-installed-smoke', private: true, type: 'module' }, null, 2),
);
await exec('npm', ['install', '--offline', '--no-audit', '--no-fund', archive], {
  ...commandOptions(consumerDir, { npm_config_cache: npmCache }),
});

// Check the physical bundled dependency, not just the source lockfile.
const consumerRequire = createRequire(join(consumerDir, 'package.json'));
const packedRequire = createRequire(consumerRequire.resolve('agenticreplay'));
const proxyRequire = createRequire(packedRequire.resolve('@agenticreplay/proxy'));
const wsVersion = proxyRequire('ws/package.json').version;
const stableWs8 = /^8\.(\d+)\.(\d+)$/.exec(wsVersion);
if (
  !stableWs8 ||
  Number(stableWs8[1]) < 23 ||
  (Number(stableWs8[1]) === 23 && Number(stableWs8[2]) < 1)
)
  throw new Error(`installed proxy resolves ws@${wsVersion}, expected >=8.23.1 <9`);
const ajvRequire = createRequire(packedRequire.resolve('ajv'));
const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
if (ajvRequire('fast-uri/package.json').version !== lock.packages['node_modules/fast-uri'].version)
  throw new Error('packed Ajv URI resolver differs from the tested lockfile');
if (ajvRequire('fast-uri').normalize('%6Aavascript:alert(1)').startsWith('javascript:'))
  throw new Error('packed URI resolver still decodes executable schemes');

const bin = join(consumerDir, 'node_modules', '.bin', 'agenticreplay');
const smokeEnv = {
  HOME: join(consumerDir, 'home'),
  XDG_CONFIG_HOME: join(consumerDir, 'config'),
  XDG_DATA_HOME: join(consumerDir, 'data'),
};
const help = await exec(bin, ['--help'], commandOptions(consumerDir, smokeEnv));
if (!help.stdout.includes('agenticreplay record') || !help.stdout.includes('agenticreplay mcp'))
  throw new Error('installed CLI help is incomplete');
if (/agenticreplay (replay|fork|compare|checkpoints)\b/.test(help.stdout))
  throw new Error('installed CLI still advertises a re-execution command');

const cliPackage = JSON.parse(
  await readFile(join(consumerDir, 'node_modules', 'agenticreplay', 'package.json'), 'utf8'),
);
for (const item of packages) {
  const packagePath = join(
    consumerDir,
    'node_modules',
    ...(item.manifest.name === rootManifest.name ? [] : ['agenticreplay', 'node_modules']),
    ...item.manifest.name.split('/'),
    'package.json',
  );
  const installedManifest = JSON.parse(await readFile(packagePath, 'utf8'));
  const dependencyNames = Object.keys({
    ...installedManifest.dependencies,
    ...installedManifest.optionalDependencies,
    ...installedManifest.peerDependencies,
    ...installedManifest.bin,
  });
  if (
    installedManifest.name.toLowerCase().includes('orca') ||
    dependencyNames.some((name) => name.toLowerCase().includes('orca'))
  ) {
    throw new Error(`packed metadata contains an old package identity: ${installedManifest.name}`);
  }
}

const endpointRequests = [];
const sseBody =
  'data: {"id":"smoke","choices":[{"delta":{"content":"captured"}}]}\n\ndata: [DONE]\n\n';
const endpoint = createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  endpointRequests.push({ url: request.url, body: Buffer.concat(chunks).toString('utf8') });
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(sseBody.slice(0, 17));
  response.end(sseBody.slice(17));
});
let mcpProcess;
try {
  await new Promise((resolve, reject) => {
    endpoint.once('error', reject);
    endpoint.listen(0, '127.0.0.1', resolve);
  });
  const endpointPort = endpoint.address().port;
  const agent = join(consumerDir, 'agent.mjs');
  await writeFile(
    agent,
    `
  const response = await fetch(process.env.OPENAI_BASE_URL + '/chat/completions', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({model:'smoke', system:'system sentinel', messages:[{role:'user',content:'tool sentinel'}], tools:[{type:'function',function:{name:'lookup',parameters:{type:'object'}}}], tool_result:{id:'tool-1',content:'result sentinel'}, credential:'sk-test-secret-1234567890'})
  });
  for await (const chunk of response.body) void chunk;
`,
  );
  const recordEnv = {
    ...process.env,
    ...smokeEnv,
    AGENTICREPLAY_UPSTREAM_OPENAI: `http://127.0.0.1:${endpointPort}/v1`,
  };
  const recorded = await exec(
    bin,
    ['record', 'generic-openai', '--json', '--no-fs', '--no-shell', '--', node, agent],
    commandOptions(consumerDir, recordEnv),
  );
  const recordResult = JSON.parse(recorded.stdout);
  const runId = recordResult.run_id ?? recordResult.runId;
  if (
    typeof runId !== 'string' ||
    endpointRequests.length !== 1 ||
    !endpointRequests[0].body.includes('system sentinel') ||
    !endpointRequests[0].body.includes('tool sentinel')
  ) {
    throw new Error(
      `installed record did not capture the independent endpoint request: ${recorded.stdout}`,
    );
  }
  const shown = await exec(bin, ['show', runId, '--json'], commandOptions(consumerDir, smokeEnv));
  if (!shown.stdout.includes(runId))
    throw new Error('installed show did not return the recorded run');
  const listed = await exec(bin, ['list', '--json'], commandOptions(consumerDir, smokeEnv));
  if (!listed.stdout.includes(runId))
    throw new Error('installed list did not include the recorded run');
  const inspected = await exec(
    bin,
    ['events', runId, '--json'],
    commandOptions(consumerDir, smokeEnv),
  );
  const inspectedEvents = JSON.parse(inspected.stdout);
  if (
    !Array.isArray(inspectedEvents) ||
    !inspectedEvents.some(
      (event) => event.type === 'net.request' && event.attrs?.phase === 'body',
    ) ||
    !inspectedEvents.some((event) => event.type === 'net.response' && event.payload === sseBody)
  )
    throw new Error('installed events did not return the recorded request and complete response');
  const exportPath = join(consumerDir, 'run.html');
  await exec(bin, ['export', runId, '-o', exportPath], commandOptions(consumerDir, smokeEnv));
  const exported = await readFile(exportPath, 'utf8');
  if (
    !exported.includes(runId) ||
    !exported.includes('system sentinel') ||
    exported.includes('sk-test-secret-1234567890')
  )
    throw new Error('installed export is incomplete or contains the credential');
  const runStore = join(consumerDir, '.agenticreplay', 'runs');
  const runName = (await readdir(runStore)).find((name) => name.endsWith(`-${runId.slice(4)}`));
  if (!runName || !/^\d{14}-generic-openai-tool-sentinel-[0-9a-f]+$/.test(runName))
    throw new Error(`installed record did not create a readable session directory: ${runName}`);
  const runDir = join(runStore, runName);
  const manifest = JSON.parse(await readFile(join(runDir, 'manifest.json'), 'utf8'));
  // Every event file of the run, in `seq` order: a rotated run's events continue past the first
  // file, and the counts check below compares against the whole log.
  const segmentNames =
    Array.isArray(manifest.integrity?.segments) && manifest.integrity.segments.length > 0
      ? manifest.integrity.segments.map((segment) => segment.name)
      : (await readdir(runDir)).filter((name) => eventSegmentIndex(name) !== undefined);
  if (segmentNames.length === 0) segmentNames.push('events.jsonl');
  segmentNames.sort((a, b) => (eventSegmentIndex(a) ?? 1) - (eventSegmentIndex(b) ?? 1));
  const eventText = (
    await Promise.all(segmentNames.map((name) => readFile(join(runDir, name), 'utf8')))
  ).join('');
  const eventLines = eventText
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  if (
    manifest.run_id !== runId ||
    manifest.exit_code !== 0 ||
    !manifest.ended_at ||
    manifest.capture?.status !== 'complete' ||
    manifest.capture?.issues?.length !== 0 ||
    manifest.capture?.requests !== endpointRequests.length ||
    manifest.capture?.responses !== endpointRequests.length ||
    manifest.counts?.events !== eventLines.length ||
    eventLines[0]?.type !== 'run.start' ||
    eventLines.at(-1)?.type !== 'run.end' ||
    !eventLines.every((event, index) => event.seq === index)
  )
    throw new Error('installed record did not seal a complete run');
  if (manifest.integrity?.events_sha256 !== createHash('sha256').update(eventText).digest('hex'))
    throw new Error('installed record event integrity mismatch');
  const requestEvent = eventLines.find(
    (event) => event.type === 'net.request' && event.attrs?.phase === 'body',
  );
  const responseEvent = eventLines.find((event) => event.type === 'net.response');
  if (
    typeof requestEvent?.payload !== 'string' ||
    requestEvent.payload.includes('sk-test-secret-1234567890') ||
    !requestEvent.payload.includes('<secret:')
  )
    throw new Error('stored request body did not prove explicit redaction');
  if (responseEvent?.payload !== sseBody)
    throw new Error('stored response body did not preserve the complete SSE sentinel');
  mcpProcess = spawn(bin, ['mcp'], {
    cwd: consumerDir,
    env: { ...process.env, ...smokeEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let mcpOutput = '';
  let mcpError = '';
  mcpProcess.stdout.setEncoding('utf8');
  mcpProcess.stderr.setEncoding('utf8');
  mcpProcess.stderr.on('data', (chunk) => {
    mcpError += chunk;
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`installed MCP tools/list timed out: ${mcpError}`)),
      30000,
    );
    const finish = (error) => {
      clearTimeout(timer);
      error ? reject(error) : resolve();
    };
    mcpProcess.once('error', finish);
    mcpProcess.once('close', (code) => {
      if (!mcpOutput.includes('agenticreplay_'))
        finish(new Error(`installed MCP exited ${code} before tools/list: ${mcpError}`));
    });
    mcpProcess.stdout.on('data', (chunk) => {
      mcpOutput += chunk;
      for (const line of mcpOutput.split('\n').slice(0, -1)) {
        const message = JSON.parse(line);
        if (message.id !== 1) continue;
        if (!message.result?.tools?.some((tool) => tool.name.startsWith('agenticreplay_')))
          return finish(
            new Error(`installed MCP tool identity is missing AgenticReplay names: ${line}`),
          );
        if (
          message.result.tools.some((tool) =>
            new Set([
              'agenticreplay_replay',
              'agenticreplay_fork',
              'agenticreplay_compare',
              'agenticreplay_checkpoint',
              'agenticreplay_checkpoints',
            ]).has(tool.name),
          )
        )
          return finish(new Error(`installed MCP still advertises re-execution tools: ${line}`));
        return finish();
      }
    });
    // Keep stdin open until the response arrives; EOF can terminate a stdio server before work drains.
    mcpProcess.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })}\n`,
    );
  });
  mcpProcess.stdin.end();
  if (!mcpProcess.killed) mcpProcess.kill('SIGTERM');

  await verifyToolCorrelation(bin, consumerDir, smokeEnv);

  console.log(
    JSON.stringify(
      {
        packages: packages.map((item) => item.manifest.name),
        tarballs: [basename(archive)],
        wsVersion,
        consumerDir,
        runId,
        checks: [
          'installed CLI help',
          'normal packed CLI installation',
          'packed metadata identity',
          'record endpoint body',
          'sealed complete run',
          'event file integrity',
          'segmented tool results during proxy shutdown',
          'show',
          'list',
          'events',
          'export',
          'MCP tool identity',
        ],
      },
      null,
      2,
    ),
  );
} finally {
  if (mcpProcess && mcpProcess.exitCode === null && mcpProcess.signalCode === null) {
    const exited = new Promise((resolve) => mcpProcess.once('close', resolve));
    mcpProcess.stdin.end();
    mcpProcess.kill('SIGTERM');
    const timer = setTimeout(() => mcpProcess.kill('SIGKILL'), 2000);
    try {
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }
  await new Promise((resolve) => {
    endpoint.close(resolve);
    endpoint.closeAllConnections();
  });
}
