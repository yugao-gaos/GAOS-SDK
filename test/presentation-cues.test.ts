import { describe, expect, it, vi } from 'vitest';
import {
  PRESENTATION_CUE_SCHEMA,
  PresentationCueClient,
  PresentationCueHost,
} from '../src/presentation-cues.js';

function idFactory(): () => string {
  let next = 0;
  return () => `cue-${++next}`;
}

describe('presentation cues', () => {
  it('applies ordered cues once and returns retry-stable acknowledgements', async () => {
    const applied: string[] = [];
    const host = new PresentationCueHost({
      sessionId: 'session-1',
      createId: idFactory(),
    });
    const client = new PresentationCueClient({
      sessionId: 'session-1',
      apply: async (cue) => { applied.push(cue.type); },
    });
    const cue = host.issue('play_media', { slot: 'welcome' });

    const first = await client.receive(cue);
    const duplicate = await client.receive(cue);

    expect(first).toEqual({
      schema: PRESENTATION_CUE_SCHEMA,
      sessionId: 'session-1',
      cueId: 'cue-1',
      sequence: 1,
      status: 'applied',
    });
    expect(duplicate).toEqual({ ...first, status: 'duplicate' });
    expect(applied).toEqual(['play_media']);
    expect(host.acknowledge(first)).toBe('recorded');
    expect(host.acknowledge(first)).toBe('duplicate');
    expect(host.acknowledge(duplicate)).toBe('duplicate');
  });

  it('detects sequence gaps and replays the retained tail on reconnect', async () => {
    const host = new PresentationCueHost({
      sessionId: 'session-1',
      createId: idFactory(),
    });
    const first = host.issue('set_phase', { phase: 'welcome' });
    const second = host.issue('play_media', { slot: 'ask_question' });
    const client = new PresentationCueClient({
      sessionId: 'session-1',
      apply: async () => undefined,
    });

    const repair = await client.receive(second);
    expect(repair).toMatchObject({
      status: 'repair_required',
      reason: 'sequence_gap',
    });
    expect(host.acknowledge(repair)).toBe('recorded');
    expect(client.state().lastAppliedSequence).toBe(0);
    const restoredHost = new PresentationCueHost({
      sessionId: 'session-1',
      createId: idFactory(),
      state: host.state(),
    });
    expect(restoredHost.resumeAfter(0)).toEqual({
      status: 'replay',
      cues: [first, second],
    });
    await client.receive(first);
    const applied = await client.receive(second);
    expect(restoredHost.acknowledge(applied)).toBe('recorded');
    expect(restoredHost.state().acknowledgements[second.cueId]).toEqual(applied);
    expect(client.state()).toMatchObject({
      status: 'ready',
      lastAppliedSequence: 2,
    });
  });

  it('settles a rejected cue after replay and ignores a stale regression', async () => {
    const host = new PresentationCueHost({
      sessionId: 'session-1',
      createId: idFactory(),
    });
    const cue = host.issue('enter_scene', { scene: 'garden' });
    let attempts = 0;
    const client = new PresentationCueClient({
      sessionId: 'session-1',
      apply: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('renderer_not_ready');
      },
    });

    const rejected = await client.receive(cue);
    expect(rejected).toMatchObject({ status: 'rejected', reason: 'renderer_not_ready' });
    expect(host.acknowledge(rejected)).toBe('recorded');

    const applied = await client.receive(cue);
    expect(applied).toMatchObject({ status: 'applied' });
    expect(host.acknowledge(applied)).toBe('recorded');
    expect(host.acknowledge({ ...applied, status: 'duplicate' })).toBe('duplicate');
    expect(host.state().acknowledgements[cue.cueId]).toEqual(applied);

    expect(host.acknowledge(rejected)).toBe('duplicate');
    expect(host.state().acknowledgements[cue.cueId]).toEqual(applied);
  });

  it('treats a duplicate acknowledgement as successful recovery settlement', () => {
    const host = new PresentationCueHost({
      sessionId: 'session-1',
      createId: idFactory(),
    });
    const cue = host.issue('set_phase', { phase: 'welcome' });
    const repair = {
      schema: PRESENTATION_CUE_SCHEMA,
      sessionId: cue.sessionId,
      cueId: cue.cueId,
      sequence: cue.sequence,
      status: 'repair_required' as const,
      reason: 'sequence_gap',
    };
    const duplicate = {
      schema: PRESENTATION_CUE_SCHEMA,
      sessionId: cue.sessionId,
      cueId: cue.cueId,
      sequence: cue.sequence,
      status: 'duplicate' as const,
    };
    const rejected = {
      ...duplicate,
      status: 'rejected' as const,
      reason: 'renderer_not_ready',
    };

    expect(host.acknowledge(repair)).toBe('recorded');
    expect(host.acknowledge(rejected)).toBe('recorded');
    expect(host.acknowledge(duplicate)).toBe('recorded');
    expect(host.state().acknowledgements[cue.cueId]).toEqual(duplicate);
  });

  it('lets an emergency cue interrupt and supersede a missing normal cue', async () => {
    const interrupt = vi.fn(async () => undefined);
    const apply = vi.fn(async () => undefined);
    const host = new PresentationCueHost({
      sessionId: 'session-1',
      createId: idFactory(),
    });
    host.issue('play_media', { slot: 'welcome' });
    const emergency = host.issue(
      'emergency_stop',
      { fallback: 'grounding' },
      { priority: 'emergency' },
    );
    const client = new PresentationCueClient({
      sessionId: 'session-1',
      apply,
      interrupt,
    });

    await expect(client.receive(emergency)).resolves.toMatchObject({
      status: 'applied',
      sequence: 2,
    });
    expect(interrupt).toHaveBeenCalledOnce();
    expect(apply).toHaveBeenCalledWith(emergency);
    expect(client.state()).toMatchObject({
      status: 'ready',
      lastAppliedSequence: 2,
    });
  });

  it('serializes host/client state and requests a snapshot after retention loss', async () => {
    const host = new PresentationCueHost({
      sessionId: 'session-1',
      createId: idFactory(),
      maxRetainedCues: 2,
    });
    const first = host.issue('set_phase', { phase: 'one' });
    const second = host.issue('set_phase', { phase: 'two' });
    const third = host.issue('set_phase', { phase: 'three' });

    expect(host.resumeAfter(0)).toEqual({
      status: 'snapshot_required',
      earliestRetainedSequence: 2,
      latestSequence: 3,
    });
    expect(host.resumeAfter(1)).toEqual({ status: 'replay', cues: [second, third] });

    const restoredHost = new PresentationCueHost({
      sessionId: 'session-1',
      createId: idFactory(),
      state: host.state(),
    });
    expect(restoredHost.issue('return', null).sequence).toBe(4);

    const client = new PresentationCueClient({
      sessionId: 'session-1',
      apply: async () => undefined,
    });
    await client.receive(first);
    await client.receive(second);
    const restoredClient = new PresentationCueClient({
      sessionId: 'session-1',
      apply: async () => undefined,
      state: client.state(),
    });
    await restoredClient.receive(third);
    expect(restoredClient.state().lastAppliedSequence).toBe(3);
  });

  it('rejects cross-session, non-JSON, and conflicting cue identities', async () => {
    const host = new PresentationCueHost({
      sessionId: 'session-1',
      createId: () => 'same-id',
    });
    expect(() => host.issue('bad', { callback: () => undefined } as never))
      .toThrow('presentation cue payload');

    const cue = host.issue('set_phase', { phase: 'welcome' });
    const client = new PresentationCueClient({
      sessionId: 'session-2',
      apply: async () => undefined,
    });
    await expect(client.receive(cue)).rejects.toThrow('does not belong to client session');

    const matching = new PresentationCueClient({
      sessionId: 'session-1',
      apply: async () => undefined,
    });
    await matching.receive(cue);
    await expect(matching.receive({
      ...cue,
      type: 'different',
    })).rejects.toThrow('cue identity was reused');

    const newer = { ...cue, cueId: 'newer', sequence: 2 };
    await matching.receive(newer);
    await expect(matching.receive({
      ...cue,
      cueId: 'stale-emergency',
      priority: 'emergency',
    })).resolves.toMatchObject({
      status: 'repair_required',
      reason: 'stale_sequence',
    });
  });

  it('rejects restored acknowledgements that do not match the retained cue', () => {
    const host = new PresentationCueHost({
      sessionId: 'session-1',
      createId: idFactory(),
    });
    const cue = host.issue('set_phase', { phase: 'welcome' });
    const state = host.state();

    expect(() => new PresentationCueHost({
      sessionId: 'session-1',
      createId: idFactory(),
      state: {
        ...state,
        acknowledgements: {
          wrong: {
            schema: PRESENTATION_CUE_SCHEMA,
            sessionId: 'session-1',
            cueId: cue.cueId,
            sequence: cue.sequence,
            status: 'applied',
          },
        },
      },
    })).toThrow('does not match a retained cue');
  });

  it('issues at a steady per-cue cost, retaining only the newest cues and their acknowledgements', async () => {
    const host = new PresentationCueHost({ sessionId: 'long', createId: idFactory(), maxRetainedCues: 3 });
    const client = new PresentationCueClient({ sessionId: 'long', apply: () => {} });
    for (let index = 0; index < 5; index++) host.acknowledge(await client.receive(host.issue('tick', { index })));
    const state = host.state();
    expect(state.retainedCues.map((cue) => cue.sequence)).toEqual([3, 4, 5]);
    expect(Object.keys(state.acknowledgements)).toEqual(['cue-3', 'cue-4', 'cue-5']);
    expect(host.resumeAfter(1)).toMatchObject({ status: 'snapshot_required', earliestRetainedSequence: 3 });
    expect(new PresentationCueHost({ sessionId: 'long', createId: idFactory(), state }).state()).toEqual(state);
    // Thousands of cues do not cost more per cue: no copy of the whole log on each issue.
    const busy = new PresentationCueHost({ sessionId: 'busy', createId: idFactory(), maxRetainedCues: 512 });
    const started = performance.now();
    for (let index = 0; index < 20_000; index++) busy.issue('tick', { index });
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(busy.state().retainedCues).toHaveLength(512);
  });

  it('remembers a bounded window of applied cues: recent repeats are duplicates, older ones need repair', async () => {
    const host = new PresentationCueHost({ sessionId: 'window', createId: idFactory() });
    const client = new PresentationCueClient({ sessionId: 'window', apply: () => {}, maxRememberedCues: 2 });
    const cues = [host.issue('a', {}), host.issue('b', {}), host.issue('c', {})];
    for (const cue of cues) expect((await client.receive(cue)).status).toBe('applied');
    expect(Object.keys(client.state().appliedCueFingerprints)).toEqual(['cue-2', 'cue-3']);
    expect((await client.receive(cues[2]!)).status).toBe('duplicate');
    expect(await client.receive(cues[0]!)).toMatchObject({ status: 'repair_required', reason: 'stale_sequence' });
    const restored = new PresentationCueClient({ sessionId: 'window', apply: () => {}, maxRememberedCues: 2,
      state: client.state() });
    expect(restored.state()).toEqual(client.state());
    expect(() => new PresentationCueClient({ sessionId: 'window', apply: () => {}, maxRememberedCues: 0 }))
      .toThrow(RangeError);
  });
});
