import { canonicalJson, type JsonObject, type JsonValue } from './protocol.js';
import {
  SessionConflictError,
  type AdvanceSummary,
  type ControlTransitionInput,
  type ControlTransitionReceipt,
  type HostControlTransitionInput,
  type HostControlTransitionReceipt,
  type CommandReceipt,
  type IngestReceipt,
  type InterestReceipt,
  type InterestSubmission,
  type ObservationDelta,
  type Prepared,
  type SeatSignatureInput,
  type SessionEvent,
  type SessionKernel,
  type TimeoutInput,
} from './session.js';

export interface SessionEventStore {
  /** Atomically persist the batch or prove that every event is an exact retry. */
  persist(events: readonly SessionEvent[]): Promise<void>;
  load(): Promise<readonly SessionEvent[]>;
}

export class InMemorySessionEventStore implements SessionEventStore {
  private readonly byId = new Map<string, { canonical: string; event: SessionEvent }>();
  private readonly order: string[] = [];

  async persist(events: readonly SessionEvent[]): Promise<void> {
    const incoming = events.map((event) => ({
      event,
      canonical: canonicalJson(event as unknown as JsonValue),
    }));
    for (const { event, canonical } of incoming) {
      const existing = this.byId.get(event.eventId);
      if (existing !== undefined && existing.canonical !== canonical) {
        throw new SessionConflictError(
          `eventId ${event.eventId} was reused with different canonical bytes`,
        );
      }
    }
    for (const { event, canonical } of incoming) {
      if (this.byId.has(event.eventId)) continue;
      this.byId.set(event.eventId, {
        canonical,
        event: structuredClone(event),
      });
      this.order.push(event.eventId);
    }
  }

  async load(): Promise<readonly SessionEvent[]> {
    return this.order.map((id) => structuredClone(this.byId.get(id)!.event));
  }
}

export type SessionObservationPublisher<TView> = (
  deltas: readonly ObservationDelta<TView>[],
) => Promise<void>;

const readMethods = [
  'observe', 'observeAll', 'awaitingSeats', 'cursor', 'tick', 'nextDeadline',
  'viewRevision', 'snapshot', 'checkpoint', 'retentionFloor', 'sessionHeader',
  'liveTranscript', 'digest',
] as const;

/** Available only for the duration of its host callback. Reads return copies. */
export type SessionHostReadContext<TCommand extends JsonValue, TView, TLevel> =
  Pick<SessionKernel<TCommand, TView, TLevel>, typeof readMethods[number]>;

/** Maintenance can compact confirmed durable history, but cannot prepare transitions. */
export type SessionHostMaintenanceContext<TCommand extends JsonValue, TView, TLevel> =
  SessionHostReadContext<TCommand, TView, TLevel>
  & Pick<SessionKernel<TCommand, TView, TLevel>, 'compact'>;

export interface SessionHostPrepareOptions<TCommand extends JsonValue, TView, TLevel> {
  /** Runs in the host lane immediately before prepare. Throw to reject without persistence. */
  beforePrepare?: (context: SessionHostReadContext<TCommand, TView, TLevel>) => void | Promise<void>;
}

/**
 * Reference host lane implementing prepare → persist → commit → publish.
 * Publication failures remain queued and can be retried without rerunning the
 * reducer or rewriting durable history.
 */
export class SessionKernelHost<
  TCommand extends JsonValue,
  TView,
  TLevel = unknown,
