import { describe, expect, it } from 'vitest';
import { isLegalAgentDecision } from '../src/agent/driver.js';
import { createKeyedAgentDriver, parseAgentDecision } from '../src/agent/index.js';
import { AgentEnvironment, MultiAgentEnvironment, createAgentToolAdapter, type SubmittedAction, type TickReducer, type TickView } from '../src/engine/index.js';

const action = (): SubmittedAction => ({ id: 'Action 1', payload: { type: 'grab', entityId: 1, data: { path: [2, 3] } },
  targets: [{ container: 'board', coord: [4, 5] }] });
const reordered = (): SubmittedAction => ({ targets: [{ coord: [4, 5], container: 'board' }],
  payload: { data: { path: [2, 3] }, entityId: 1, type: 'grab' }, id: 'Action 1' });
function changeNested(value: SubmittedAction): void {
  (value.payload as { data: { path: number[] } }).data.path[0] = 999;
  (value.targets![0]!.coord as number[])[0] = 999;
}

function harness(kind: 'single' | 'multi', allowed = action()) {
  let received: SubmittedAction | undefined;
  const reducer: TickReducer<null, number, TickView> = {
    init: () => 0,
    advance: (state, actions) => { received = actions[0]; return state + 1; },
    view: (state) => ({ status: 'playing', participation: { mode: 'simultaneous', seats: ['one'] },
      actions: [], hud: { actionsUsed: state } }),
  };
  const options = { reducer, level: null, maxTicks: 10, enumerateActions: () => [allowed] };
  const single = new AgentEnvironment({ ...options, seat: 'one' });
  const multi = new MultiAgentEnvironment({ ...options, seats: ['one'] });
  return {
    reset: () => kind === 'single' ? single.reset().legalActions : multi.reset().seats.one!.legalActions,
    observe: () => kind === 'single' ? single.observe().legalActions : multi.observe().seats.one!.legalActions,
    step: (candidate: SubmittedAction) => kind === 'single' ? single.step(candidate) : multi.step({ one: candidate }),
    records: () => kind === 'single' ? single.transcript().actions.map((record) => record.action)
      : multi.transcript().ticks.flatMap((record) => record.actions),
    received: () => received!,
    tools: () => createAgentToolAdapter(single),
  };
}

