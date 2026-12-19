import { accessSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const npmCli = process.env.npm_execpath;
const repository = process.cwd();
const temporary = mkdtempSync(join(tmpdir(), 'gaos-package-smoke-'));

function runNpm(args, options) {
  if (npmCli) {
    return execFileSync(process.execPath, [npmCli, ...args], options);
  }
  return execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, options);
}

try {
  const packed = runNpm(
    ['pack', '--silent', '--pack-destination', temporary],
    { cwd: repository, encoding: 'utf8' },
  ).trim().split(/\r?\n/).at(-1);
  if (!packed) throw new Error('npm pack did not report an archive');

  runNpm(['init', '-y'], { cwd: temporary, stdio: 'ignore' });
  runNpm(['install', join(temporary, packed)], {
    cwd: temporary,
    stdio: 'ignore',
  });
  execFileSync(process.execPath, [
    '--input-type=module',
    '--eval',
    [
      "const sdk = '@yugao-gaos/gaos-sdk';",
      "const { checkSocketMessage } = await import(`${sdk}/transport-guards`);",
      "const { runWithGenerationLease } = await import(`${sdk}/d1-guards`);",
      "if (typeof runWithGenerationLease !== 'function' || checkSocketMessage('test', null, 0, { maxBytes: 3, maxMessages: 1, windowMs: 1000 }).closeCode !== 1009) process.exit(1);",
      "const engine = await import(`${sdk}/engine`);",
      "const session = await import(`${sdk}/session`);",
      "const host = await import(`${sdk}/session-host`);",
      "const agent = await import(`${sdk}/agent`);",
      "const die = engine.defineDie([{ id: 'hit-a', value: 'hit' }, { id: 'hit-b', value: 'hit' }]);",
      "const dieRoll = engine.rollDie(die, () => 0.75);",
      "if (dieRoll.faceId !== 'hit-b' || dieRoll.value !== 'hit' || dieRoll.faceIndex !== 1) process.exit(1);",
      "if (engine.rollDie(engine.standardDie(20), () => 0).value !== 1) process.exit(1);",
      "const allowed = { id: 'Action 1', payload: { type: 'grab', entityId: 1 } };",
      "if (agent.isLegalAgentDecision({ action: { ...allowed, payload: { type: 'delete', entityId: 9 } } }, [allowed])) process.exit(1);",
      "if (!agent.isLegalAgentDecision(agent.parseAgentDecision(JSON.stringify({ action: allowed })), [allowed])) process.exit(1);",
      "if (typeof engine.RollbackTimeline.prototype.submitControl !== 'function' || typeof engine.RollbackTimeline.prototype.checkpoint !== 'function') process.exit(1);",
      "if (typeof engine.RollbackTimeline !== 'function') process.exit(1);",
      "if (typeof session.createMutableStateIsolation !== 'function') process.exit(1);",
      "if (typeof session.PredictionSession.prototype.reset !== 'function') process.exit(1);",
      "if (typeof engine.createReplayLevelCursor !== 'function') process.exit(1);",
      "if (typeof host.SessionKernelHost.prototype.inspect !== 'function') process.exit(1);",
      "if (typeof host.SessionKernelHost.prototype.maintenance !== 'function') process.exit(1);",
      "if (typeof host.SessionKernelHost.prototype.hostControl !== 'function') process.exit(1);",
      "if (engine.GAOS_REPLAY_FORMAT_VERSION !== '1.8') process.exit(1);",
      "if (engine.GAOS_REPLAY_HOST_CONTROL_FORMAT_VERSION !== '1.7') process.exit(1);",
      "if (engine.GAOS_REPLAY_CONTROL_FORMAT_VERSION !== '1.6') process.exit(1);",
      "if (engine.GAOS_REPLAY_SYSTEM_ACTIONS_FORMAT_VERSION !== '1.5') process.exit(1);",
      "if (engine.GAOS_REPLAY_INTERACTION_FORMAT_VERSION !== '1.4') process.exit(1);",
      "for (const entry of ['session-host', 'benchmark', 'ecosystem', 'evidence', 'statuses',",
      "  'leaderboard', 'presentation-client', 'seat-control', 'room-agent',",
      "  'room-agent-runtime', 'room-interaction', 'presentation-cues', 'room-host', 'match-results']) {",
      "  await import(`${sdk}/${entry}`);",
      '}',
    ].join('\n'),
  ], { cwd: temporary, stdio: 'inherit' });

  for (const path of [
    'schemas/gaos.replay-v1.schema.json',
    'schemas/gaos.benchmark-bundle-v1.schema.json',
    'schemas/gaos.presentation-cue-v1.schema.json',
    'fixtures/replay/gaos-replay-v1.golden.jsonl',
    'fixtures/replay/gaos-replay-v1.3-ended.golden.jsonl',
    'fixtures/replay/gaos-replay-v1.6-control.golden.jsonl',
    'fixtures/replay/gaos-replay-v1.7-host-control.golden.jsonl',
    'fixtures/replay/gaos-replay-v1.8-prefix.golden.jsonl',
    'fixtures/signatures/gaos.submission.ed25519.v2.vectors.json',
  ]) {
    accessSync(join(temporary, 'node_modules/@yugao-gaos/gaos-sdk', path));
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