> {
  private lane: Promise<void> = Promise.resolve();
  private readonly publicationQueue: Array<readonly ObservationDelta<TView>[]> = [];
  private invokingCallback = false;

  constructor(
    private readonly kernel: SessionKernel<TCommand, TView, TLevel>,
    private readonly store: SessionEventStore,
    private readonly publish: SessionObservationPublisher<TView>,
  ) {}

  private schedule<TResult>(work: () => TResult | Promise<TResult>): Promise<TResult> {
    if (this.invokingCallback) {
      return Promise.reject(new SessionConflictError('host callbacks must not reenter the host'));
    }
    const operation = this.lane.then(work);
    this.lane = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async withContext<TResult>(
    work: (context: SessionHostMaintenanceContext<TCommand, TView, TLevel>) => TResult | Promise<TResult>,
    maintenance: boolean,
    allowAsync: boolean,
  ): Promise<TResult> {
    let active = true;
    const methods = maintenance ? [...readMethods, 'compact' as const] : readMethods;
    const context = Object.freeze(Object.fromEntries(methods.map((name) => [name, (...args: unknown[]) => {
      if (!active) throw new SessionConflictError('host callback context has expired');
      return structuredClone(Reflect.apply(this.kernel[name], this.kernel, args));
    }]))) as SessionHostMaintenanceContext<TCommand, TView, TLevel>;
    try {
      let result: TResult | Promise<TResult>;
      this.invokingCallback = true;
      try { result = work(context); }
      finally { this.invokingCallback = false; }
      if (!allowAsync && result !== null && typeof result === 'object'
        && 'then' in result && typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => undefined);
        throw new TypeError('inspect callback must be synchronous; use maintenance for awaited work');
      }
      return structuredClone(allowAsync ? await result : result) as TResult;
    } finally { active = false; }
  }

  private enqueue<TResult>(
    prepare: () => Prepared<TResult, TView>,
    beforePrepare?: SessionHostPrepareOptions<TCommand, TView, TLevel>['beforePrepare'],
  ): Promise<TResult> {
    return this.schedule(async () => {
      await this.flushPublicationQueue();
      if (beforePrepare) await this.withContext(beforePrepare, false, true);
      const prepared = prepare();
      try {
        await this.store.persist(prepared.events);
      } catch (error) {
        this.kernel.abort(prepared);
        throw error;
      }
      this.kernel.commit(prepared);
      if (prepared.deltas.length > 0) {
        this.publicationQueue.push(structuredClone(prepared.deltas));
      }
      await this.flushPublicationQueue();
      return prepared.result;
    });
  }

  private enqueueInput<TInput, TResult>(
    input: TInput,
    prepare: (input: TInput) => Prepared<TResult, TView>,
    options?: SessionHostPrepareOptions<TCommand, TView, TLevel>,
  ): Promise<TResult> {
    try {
      const frozen = structuredClone(input);
      return this.enqueue(() => prepare(frozen), options?.beforePrepare);
    } catch (error) { return Promise.reject(error); }
  }

  private async flushPublicationQueue(): Promise<void> {
    while (this.publicationQueue.length > 0) {
      const batch = this.publicationQueue[0]!;
      await this.publish(structuredClone(batch));
      this.publicationQueue.shift();
    }
  }

  ingest(
    submission: Parameters<SessionKernel<TCommand, TView>['prepareIngest']>[0],
    options?: SessionHostPrepareOptions<TCommand, TView, TLevel>,
  ):
    Promise<IngestReceipt> {
    return this.enqueueInput(submission, (input) => this.kernel.prepareIngest(input), options);
  }

  command(
    submission: Parameters<SessionKernel<TCommand, TView>['prepareCommand']>[0],
    options?: SessionHostPrepareOptions<TCommand, TView, TLevel>,
  ):
    Promise<CommandReceipt> {
    return this.enqueueInput(submission, (input) => this.kernel.prepareCommand(input), options);
  }

  advance(target?: number): Promise<AdvanceSummary<TView>> {
    return this.enqueue(() => this.kernel.prepareAdvance(target));
  }

  timeout(
    input: TimeoutInput,
    forcedInput?: Parameters<SessionKernel<TCommand, TView>['prepareTimeout']>[1],
  ): Promise<AdvanceSummary<TView>> {
    return this.enqueue(() => this.kernel.prepareTimeout(input, forcedInput));
  }

  extension(lane: string, record: JsonObject): Promise<void> {
    return this.enqueue(() => this.kernel.prepareExtension(lane, record));
  }

  control(
    input: ControlTransitionInput,
    options?: SessionHostPrepareOptions<TCommand, TView, TLevel>,
  ): Promise<ControlTransitionReceipt> {
    return this.enqueueInput(input, (value) => this.kernel.prepareControlTransition(value), options);
  }

  hostControl(
    input: HostControlTransitionInput,
    options?: SessionHostPrepareOptions<TCommand, TView, TLevel>,
  ): Promise<HostControlTransitionReceipt> {
    return this.enqueueInput(input, (value) => this.kernel.prepareHostControlTransition(value), options);
  }

  interest(submission: InterestSubmission): Promise<InterestReceipt> {
    return this.enqueue(() => this.kernel.prepareInterest(submission));
  }

  seatSignature(input: SeatSignatureInput): Promise<void> {
    return this.enqueue(() => this.kernel.prepareSeatSignature(input));
  }

  retryPublish(): Promise<void> {
    return this.schedule(() => this.flushPublicationQueue());
  }

  /** Read committed state in order, even if publication is unavailable. The result is copied. */
  inspect<TResult>(
    read: (context: SessionHostReadContext<TCommand, TView, TLevel>) => TResult,
  ): Promise<TResult> {
    return this.schedule(() => this.withContext(read, false, false));
  }

  /** Hold the same lane across durable maintenance. Do not recursively await host methods. */
  maintenance<TResult>(
    work: (context: SessionHostMaintenanceContext<TCommand, TView, TLevel>) => TResult | Promise<TResult>,
  ): Promise<TResult> {
    return this.schedule(() => this.withContext(work, true, true));
  }

  pendingPublicationBatches(): number {
    return this.publicationQueue.length;
  }
}

export interface HostConformanceScenario {
  name:
    | 'byte-identical retry'
    | 'conflicting event reuse'
    | 'atomic conflicting batch';
  passed: boolean;
}

/** Reusable transport-neutral event-store conformance checks. */
export async function runEventStoreConformance(
  createStore: () => SessionEventStore,
): Promise<readonly HostConformanceScenario[]> {
  const event: SessionEvent = {
    kind: 'extension',
    eventId: 'conformance:1:0',
    transitionRevision: 1,
    tick: 0,
    lane: 'conformance',
    record: { value: 1 },
  };
  const retryStore = createStore();
  await retryStore.persist([event]);
  await retryStore.persist([structuredClone(event)]);
  const retryPassed = (await retryStore.load()).length === 1;

  const conflictStore = createStore();
  await conflictStore.persist([event]);
  let conflictPassed = false;
  try {
    await conflictStore.persist([{
      ...event,
      record: { value: 2 },
    }]);
  } catch (error) {
    conflictPassed = error instanceof SessionConflictError;
  }
  const atomicStore = createStore();
  await atomicStore.persist([event]);
  let atomicPassed = false;
  try {
    await atomicStore.persist([
      {
        ...event,
        eventId: 'conformance:2:0',
        transitionRevision: 2,
      },
      {
        ...event,
        record: { value: 2 },
      },
    ]);
  } catch (error) {
    atomicPassed = error instanceof SessionConflictError
      && (await atomicStore.load()).length === 1;
  }
  return [
    { name: 'byte-identical retry', passed: retryPassed },
    { name: 'conflicting event reuse', passed: conflictPassed },
    { name: 'atomic conflicting batch', passed: atomicPassed },
  ];
}