describe('agent action payload identity', () => {
  it('preserves payload through the actual tool schema and act parser', () => {
    const env = harness('single'); const tools = env.tools(); tools.call('reset');
    const schema = tools.definitions.find(({ name }) => name === 'act')!.inputSchema as {
      properties: { action: { properties: Record<string, unknown> } };
    };
    expect(schema.properties.action.properties).toHaveProperty('payload');
    const candidate = action(); tools.call('act', { action: candidate });
    expect(env.records()[0]).toEqual({ ...action(), seat: 'one' });
    changeNested(candidate);
    expect(env.records()[0]).toEqual({ ...action(), seat: 'one' });
    expect(() => tools.call('act', { action: { ...action(), payload: { type: 'delete', entityId: 999 } } })).toThrow('not legal');
    expect(env.records()).toHaveLength(1);
  });

  it('carries a keyed model response through legality and into the environment', async () => {
    const env = harness('single'); const legalActions = env.reset();
    let reply = reordered();
    const driver = createKeyedAgentDriver('openai', { apiKey: 'test', model: 'test',
      fetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ action: reply }) } }] })) });
    const context = { observation: {}, legalActions, step: 0 };
    const decision = await driver.act(context); env.step(decision.action);
    expect(env.records()[0]).toEqual({ ...action(), seat: 'one' });
    changeNested(decision.action);
    expect(legalActions[0]).toEqual(action());
    expect(env.records()[0]).toEqual({ ...action(), seat: 'one' });
    reply = { ...action(), payload: { type: 'delete', entityId: 999 } };
    await expect(driver.act({ ...context, step: 1 })).rejects.toThrow('illegal action');
  });

  it.each([null, false, 0, '', [1, { nested: true }]])('preserves JSON payload value %j in model and tool parsing', (payload) => {
    const candidate: SubmittedAction = { id: 'Action 1', payload };
    expect(parseAgentDecision(JSON.stringify({ action: candidate })).action).toEqual(candidate);
    const env = harness('single', candidate); const tools = env.tools(); tools.call('reset');
    tools.call('act', { action: candidate });
    expect(env.records()[0]).toEqual({ ...candidate, seat: 'one' });
  });

  it('rejects non-JSON tool payloads and overflowing JSON model numbers before advancing', () => {
    const env = harness('single'); const tools = env.tools(); tools.call('reset');
    for (const payload of [NaN, { callback: () => 1 }, new Date(0), { value: undefined }]) {
      expect(() => tools.call('act', { action: { id: 'Action 1', payload } })).toThrow('payload');
    }
    expect(() => parseAgentDecision('{"action":{"id":"Action 1","payload":1e999}}')).toThrow('payload');
    expect(env.records()).toEqual([]);
  });

  it('rejects different business commands while accepting canonical JSON key order', () => {
    const legal = action();
    expect(isLegalAgentDecision({ action: { ...legal, payload: { type: 'delete', entityId: 999 } } }, [legal])).toBe(false);
    expect(isLegalAgentDecision({ action: reordered() }, [legal])).toBe(true);
    expect(isLegalAgentDecision({ action: { ...legal, payload: null } }, [legal])).toBe(false);
    expect(isLegalAgentDecision({ action: { id: 'Action 1', payload: undefined } }, [{ id: 'Action 1' }])).toBe(true);
    expect(isLegalAgentDecision({ action: { id: 'Action 1', payload: null } }, [{ id: 'Action 1' }])).toBe(false);
  });

  it.each(['x', 'y', 'index', 'boardId', 'zoneId', 'seat', 'targets'] as const)(
    'retains legacy %s distinctions', (field) => {
      const legal: SubmittedAction = { id: 'choose', x: 1, y: 2, index: 3, boardId: 'board', zoneId: 'hand', seat: 'one',
        targets: [{ container: 'board', coord: [1, 2] }] };
      const wrong = { ...legal, [field]: field === 'targets' ? [{ container: 'board', coord: [2, 1] }]
        : typeof legal[field] === 'string' ? 'other' : 9 };
      expect(isLegalAgentDecision({ action: wrong }, [legal])).toBe(false);
      expect(isLegalAgentDecision({ action: structuredClone(legal) }, [legal])).toBe(true);
    },
  );

  it.each(['single', 'multi'] as const)('%s environment rejects mismatched payload before advancing', (kind) => {
    const env = harness(kind); env.reset();
    expect(() => env.step({ ...action(), payload: { type: 'delete', entityId: 999 } })).toThrow('not legal');
    expect(env.records()).toEqual([]);
    env.step({ ...reordered(), seat: 'one' });
    expect(env.records()).toHaveLength(1);
    expect(env.received()).toEqual({ ...reordered(), seat: 'one' });
    expect(() => env.step({ ...reordered(), seat: 'other' })).toThrow();
  });

  it.each(['single', 'multi'] as const)('%s environment preserves omitted payload and hosted-seat compatibility', (kind) => {
    const env = harness(kind, { id: 'choose', x: 1, y: 2, seat: 'one' }); env.reset();
    env.step({ id: 'choose', x: 1, y: 2, payload: undefined });
    expect(env.received().seat).toBe('one');
    expect(() => env.step({ id: 'choose', x: 2, y: 1 })).toThrow('not legal');
    expect(() => env.step({ id: 'choose', x: 1, y: 2, payload: null })).toThrow('not legal');
  });

  it.each(['single', 'multi'] as const)('%s environment isolates enumerated actions, reducer inputs and transcript copies', (kind) => {
    const allowed = action(); const env = harness(kind, allowed);
    const first = env.reset()[0]!;
    changeNested(first);
    expect(allowed).toEqual(action());
    expect(env.observe()[0]).toEqual(action());
    const candidate = action(); env.step(candidate);
    changeNested(candidate);
    expect(env.records()[0]).toEqual({ ...action(), seat: 'one' });
    changeNested(env.records()[0]!);
    expect(env.records()[0]).toEqual({ ...action(), seat: 'one' });
    changeNested(env.received());
    expect(env.records()[0]).toEqual({ ...action(), seat: 'one' });
    expect(allowed).toEqual(action());
  });
});
