import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createSessionKernel, finalizeReplay, rehydrateKernel, rehydrateKernelFromCheckpoint } from '../dist/session.js';
import { serializeReplayJsonl } from '../dist/engine/index.js';

// Pass an installed SDK predating host control support, e.g. the reviewed 4d9a609 package.
const previousRoot = process.argv[2];
if (!previousRoot) throw new Error('Usage: node scripts/check-host-control-compat.mjs <previous-sdk-package-root>');
const previous = await import(pathToFileURL(resolve(previousRoot, 'dist/session.js')).href);
const previousReplay = await import(pathToFileURL(resolve(previousRoot, 'dist/engine/index.js')).href);
assert.equal(previousReplay.GAOS_REPLAY_FORMAT_VERSION, '1.6', 'compatibility target must predate host controls');

const legacyOptions = {
  sessionId: 'compat', game: { id: 'compat', version: '1', adapter: { id: 'compat', version: '1' } },
  levelId: 'one', level: null, seed: 1, seedPolicy: 'explicit', seats: ['one'],
  cadence: { mode: 'turns' }, hostTime: 'none',
  commandToAction: () => ({ id: 'Action 1' }),
  reducer: { init: () => 0, apply: (state) => state + 1,
    view: (state) => ({ status: state > 0 ? 'ended' : 'playing', actions: [], hud: { actionsUsed: state } }) },
};
const configured = { ...legacyOptions, applyHostControlTransition: (state) => state + 1 };
const input = { actorId: 'administrator', controlId: 'start', control: {} };
const current = createSessionKernel(configured);
current.commit(current.prepareHostControlTransition(input));
assert.throws(() => previous.rehydrateKernel(legacyOptions, current.liveTranscript()), /header does not match/);
assert.throws(() => previous.rehydrateKernelFromCheckpoint(legacyOptions, current.checkpoint(), []), /header does not match/);
assert.throws(() => previousReplay.parseReplayJsonl(serializeReplayJsonl(finalizeReplay(current.liveTranscript(), { perm: [0] }))), /formatVersion/);

const legacy = previous.createSessionKernel(legacyOptions);
const restored = [
  rehydrateKernel(configured, legacy.liveTranscript()),
  rehydrateKernel(configured, legacy.liveTranscript().events),
  rehydrateKernelFromCheckpoint(configured, legacy.checkpoint(), []),
];
for (const kernel of restored) {
  assert.equal(kernel.sessionHeader().hostControl, undefined);
  assert.deepEqual(kernel.observe('one'), legacy.observe('one'));
  assert.throws(() => kernel.prepareHostControlTransition(input), /no host-control capability/);
}
console.log('Previous SDK rejects marked transcript, checkpoint and replay 1.7; new SDK restores all legacy forms without enabling host controls.');
