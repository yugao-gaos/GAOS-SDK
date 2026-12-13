import { assertJsonValue, canonicalJson, type JsonValue } from '../protocol.js';
import type { SubmittedAction } from './contracts.js';

/** Shared agent legality identity; a configured seat may be supplied by the host. */
export function agentActionKey(action: SubmittedAction, hostedSeat?: string): string {
  return canonicalJson({
    id: action.id,
    ...(action.payload !== undefined ? { payload: action.payload } : {}),
    ...(action.x !== undefined ? { x: action.x } : {}),
    ...(action.y !== undefined ? { y: action.y } : {}),
    ...(action.index !== undefined ? { index: action.index } : {}),
    ...(action.boardId !== undefined ? { boardId: action.boardId } : {}),
    ...(action.zoneId !== undefined ? { zoneId: action.zoneId } : {}),
    ...(action.seat !== undefined && (!hostedSeat || action.seat !== hostedSeat) ? { seat: action.seat } : {}),
    ...(action.targets !== undefined ? { targets: action.targets } : {}),
  });
}

/** Detach nested payloads and targets at policy, reducer and transcript boundaries. */
export function copyAgentAction(action: SubmittedAction): SubmittedAction {
  return structuredClone(action);
}

export function copyAgentPayload(payload: unknown): JsonValue {
  assertJsonValue(payload, 'action.payload');
  return structuredClone(payload);
}
