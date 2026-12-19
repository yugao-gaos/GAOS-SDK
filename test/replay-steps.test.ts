import { describe, expect, it } from 'vitest';
import {
  groupReplaySteps,
  replayStepAtFrame,
  replayStepsOf,
  type ReplayStepFrame,
} from '../src/engine/index.js';

interface Event { type: string; seat?: string; action?: string }

const frame = (...events: Event[]): ReplayStepFrame<Event> => ({ events });
const names: Record<string, string> = { north: 'North', east: 'East', south: 'South' };
const options = {
  actionTypes: ['move', 'attack', 'wait'],
  actorOf: (event: Event) => event.seat,
  nameOf: (seat: string) => names[seat] ?? seat,
};

describe('replay steps', () => {
  it('merges the frames one action produces into one step with a who-does-what line', () => {
    const frames = [
      frame({ type: 'round-start' }),
      frame({ type: 'move', seat: 'north' }),
      frame({ type: 'attack', seat: 'north' }),
      frame({ type: 'hit' }),
      frame({ type: 'damage' }),
      frame({ type: 'move', seat: 'east' }),
      frame({ type: 'damage' }),
    ];
    const steps = groupReplaySteps(frames, options);
    expect(steps.map(({ firstFrame, lastFrame, actors, line }) => ({ firstFrame, lastFrame, actors, line }))).toEqual([
      { firstFrame: 0, lastFrame: 0, actors: [], line: '' },
      { firstFrame: 1, lastFrame: 4, actors: ['north'], line: 'North · move, attack' },
      { firstFrame: 5, lastFrame: 6, actors: ['east'], line: 'East · move' },
    ]);
    expect(steps[1]!.actions).toEqual([{ type: 'move', seat: 'north' }, { type: 'attack', seat: 'north' }]);
  });

  it('keeps simultaneous actions in one step and lists every actor', () => {
    const steps = groupReplaySteps([
      frame({ type: 'move', seat: 'north' }, { type: 'move', seat: 'south' }),
      frame({ type: 'attack', seat: 'south' }),
      frame({ type: 'attack', seat: 'east' }),
    ], options);
    expect(steps.map((step) => step.line)).toEqual(['North, South · move, attack', 'East · attack']);
  });

  it('splits two actions of the same actor when the product supplies an action key', () => {
    const frames = [
      frame({ type: 'attack', seat: 'north', action: 'a1' }),
      frame({ type: 'damage' }),
      frame({ type: 'attack', seat: 'north', action: 'a2' }),
    ];
    expect(groupReplaySteps(frames, options)).toHaveLength(1);
    const keyed = groupReplaySteps(frames, { ...options, actionKeyOf: (event) => event.action ?? '' });
    expect(keyed.map((step) => [step.firstFrame, step.lastFrame])).toEqual([[0, 1], [2, 2]]);
  });

  it('uses product descriptions, line format and type reader, and collapses repeated descriptions', () => {
    const steps = groupReplaySteps([
      { events: [{ kind: 'swing', by: 'east' }, { kind: 'swing', by: 'east' }, { kind: 'step', by: 'east' }] },
    ], {
      actionTypes: new Set(['swing', 'step']),
      typeOf: (event: { kind: string; by: string }) => event.kind,
      actorOf: (event) => event.by,
      describe: (event) => (event.kind === 'swing' ? 'swings' : 'steps'),
      formatLine: (who, what) => `${who.join(' & ')}: ${what.join(' then ')}`,
    });
    expect(steps.map((step) => step.line)).toEqual(['east: swings then steps']);
  });

  it('handles actions with no actor and events with no type', () => {
    const steps = groupReplaySteps<unknown>([
      { events: [null, 3, { type: 7 }] },
      { events: [{ type: 'wait' }] },
    ], { actionTypes: ['wait'], actorOf: () => undefined });
    expect(steps.map(({ actors, line }) => ({ actors, line }))).toEqual([
      { actors: [], line: '' },
      { actors: [], line: 'wait' },
    ]);
  });

  it('gives no steps for no frames, and every frame belongs to exactly one step', () => {
    expect(groupReplaySteps([], options)).toEqual([]);
    const frames = [frame(), frame({ type: 'move', seat: 'north' }), frame(), frame({ type: 'move', seat: 'east' })];
    const steps = groupReplaySteps(frames, options);
    const covered = steps.flatMap((step) =>
      Array.from({ length: step.lastFrame - step.firstFrame + 1 }, (_, offset) => step.firstFrame + offset));
    expect(covered).toEqual([0, 1, 2, 3]);
    expect(groupReplaySteps(frames, options)).toEqual(steps);
  });

  it('finds an actor’s steps and the step of a frame', () => {
    const steps = groupReplaySteps([
      frame({ type: 'round-start' }),
      frame({ type: 'move', seat: 'north' }),
      frame({ type: 'hit' }),
      frame({ type: 'move', seat: 'east' }),
      frame({ type: 'attack', seat: 'north' }, { type: 'attack', seat: 'south' }),
    ], options);
    expect(replayStepsOf(steps, 'north')).toEqual([1, 3]);
    expect(replayStepsOf(steps, 'west')).toEqual([]);
    expect([0, 1, 2, 3, 4].map((index) => replayStepAtFrame(steps, index))).toEqual([0, 1, 1, 2, 3]);
    expect(replayStepAtFrame(steps, -1)).toBe(-1);
    expect(replayStepAtFrame(steps, 5)).toBe(-1);
    expect(replayStepAtFrame([], 0)).toBe(-1);
  });
});
