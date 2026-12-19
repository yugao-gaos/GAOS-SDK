import { agentActionKey } from './engine/agent-action.js';
import type { SubmittedAction } from './engine/contracts.js';
import { mulberry32, fnv1a } from './engine/random.js';
import {
  controlSubjectKey,
  type ControlContext,
  type ControlSource,
  type ControlSubject,
} from './control.js';
import type {
  ExperienceReasoningMessage,
  ExperienceReasoningProvider,
  ExperienceReasoningUsage,
} from './experience-providers.js';

/**
 * Candidate decisions.
 *
 * A product-owned generator proposes a short list of concrete candidates. A
 * selector (rule, model, or product-supplied) picks one of them. Selectors never
 * write actions: they can only name a candidate the generator produced.
 */

/** Optional conversational context for selectors that talk or read the table. */
export interface DecisionTalk {
  speaker: string;
  persona?: string;
  /** Plain text of what was said or shown at the table. */
  table?: string;
  /** What this speaker already said in the current exchange. */
  spoke?: string;
  /** Who said what, in order. The default prompt shows the latest lines, grouped by round. */
  transcript?: readonly ChatLine[];
  /**
   * Teammates whose plans are already locked in, as plain text (names, or
   * names with their plan). An empty array means nobody has locked in yet.
   */
  lockedIn?: readonly string[];
}

/** One decision to make. The observation must be scoped to what the subject may know. */
export interface DecisionRequest<TObservation = unknown, TAction = SubmittedAction> {
  subject: ControlSubject;
  /** Product-defined decision kind, for example 'plan', 'target', or 'block'. */
  kind: string;
  /** One sentence naming what is being decided. */
  ask?: string;
  observation: TObservation;
  /** When present, every candidate action must match one of these. */
  legalActions?: readonly TAction[];
  /** Product legality check, applied in addition to legalActions. */
  isLegal?: (action: TAction) => boolean;
  tick: number;
  transitionRevision?: number;
  talk?: DecisionTalk;
  signal?: AbortSignal;
}

/** One step of a candidate plan, for example a card, a move, or a block. */
export interface DecisionStep {
  label: string;
  /** What the step does, in words a reader or model can judge. */
  detail: string;
  /** Per-metric estimate for this step alone. */
  estimates?: Readonly<Record<string, number>>;
}

/** A concrete candidate produced by product rule code. */
export interface DecisionCandidate<TAction = SubmittedAction> {
  /** Unique within one decision. */
  id: string;
  action: TAction;
  /** Plain description. This is everything a model selector learns about the candidate. */
  summary: string;
  /** The generator's own total score. */
  score?: number;
  /** Per-metric estimates. Metric ids are product-defined and may be shared with contribution accounting. */
  estimates?: Readonly<Record<string, number>>;
  steps?: readonly DecisionStep[];
  tags?: readonly string[];
}

/** Product-owned rule code that proposes candidates. By convention the first is its own preference. */
export interface CandidateGenerator<TObservation = unknown, TAction = SubmittedAction> {
  readonly id: string;
  generate(
    request: DecisionRequest<TObservation, TAction>,
  ): readonly DecisionCandidate<TAction>[] | Promise<readonly DecisionCandidate<TAction>[]>;
}

export type DecisionGuard = 'score-gap';

export interface DecisionSelection {
  candidateId: string;
  /** An optional line the selector would say alongside its choice. */
  line?: string;
  selectorId: string;
  /** Set when a guard replaced the selector's own pick. */
  guard?: DecisionGuard;
  usage?: ExperienceReasoningUsage;
}

export type CandidateSelectorKind = 'rule' | 'model' | 'custom';

/** Picks one candidate. Returning null means "no opinion"; a composed chain moves on. */
export interface CandidateSelector<TObservation = unknown, TAction = SubmittedAction> {
  readonly id: string;
  readonly kind: CandidateSelectorKind;
  select(
    request: DecisionRequest<TObservation, TAction>,
    candidates: readonly DecisionCandidate<TAction>[],
  ): DecisionSelection | null | Promise<DecisionSelection | null>;
}

export interface RankedCandidate {
  candidateId: string;
  score: number;
}

/** A rule selector that can also score every candidate, best first. */
export interface RankingSelector<TObservation = unknown, TAction = SubmittedAction>
  extends CandidateSelector<TObservation, TAction> {
  rank(
    request: DecisionRequest<TObservation, TAction>,
    candidates: readonly DecisionCandidate<TAction>[],
  ): readonly RankedCandidate[];
  /** Metric weights, when the ranking is a weighted sum of estimates. */
  readonly weights?: Readonly<Record<string, number>>;
}

function assertId(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${label} must not be empty`);
  }
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Stable best-first ordering: higher score first, earlier candidate on ties. */
function orderByScore<TAction>(
  candidates: readonly DecisionCandidate<TAction>[],
  score: (candidate: DecisionCandidate<TAction>) => number,
): RankedCandidate[] {
  return candidates
    .map((candidate, index) => ({ candidateId: candidate.id, score: score(candidate), index }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ candidateId, score: value }) => ({ candidateId, score: value }));
}

function ranking<TObservation, TAction>(
  id: string,
  rank: RankingSelector<TObservation, TAction>['rank'],
  weights?: Readonly<Record<string, number>>,
): RankingSelector<TObservation, TAction> {
  assertId(id, 'selector id');
  return {
    id,
    kind: 'rule',
    ...(weights === undefined ? {} : { weights }),
    rank,
    select(request, candidates) {
      const best = rank(request, candidates)[0];
      return best === undefined ? null : { candidateId: best.candidateId, selectorId: id };
    },
  };
}

/** The generator's own first candidate. Scores follow list order. */
export function firstCandidate<TObservation = unknown, TAction = SubmittedAction>(
  id = 'first',
): RankingSelector<TObservation, TAction> {
  return ranking(id, (_request, candidates) =>
    candidates.map((candidate, index) => ({ candidateId: candidate.id, score: -index })));
}

/** Highest generator score; earlier candidates win ties and unscored candidates rank last. */
export function highestScore<TObservation = unknown, TAction = SubmittedAction>(
  id = 'highest-score',
): RankingSelector<TObservation, TAction> {
  return ranking(id, (_request, candidates) =>
    orderByScore(candidates, (candidate) => finiteOr(candidate.score, Number.NEGATIVE_INFINITY)));
}

export interface WeightedEstimatesOptions {
  id: string;
  /** Metric id to weight. Missing estimates count as zero. */
  weights: Readonly<Record<string, number>>;
}

/** Weighted sum of per-metric estimates. */
export function weightedEstimates<TObservation = unknown, TAction = SubmittedAction>(
  options: WeightedEstimatesOptions,
): RankingSelector<TObservation, TAction> {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('weighted estimates options must be an object');
  }
  if (options.weights === null || typeof options.weights !== 'object') {
    throw new TypeError('weighted estimates weights must be an object');
  }
  const weights: Record<string, number> = {};
  for (const [metric, weight] of Object.entries(options.weights)) {
    assertId(metric, 'metric id');
    if (typeof weight !== 'number' || !Number.isFinite(weight)) {
      throw new TypeError(`weight for ${metric} must be a finite number`);
    }
    weights[metric] = weight;
  }
  const frozen = Object.freeze(weights);
  return ranking(options.id, (_request, candidates) => orderByScore(candidates, (candidate) => {
    let total = 0;
    for (const [metric, weight] of Object.entries(frozen)) {
      total += weight * finiteOr(candidate.estimates?.[metric], 0);
    }
    return total;
  }), frozen);
}

export interface SeededPickOptions<TObservation = unknown, TAction = SubmittedAction> {
  id: string;
  /** Scores to sample from. */
  ranker: RankingSelector<TObservation, TAction>;
  /** Deterministic seed for this decision, normally derived from the match seed and tick. */
  seed: (request: DecisionRequest<TObservation, TAction>) => number;
  /** Softmax temperature. 0 always picks the ranker's best. */
  temperature: number;
}

/** Deterministic weighted-random pick over a ranker's scores. */
export function seededPick<TObservation = unknown, TAction = SubmittedAction>(
  options: SeededPickOptions<TObservation, TAction>,
): CandidateSelector<TObservation, TAction> {
  assertId(options.id, 'selector id');
  if (!Number.isFinite(options.temperature) || options.temperature < 0) {
    throw new RangeError('seeded pick temperature must be a non-negative finite number');
  }
  return {
    id: options.id,
    kind: 'rule',
    select(request, candidates) {
      const ranked = options.ranker.rank(request, candidates);
      const best = ranked[0];
      if (best === undefined) return null;
      if (options.temperature === 0) return { candidateId: best.candidateId, selectorId: options.id };
      const top = finiteOr(best.score, 0);
      const weights = ranked.map((entry) => Math.exp((finiteOr(entry.score, top - 1e6) - top) / options.temperature));
      const total = weights.reduce((sum, weight) => sum + weight, 0);
      const seed = options.seed(request);
      if (!Number.isSafeInteger(seed)) throw new TypeError('seeded pick seed must be a safe integer');
      let roll = mulberry32((seed ^ fnv1a(request.kind)) >>> 0)() * total;
      for (const [index, entry] of ranked.entries()) {
        roll -= weights[index] ?? 0;
        if (roll < 0) return { candidateId: entry.candidateId, selectorId: options.id };
      }
      return { candidateId: ranked[ranked.length - 1]!.candidateId, selectorId: options.id };
    },
  };
}

export type DecisionFallbackReason = 'null' | 'error' | 'invalid';

export interface SelectInOrderOptions {
  id?: string;
  onFallback?: (selectorId: string, reason: DecisionFallbackReason, error?: unknown) => void;
}

/** Ask selectors in order; the first valid answer wins. */
export function selectInOrder<TObservation = unknown, TAction = SubmittedAction>(
  selectors: readonly CandidateSelector<TObservation, TAction>[],
  options: SelectInOrderOptions = {},
): CandidateSelector<TObservation, TAction> {
  if (!Array.isArray(selectors) || selectors.length === 0) {
    throw new TypeError('selectInOrder needs at least one selector');
  }
  const id = options.id ?? selectors.map((selector) => selector.id).join('>');
  return {
    id,
    kind: selectors.some((selector) => selector.kind === 'model') ? 'model' : selectors[0]!.kind,
    async select(request, candidates) {
      const ids = new Set(candidates.map((candidate) => candidate.id));
      for (const selector of selectors) {
        if (request.signal?.aborted) return null;
        let selection: DecisionSelection | null;
        try {
          selection = await selector.select(request, candidates);
        } catch (error) {
          options.onFallback?.(selector.id, 'error', error);
          continue;
        }
        if (selection === null) {
          options.onFallback?.(selector.id, 'null');
          continue;
        }
        if (!ids.has(selection.candidateId)) {
          options.onFallback?.(selector.id, 'invalid');
          continue;
        }
        return selection;
      }
      return null;
    },
  };
}

export interface DecideOptions<TAction = SubmittedAction> {
  /** Identity used to compare candidate actions with legalActions. */
  actionKey?: (action: TAction) => string;
}

/** A non-authoritative note of how a decision was made, for logs and tuning. Never part of state. */
export interface DecisionRecord {
  kind: string;
  subject: ControlSubject;
  tick: number;
  transitionRevision?: number;
  generatorId: string;
  selectorId: string;
  candidateIds: readonly string[];
  /** The generator's own first candidate. */
  ruleCandidateId: string;
  chosenCandidateId: string;
  fallback?: DecisionFallbackReason;
  guard?: DecisionGuard;
  usage?: ExperienceReasoningUsage;
}

export interface DecisionResult<TAction = SubmittedAction> {
  action: TAction;
  candidate: DecisionCandidate<TAction>;
  selection: DecisionSelection;
  candidates: readonly DecisionCandidate<TAction>[];
  /** Set when the selector gave no usable answer and the first candidate was used. */
  fallback?: { reason: DecisionFallbackReason; error?: unknown };
  record: DecisionRecord;
}

function defaultActionKey<TAction>(action: TAction): string {
  const value = action as unknown as SubmittedAction;
  if (value !== null && typeof value === 'object' && typeof value.id === 'string') {
    return agentActionKey(value);
  }
  return stableJson(action);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(',')}}`;
}

function assertRequest(request: DecisionRequest<unknown, unknown>): void {
  if (request === null || typeof request !== 'object') {
    throw new TypeError('decision request must be an object');
  }
  assertId(request.kind, 'decision kind');
  if (!Number.isSafeInteger(request.tick) || request.tick < 0) {
    throw new RangeError('decision tick must be a non-negative safe integer');
  }
  if (request.legalActions !== undefined && !Array.isArray(request.legalActions)) {
    throw new TypeError('decision legalActions must be an array when present');
  }
}

function checkCandidates<TAction>(
  candidates: readonly DecisionCandidate<TAction>[],
): void {
  if (!Array.isArray(candidates)) throw new TypeError('generator must return an array of candidates');
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (candidate === null || typeof candidate !== 'object') {
      throw new TypeError('decision candidate must be an object');
    }
    assertId(candidate.id, 'decision candidate id');
    if (seen.has(candidate.id)) throw new TypeError(`duplicate decision candidate id: ${candidate.id}`);
    seen.add(candidate.id);
    if (typeof candidate.summary !== 'string') {
      throw new TypeError(`decision candidate ${candidate.id} needs a summary`);
    }
  }
}

/**
 * Generate candidates, drop illegal ones, and let the selector pick.
 * Any selector failure falls back to the first legal candidate, so a decision
 * always exists when at least one legal candidate does. Returns null when there
 * is no legal candidate or the request was aborted.
 */
export async function decide<TObservation = unknown, TAction = SubmittedAction>(
  generator: CandidateGenerator<TObservation, TAction>,
  selector: CandidateSelector<TObservation, TAction>,
  request: DecisionRequest<TObservation, TAction>,
  options: DecideOptions<TAction> = {},
): Promise<DecisionResult<TAction> | null> {
  assertRequest(request as DecisionRequest<unknown, unknown>);
  const generated = await generator.generate(request);
  checkCandidates(generated);
  const key = options.actionKey ?? defaultActionKey;
  const legal = request.legalActions === undefined
    ? undefined
    : new Set(request.legalActions.map((action) => key(action)));
  const candidates = generated.filter((candidate) =>
    (legal === undefined || legal.has(key(candidate.action)))
    && (request.isLegal === undefined || request.isLegal(candidate.action)));
  const first = candidates[0];
  if (first === undefined || request.signal?.aborted) return null;

  let selection: DecisionSelection | null = null;
  let fallback: DecisionResult<TAction>['fallback'];
  try {
    selection = await selector.select(request, candidates);
    if (selection === null) fallback = { reason: 'null' };
    else if (!candidates.some((candidate) => candidate.id === selection!.candidateId)) {
      fallback = { reason: 'invalid' };
      selection = null;
    }
  } catch (error) {
    fallback = { reason: 'error', error };
  }
  if (request.signal?.aborted) return null;
  const chosenSelection: DecisionSelection = selection ?? { candidateId: first.id, selectorId: 'first' };
  const candidate = candidates.find((entry) => entry.id === chosenSelection.candidateId)!;
  return {
    action: candidate.action,
    candidate,
    selection: chosenSelection,
    candidates,
    ...(fallback === undefined ? {} : { fallback }),
    record: {
      kind: request.kind,
      subject: request.subject,
      tick: request.tick,
      ...(request.transitionRevision === undefined ? {} : { transitionRevision: request.transitionRevision }),
      generatorId: generator.id,
      selectorId: chosenSelection.selectorId,
      candidateIds: candidates.map((entry) => entry.id),
      ruleCandidateId: first.id,
      chosenCandidateId: candidate.id,
      ...(fallback === undefined ? {} : { fallback: fallback.reason }),
      ...(chosenSelection.guard === undefined ? {} : { guard: chosenSelection.guard }),
      ...(chosenSelection.usage === undefined ? {} : { usage: chosenSelection.usage }),
    },
  };
}

export interface DecisionPipelineOptions<TObservation> {
  /** Decision kind passed to the generator. Defaults to 'action'. */
  kind?: string | ((context: ControlContext<TObservation>) => string);
  onDecision?: (result: DecisionResult<SubmittedAction>) => void;
}

/** Bind a generator and selector to a seat or actor through the existing control registry. */
export function fromDecisionPipeline<TObservation>(
  id: string,
  generator: CandidateGenerator<TObservation, SubmittedAction>,
  selector: CandidateSelector<TObservation, SubmittedAction>,
  options: DecisionPipelineOptions<TObservation> = {},
): ControlSource<TObservation> {
  assertId(id, 'control source id');
  return {
    id,
    kind: 'decision-pipeline',
    async decide(context) {
      const kind = typeof options.kind === 'function' ? options.kind(context) : options.kind ?? 'action';
      const result = await decide(generator, selector, {
        subject: context.subject,
        kind,
        observation: context.observation,
        legalActions: context.legalActions,
        tick: context.tick,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      });
      if (result === null) return null;
      options.onDecision?.(result);
      return { action: result.action };
    },
  };
}

// ---- Model selector -------------------------------------------------------

/** A candidate as a model sees it, best first by the ranker. */
export interface ModelCandidateView<TAction = SubmittedAction> {
  /** 1-based position shown to the model. */
  number: number;
  candidate: DecisionCandidate<TAction>;
  /** Ranker score, when a ranker was given or the candidate carries one. */
  score?: number;
}

export interface ModelPromptInput<TObservation = unknown, TAction = SubmittedAction> {
  request: DecisionRequest<TObservation, TAction>;
  shown: readonly ModelCandidateView<TAction>[];
  weights?: Readonly<Record<string, number>>;
  direction: string;
}

export type ModelLinePolicy = 'none' | 'optional' | 'required';

export interface ModelSelectorOptions<TObservation = unknown, TAction = SubmittedAction> {
  id: string;
  /** Providers tried in order. The SDK never picks a provider the product did not list. */
  providers: readonly ExperienceReasoningProvider[];
  /** Product system prompt: rules, tone, persona instructions. */
  direction: string | ((request: DecisionRequest<TObservation, TAction>) => string);
  /** Overall budget for all attempts and providers. */
  timeoutMs: number;
  maxOutputTokens?: number;
  temperature?: number;
  line?: ModelLinePolicy | ((request: DecisionRequest<TObservation, TAction>) => ModelLinePolicy);
  maxLineLength?: number;
  /** Attempts per provider when the model answers with nothing at all. Default 2. */
  emptyAttempts?: number;
  /** Skip the model entirely (returns null) when this answers false. */
  shouldAsk?: (
    request: DecisionRequest<TObservation, TAction>,
    candidates: readonly DecisionCandidate<TAction>[],
  ) => boolean;
  /** Orders the candidates and supplies the scores the model sees. */
  ranker?: RankingSelector<TObservation, TAction>;
  /** Optional guard: show only the ranker's top N. Off by default. */
  topN?: number;
  /** Optional guard: if the pick scores more than this below the best, use the best instead. Off by default. */
  maxScoreGap?: number;
  /** Replace the default prompt. */
  formatPrompt?: (input: ModelPromptInput<TObservation, TAction>) => readonly ExperienceReasoningMessage[];
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function formatEstimates(estimates: Readonly<Record<string, number>> | undefined): string {
  if (estimates === undefined) return '';
  return Object.entries(estimates)
    .filter(([, value]) => Number.isFinite(value))
    .map(([metric, value]) => `${metric} ${value > 0 ? '+' : ''}${formatNumber(value)}`)
    .join(', ');
}

/** Default prompt: each candidate with its steps, per-metric estimates, and score. */
export function defaultModelPrompt<TObservation, TAction>(
  input: ModelPromptInput<TObservation, TAction>,
): ExperienceReasoningMessage[] {
  const { request, shown, weights } = input;
  const lines: string[] = [];
  if (request.talk !== undefined) {
    lines.push(`You are ${request.talk.persona ?? request.talk.speaker}`);
    if (request.talk.table) lines.push('', request.talk.table);
    if (request.talk.lockedIn !== undefined) {
      lines.push('', request.talk.lockedIn.length > 0
        ? `Already locked in: ${request.talk.lockedIn.join(', ')}.`
        : 'Nobody has locked a plan in yet.');
    }
    const said = request.talk.transcript === undefined ? '' : formatTranscript(request.talk.transcript);
    if (said) lines.push('', said);
    if (request.talk.spoke) lines.push('', `Your earlier line: "${request.talk.spoke}"`);
  }
  if (weights !== undefined && Object.keys(weights).length > 0) {
    lines.push('', `Rule score = weighted sum of metrics. Weights: ${formatEstimates(weights)}.`);
  }
  lines.push('', request.ask ?? 'Choose one option.');
  for (const view of shown) {
    const head = `${view.number}. ${view.candidate.summary}`
      + (view.score === undefined ? '' : ` [rule score ${formatNumber(view.score)}]`);
    lines.push(head);
    const metrics = formatEstimates(view.candidate.estimates);
    if (metrics) lines.push(`   metrics: ${metrics}`);
    for (const step of view.candidate.steps ?? []) {
      const stepMetrics = formatEstimates(step.estimates);
      lines.push(`   - ${step.label}: ${step.detail}${stepMetrics ? ` (${stepMetrics})` : ''}`);
    }
  }
  lines.push('', 'Answer with JSON only: {"pick": <option number>, "line": "<what you say, or empty>"}');
  return [
    { role: 'system', content: input.direction },
    { role: 'user', content: lines.join('\n').trim() },
  ];
}

export interface ParsedModelPick {
  /** 0-based index into the shown list. */
  index: number;
  line: string;
}

/**
 * Read {"pick": n, "line": "..."} from model text. n is 1-based. The line is
 * whitespace-collapsed; an over-long line or a missing required line is rejected.
 */
export function parseModelPick(
  text: string,
  count: number,
  options: { line?: ModelLinePolicy; maxLineLength?: number } = {},
): ParsedModelPick | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (match === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const { pick, line } = parsed as { pick?: unknown; line?: unknown };
  if (typeof pick !== 'number' || !Number.isInteger(pick) || pick < 1 || pick > count) return null;
  const policy = options.line ?? 'optional';
  if (policy === 'none') return { index: pick - 1, line: '' };
  if (typeof line !== 'string') return policy === 'required' ? null : { index: pick - 1, line: '' };
  const said = line.replace(/\s+/g, ' ').trim();
  if (said.length > (options.maxLineLength ?? 160)) return null;
  if (!said && policy === 'required') return null;
  return { index: pick - 1, line: said };
}

function linkedTimeout(signal: AbortSignal | undefined, ms: number): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('model selector timed out')), Math.max(0, ms));
  const forward = () => controller.abort(signal?.reason);
  if (signal?.aborted) forward();
  else signal?.addEventListener('abort', forward, { once: true });
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forward);
    },
  };
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', stop); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', stop); reject(error); },
    );
  });
}

async function collectText(
  provider: ExperienceReasoningProvider,
  messages: readonly ExperienceReasoningMessage[],
  maxOutputTokens: number,
  temperature: number | undefined,
  signal: AbortSignal,
): Promise<{ text: string; usage?: ExperienceReasoningUsage }> {
  let text = '';
  let usage: ExperienceReasoningUsage | undefined;
  const run = async () => {
    for await (const event of provider.generate({
      messages,
      maxOutputTokens,
      ...(temperature === undefined ? {} : { temperature }),
      response: { kind: 'json' },
    }, signal)) {
      if (event.type === 'text_delta') text += event.delta;
      else if (event.type === 'completed' && event.usage !== undefined) usage = event.usage;
    }
  };
  await abortable(run(), signal);
  return usage === undefined ? { text } : { text, usage };
}

function addUsage(
  total: ExperienceReasoningUsage | undefined,
  next: ExperienceReasoningUsage | undefined,
): ExperienceReasoningUsage | undefined {
  if (next === undefined) return total;
  if (total === undefined) return { ...next };
  const sum = (left?: number, right?: number) =>
    left === undefined && right === undefined ? undefined : (left ?? 0) + (right ?? 0);
  const inputTokens = sum(total.inputTokens, next.inputTokens);
  const outputTokens = sum(total.outputTokens, next.outputTokens);
  const costUsd = sum(total.costUsd, next.costUsd);
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}

/**
 * A selector that asks a reasoning model to pick among the candidates. The
 * model sees each candidate's steps, per-metric estimates, and rule score,
 * and may choose against the rule ranking. It can never name an action
 * outside the list. Returns null on timeout, error, or an unusable answer.
 */
export function modelSelector<TObservation = unknown, TAction = SubmittedAction>(
  options: ModelSelectorOptions<TObservation, TAction>,
): CandidateSelector<TObservation, TAction> {
  assertId(options.id, 'selector id');
  if (!Array.isArray(options.providers) || options.providers.length === 0) {
    throw new TypeError('model selector needs at least one reasoning provider');
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new RangeError('model selector timeoutMs must be positive');
  }
  if (options.topN !== undefined && (!Number.isSafeInteger(options.topN) || options.topN < 1)) {
    throw new RangeError('model selector topN must be a positive integer');
  }
  if (options.maxScoreGap !== undefined && (!Number.isFinite(options.maxScoreGap) || options.maxScoreGap < 0)) {
    throw new RangeError('model selector maxScoreGap must be a non-negative number');
  }
  const attempts = options.emptyAttempts ?? 2;
  return {
    id: options.id,
    kind: 'model',
    async select(request, candidates) {
      if (candidates.length === 0) return null;
      if (options.shouldAsk !== undefined && !options.shouldAsk(request, candidates)) return null;
      const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
      const ranked = options.ranker?.rank(request, candidates)
        ?? candidates.map((candidate) => ({
          candidateId: candidate.id,
          score: candidate.score ?? Number.NaN,
        }));
      const limited = options.topN === undefined ? ranked : ranked.slice(0, options.topN);
      const shown: ModelCandidateView<TAction>[] = limited.flatMap((entry, index) => {
        const candidate = byId.get(entry.candidateId);
        if (candidate === undefined) return [];
        return [{
          number: index + 1,
          candidate,
          ...(Number.isFinite(entry.score) ? { score: entry.score } : {}),
        }];
      });
      if (shown.length === 0) return null;
      const direction = typeof options.direction === 'function'
        ? options.direction(request)
        : options.direction;
      const messages = (options.formatPrompt ?? defaultModelPrompt)({
        request,
        shown,
        ...(options.ranker?.weights === undefined ? {} : { weights: options.ranker.weights }),
        direction,
      });
      const linePolicy = typeof options.line === 'function' ? options.line(request) : options.line ?? 'optional';
      const deadline = linkedTimeout(request.signal, options.timeoutMs);
      let usage: ExperienceReasoningUsage | undefined;
      try {
        for (const provider of options.providers) {
          let answered = false;
          for (let attempt = 0; attempt < attempts && !answered; attempt++) {
            if (deadline.signal.aborted) return null;
            let reply: { text: string; usage?: ExperienceReasoningUsage };
            try {
              reply = await collectText(
                provider,
                messages,
                options.maxOutputTokens ?? 120,
                options.temperature,
                deadline.signal,
              );
            } catch {
              if (deadline.signal.aborted) return null;
              break; // provider failed: try the next provider
            }
            usage = addUsage(usage, reply.usage);
            if (!reply.text.trim()) continue; // an empty answer is asked once more
            answered = true;
            const parsed = parseModelPick(reply.text, shown.length, {
              line: linePolicy,
              ...(options.maxLineLength === undefined ? {} : { maxLineLength: options.maxLineLength }),
            });
            if (parsed === null) return null;
            const picked = shown[parsed.index]!;
            const best = shown[0]!;
            if (options.maxScoreGap !== undefined
              && picked.score !== undefined
              && best.score !== undefined
              && best.score - picked.score > options.maxScoreGap) {
              return {
                candidateId: best.candidate.id,
                selectorId: options.id,
                guard: 'score-gap',
                ...(usage === undefined ? {} : { usage }),
              };
            }
            return {
              candidateId: picked.candidate.id,
              selectorId: options.id,
              ...(parsed.line ? { line: parsed.line } : {}),
              ...(usage === undefined ? {} : { usage }),
            };
          }
        }
        return null;
      } finally {
        deadline.dispose();
      }
    },
  };
}

/*
 * Teammate support.
 *
 * Some plans only work if a teammate makes something true first: a slow
 * actor that acts after a target moves can either ask teammates to hold the
 * target in place, or plan for where the target will be. The asking seat tags
 * its candidates with the support they assume; teammates answer from their own
 * candidates; a support selector then picks among the asker's candidates by
 * what was promised. The product decides when to ask and how the question is
 * shown at the table.
 */

/** A seat asks its teammates to make something true before it acts. */
export interface SupportRequest {
  /** Unique within the match, for example `<seat>:<round>:<need>`. */
  id: string;
  from: ControlSubject;
  /** Product-defined condition, for example 'hold-target'. */
  need: string;
  /** What the support is about, for example a target id. */
  target?: string;
  /** The question in plain words, for chat and model prompts. */
  ask?: string;
}

export type SupportAnswer = 'promised' | 'refused';

/** One teammate's answer. */
export interface SupportReply {
  requestId: string;
  by: ControlSubject;
  answer: SupportAnswer;
  /** The teammate candidate that provides the support, when promised by rule code. */
  candidateId?: string;
  /** An optional line to say at the table. */
  line?: string;
}

export type SupportStatus = 'promised' | 'refused' | 'unknown';

/** What the asking seat knows when it decides. */
export interface SupportOutcome {
  requestId: string;
  need: string;
  status: SupportStatus;
  /** Teammates that promised, in reply order. */
  promisedBy: readonly ControlSubject[];
  /** Teammates that have not answered. */
  waitingFor: readonly ControlSubject[];
  replies: readonly SupportReply[];
}

/** Tag on a candidate that only works if `need` is provided by a teammate. */
export const assumesSupportTag = (need: string): string => `assumes:${need}`;
/** Tag on a teammate candidate that provides `need`. */
export const providesSupportTag = (need: string): string => `provides:${need}`;

export interface AnswerSupportOptions<TAction = SubmittedAction> {
  /** Candidate the teammate would play anyway. Defaults to its first candidate. */
  preferredId?: string;
  /**
   * How much generator score the teammate gives up to help. 0 (the default)
   * promises only when its preferred candidate already provides the need.
   */
  maxScoreLoss?: number;
  /** Product check that a candidate provides the need. Defaults to the `provides:<need>` tag. */
  provides?: (candidate: DecisionCandidate<TAction>, request: SupportRequest) => boolean;
  line?: (answer: SupportAnswer, candidate?: DecisionCandidate<TAction>) => string | undefined;
}

/**
 * Rule answer for an AI teammate, computed from its own candidates. When it
 * promises with a candidate other than its preferred one, it should play that
 * candidate: `candidateId` names it.
 */
export function answerSupportRequest<TAction = SubmittedAction>(
  request: SupportRequest,
  teammate: ControlSubject,
  candidates: readonly DecisionCandidate<TAction>[],
  options: AnswerSupportOptions<TAction> = {},
): SupportReply {
  assertId(request.id, 'support request id');
  assertId(request.need, 'support need');
  const maxLoss = options.maxScoreLoss ?? 0;
  if (!Number.isFinite(maxLoss) || maxLoss < 0) {
    throw new RangeError('maxScoreLoss must be a non-negative finite number');
  }
  const provides = options.provides
    ?? ((candidate: DecisionCandidate<TAction>) => candidate.tags?.includes(providesSupportTag(request.need)) ?? false);
  const preferred = (options.preferredId === undefined
    ? candidates[0]
    : candidates.find((candidate) => candidate.id === options.preferredId)) ?? candidates[0];
  let chosen: DecisionCandidate<TAction> | undefined;
  if (preferred !== undefined && provides(preferred, request)) {
    chosen = preferred;
  } else if (preferred !== undefined && maxLoss > 0) {
    const floor = finiteOr(preferred.score, 0) - maxLoss;
    chosen = candidates
      .filter((candidate) => provides(candidate, request) && finiteOr(candidate.score, Number.NEGATIVE_INFINITY) >= floor)
      .sort((left, right) => finiteOr(right.score, 0) - finiteOr(left.score, 0))[0];
  }
  const answer: SupportAnswer = chosen === undefined ? 'refused' : 'promised';
  const line = options.line?.(answer, chosen);
  return {
    requestId: request.id,
    by: teammate,
    answer,
    ...(chosen === undefined ? {} : { candidateId: chosen.id }),
    ...(line === undefined ? {} : { line }),
  };
}

/**
 * Combine teammates' replies. Promised as soon as one teammate promises;
 * refused once every asked teammate refused; otherwise unknown. Replies from
 * seats that were not asked, or for another request, are ignored, and a
 * teammate's latest reply replaces its earlier one.
 */
export function collectSupport(
  request: SupportRequest,
  teammates: readonly ControlSubject[],
  replies: readonly SupportReply[],
): SupportOutcome {
  const asked = new Map(teammates.map((teammate) => [controlSubjectKey(teammate), teammate]));
  const latest = new Map<string, SupportReply>();
  for (const reply of replies) {
    if (reply.requestId !== request.id) continue;
    const key = controlSubjectKey(reply.by);
    if (!asked.has(key)) continue;
    latest.delete(key);
    latest.set(key, reply);
  }
  const answered = [...latest.values()];
  const promisedBy = answered.filter((reply) => reply.answer === 'promised').map((reply) => reply.by);
  const waitingFor = [...asked.entries()].filter(([key]) => !latest.has(key)).map(([, subject]) => subject);
  const status: SupportStatus = promisedBy.length > 0
    ? 'promised'
    : asked.size > 0 && waitingFor.length === 0 ? 'refused' : 'unknown';
  return { requestId: request.id, need: request.need, status, promisedBy, waitingFor, replies: answered };
}

export interface SupportSelectorOptions<TObservation = unknown, TAction = SubmittedAction> {
  id?: string;
  need: string;
  /** The support outcome for this decision, for example read from the observation. */
  support: (request: DecisionRequest<TObservation, TAction>) => SupportOutcome | SupportStatus | undefined;
  /** Orders candidates inside the allowed set. Defaults to `highestScore()`. */
  ranker?: RankingSelector<TObservation, TAction>;
  /** Candidate assumes the need. Defaults to the `assumes:<need>` tag. */
  assumes?: (candidate: DecisionCandidate<TAction>) => boolean;
}

/**
 * Pick by promised support. When support is promised, the best candidate that
 * assumes it wins (or the best overall if none assumes it). When it is refused
 * or unknown, candidates that assume it are set aside, so an unanswered
 * question is treated as no support. If every candidate assumes it, the best
 * of them is still returned so the seat always acts.
 */
export function supportSelector<TObservation = unknown, TAction = SubmittedAction>(
  options: SupportSelectorOptions<TObservation, TAction>,
): RankingSelector<TObservation, TAction> {
  assertId(options.need, 'support need');
  const id = options.id ?? `support:${options.need}`;
  const ranker = options.ranker ?? highestScore<TObservation, TAction>();
  const tag = assumesSupportTag(options.need);
  const assumes = options.assumes ?? ((candidate: DecisionCandidate<TAction>) => candidate.tags?.includes(tag) ?? false);
  const statusOf = (request: DecisionRequest<TObservation, TAction>): SupportStatus => {
    const outcome = options.support(request);
    if (outcome === undefined) return 'unknown';
    return typeof outcome === 'string' ? outcome : outcome.status;
  };
  return ranking(id, (request, candidates) => {
    const promised = statusOf(request) === 'promised';
    const [inside, outside] = [
      candidates.filter((candidate) => assumes(candidate) === promised),
      candidates.filter((candidate) => assumes(candidate) !== promised),
    ];
    const first = inside.length > 0 ? inside : outside;
    const rest = inside.length > 0 ? outside : [];
    // Allowed candidates come first in the ranker's order; the rest follow, also ranked.
    return [...ranker.rank(request, first), ...ranker.rank(request, rest)];
  }, ranker.weights);
}

/** One plain sentence about the support outcome, for chat or a model prompt. */
export function describeSupport(
  outcome: SupportOutcome,
  name: (subject: ControlSubject) => string = (subject) => (subject.kind === 'seat' ? subject.seat : subject.actorId),
): string {
  const names = (subjects: readonly ControlSubject[]) => subjects.map(name).join(', ');
  if (outcome.status === 'promised') return `${names(outcome.promisedBy)} promised: ${outcome.need}.`;
  if (outcome.status === 'refused') return `No teammate can provide ${outcome.need}.`;
  return outcome.waitingFor.length > 0
    ? `No promise of ${outcome.need} yet; waiting for ${names(outcome.waitingFor)}.`
    : `No promise of ${outcome.need}.`;
}

/*
 * Scenario scoring.
 *
 * When the subject cannot know which of a few futures will happen (a target
 * stays or moves, a teammate helps or not), it can score each plan in every
 * scenario and play the plan with the best weighted total. The product supplies
 * the scenarios, the plans worth comparing, and the scorer; the SDK does the
 * bookkeeping so the result can feed the same selectors as any other candidate.
 */

/** One possible future, weighted by how much it should count. */
export interface DecisionScenario<TContext = unknown> {
  id: string;
  /** Non-negative. Weights are normalized by their sum. */
  weight: number;
  /** Product data the scorer needs, for example the board in that future. */
  context: TContext;
}

/** A plan's result in one scenario. `complete: false` means only part of it could be played there. */
export interface ScenarioScore {
  score: number;
  complete?: boolean;
}

export interface ScenarioPlanScore<TPlan> {
  key: string;
  plan: TPlan;
  /** Weighted mean of the scenario scores. */
  total: number;
  byScenario: Readonly<Record<string, ScenarioScore>>;
  /** Scenarios whose own shortlist proposed this plan. */
  proposedBy: readonly string[];
}

export interface ScoreAcrossScenariosOptions<TPlan, TContext = unknown> {
  scenarios: readonly DecisionScenario<TContext>[];
  /** Plans worth comparing in one scenario, best first. Their union is scored everywhere. */
  shortlist(scenario: DecisionScenario<TContext>): readonly TPlan[];
  /** Most plans taken from each scenario's shortlist. Defaults to all. */
  shortlistSize?: number;
  /** Identifies the same plan across scenarios. */
  key(plan: TPlan): string;
  /** The plan's result in a scenario, or undefined when it cannot be scored there. */
  score(plan: TPlan, scenario: DecisionScenario<TContext>): number | ScenarioScore | undefined;
  /** A plan without a score in some scenario is dropped (default) or counted as zero there. */
  missing?: 'drop' | 'zero';
}

/** Weighted metric id for one scenario, shared with `estimates` and `weightedEstimates`. */
export const scenarioMetric = (scenarioId: string): string => `scenario:${scenarioId}`;

/**
 * Score every shortlisted plan in every scenario. Returns plans best first by
 * weighted total; ties keep the order in which plans were first proposed.
 */
export function scoreAcrossScenarios<TPlan, TContext = unknown>(
  options: ScoreAcrossScenariosOptions<TPlan, TContext>,
): ScenarioPlanScore<TPlan>[] {
  const { scenarios } = options;
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    throw new TypeError('scoreAcrossScenarios needs at least one scenario');
  }
  const ids = new Set<string>();
  let weightSum = 0;
  for (const scenario of scenarios) {
    assertId(scenario.id, 'scenario id');
    if (ids.has(scenario.id)) throw new TypeError(`scenario id ${scenario.id} is repeated`);
    ids.add(scenario.id);
    if (typeof scenario.weight !== 'number' || !Number.isFinite(scenario.weight) || scenario.weight < 0) {
      throw new RangeError(`weight for scenario ${scenario.id} must be a non-negative finite number`);
    }
    weightSum += scenario.weight;
  }
  if (weightSum <= 0) throw new RangeError('scenario weights must not all be zero');
  const size = options.shortlistSize ?? Number.POSITIVE_INFINITY;
  if (!(size >= 1)) throw new RangeError('shortlistSize must be at least 1');

  const plans = new Map<string, { plan: TPlan; proposedBy: string[] }>();
  for (const scenario of scenarios) {
    let taken = 0;
    for (const plan of options.shortlist(scenario)) {
      if (taken >= size) break;
      const key = options.key(plan);
      const known = plans.get(key);
      if (known === undefined) {
        plans.set(key, { plan, proposedBy: [scenario.id] });
        taken += 1;
      } else if (!known.proposedBy.includes(scenario.id)) {
        known.proposedBy.push(scenario.id);
        taken += 1;
      }
    }
  }

  const scored: (ScenarioPlanScore<TPlan> & { index: number })[] = [];
  let index = 0;
  for (const [key, { plan, proposedBy }] of plans) {
    const byScenario: Record<string, ScenarioScore> = {};
    let total = 0;
    let dropped = false;
    for (const scenario of scenarios) {
      const raw = options.score(plan, scenario);
      let result: ScenarioScore | undefined;
      if (typeof raw === 'number') result = { score: raw };
      else if (raw !== undefined) result = { score: raw.score, ...(raw.complete === undefined ? {} : { complete: raw.complete }) };
      if (result !== undefined && !Number.isFinite(result.score)) {
        throw new TypeError(`score for plan ${key} in scenario ${scenario.id} must be finite`);
      }
      if (result === undefined) {
        if (options.missing !== 'zero') { dropped = true; break; }
        result = { score: 0, complete: false };
      }
      byScenario[scenario.id] = result;
      total += (scenario.weight / weightSum) * result.score;
    }
    if (!dropped) scored.push({ key, plan, total, byScenario, proposedBy, index: index++ });
  }
  return scored
    .sort((left, right) => right.total - left.total || left.index - right.index)
    .map(({ index: _index, ...entry }) => entry);
}

/**
 * Turn scenario scores into decision candidates: `score` is the weighted total
 * and each scenario's score is an estimate under `scenarioMetric(id)`, so the
 * usual selectors, guards and model prompts apply.
 */
export function scenarioCandidates<TPlan, TAction = SubmittedAction>(
  scored: readonly ScenarioPlanScore<TPlan>[],
  describe: (entry: ScenarioPlanScore<TPlan>) => Omit<DecisionCandidate<TAction>, 'id' | 'score'> & { id?: string },
): DecisionCandidate<TAction>[] {
  return scored.map((entry) => {
    const described = describe(entry);
    const estimates: Record<string, number> = { ...(described.estimates ?? {}) };
    for (const [scenarioId, result] of Object.entries(entry.byScenario)) {
      estimates[scenarioMetric(scenarioId)] = result.score;
    }
    return { ...described, id: described.id ?? entry.key, score: entry.total, estimates };
  });
}

/*
 * Teammate chat.
 *
 * AI teammates can talk plans over before they act: each one picks one of its
 * own rule-generated candidates through the model selector and says a short
 * line. When someone speaks after a teammate has already spoken, that teammate
 * may choose again; it should answer what was said rather than repeat itself,
 * and it may stay silent. Teammates whose plans are already locked in can still
 * answer in words. The product owns the voices, the prompt wording, the model,
 * and when anyone is asked; the SDK keeps the transcript, the repeat rule, and
 * the parsing.
 */

/** One line said in a conversation, in the order it was said. */
export interface ChatLine {
  /** Display name of whoever said it. */
  speaker: string;
  line: string;
  /** Product-defined round or exchange, for example a turn number. */
  round?: string | number;
}

export interface FormatTranscriptOptions {
  /** Most lines shown; the latest are kept. Default 40. */
  limit?: number;
  /** Heading printed when the round changes. Defaults to `— Round <n> —`. */
  heading?: (round: string | number) => string;
}

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

function defaultRoundHeading(round: string | number): string {
  return typeof round === 'number' ? `— Round ${round} —` : `— ${round} —`;
}

/**
 * Plain-text transcript: `speaker: line`, oldest first, with a heading each
 * time the round changes. Empty lines are skipped and rounds without lines get
 * no heading. Returns '' when nothing was said.
 */
export function formatTranscript(lines: readonly ChatLine[], options: FormatTranscriptOptions = {}): string {
  const limit = options.limit ?? 40;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('transcript limit must be a positive integer');
  const heading = options.heading ?? defaultRoundHeading;
  const said = lines
    .map((entry) => ({ ...entry, line: collapse(entry.line) }))
    .filter((entry) => entry.line.length > 0)
    .slice(-limit);
  const out: string[] = [];
  let current: string | number | undefined;
  for (const entry of said) {
    if (entry.round !== undefined && entry.round !== current) out.push(heading(entry.round));
    current = entry.round;
    out.push(`${entry.speaker}: ${entry.line}`);
  }
  return out.join('\n');
}

/** The latest non-empty line by `speaker`, only within `round` when given. */
export function lastLineBy(
  lines: readonly ChatLine[],
  speaker: string,
  round?: string | number,
): string | undefined {
  for (let index = lines.length - 1; index >= 0; index--) {
    const entry = lines[index]!;
    if (entry.speaker !== speaker || (round !== undefined && entry.round !== round)) continue;
    const said = collapse(entry.line);
    if (said) return said;
  }
  return undefined;
}

const chatWords = (text: string): string[] =>
  text.toLowerCase().match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];

/**
 * Whether `line` mostly says again what `earlier` said: at least `threshold`
 * (default 0.6) of its words already appear in the earlier line.
 */
export function repeatsLine(line: string, earlier: string | undefined, threshold = 0.6): boolean {
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw new RangeError('repeat threshold must be in (0, 1]');
  }
  if (earlier === undefined) return false;
  const before = new Set(chatWords(earlier));
  const now = chatWords(line);
  if (now.length === 0 || before.size === 0) return false;
  return now.filter((word) => before.has(word)).length / now.length >= threshold;
}

/** Added to the direction when a teammate chooses again after someone spoke. */
export const DEFAULT_REPLAN_RULE = 'You already spoke in this exchange (your earlier line is given) and are choosing '
  + 'again because someone spoke since. Answer what they said in a new line; never repeat or reword your earlier '
  + 'line. If you have nothing new to say, leave the line empty.';

export interface TeammateChatSelectorOptions<TObservation = unknown, TAction = SubmittedAction>
  extends Omit<ModelSelectorOptions<TObservation, TAction>, 'line'> {
  /** Line policy when the speaker has not spoken yet in this exchange. Default 'required'. */
  firstLine?: 'required' | 'optional';
  /** Appended to the direction when `talk.spoke` is set. Pass '' to append nothing. */
  replanRule?: string;
  /** See `repeatsLine`. A line that repeats `talk.spoke` is dropped and the pick kept. Default 0.6. */
  repeatThreshold?: number;
}

/**
 * A model selector for one teammate in a conversation. The first time the
 * speaker talks (no `talk.spoke`) a line is required by default; when it
 * chooses again after someone spoke, the line is optional, the re-plan rule is
 * added to the direction, and a line that repeats the earlier one is dropped
 * while the pick is kept. Like `modelSelector`, it returns null on any failure,
 * so `decide` falls back to the rule pick with no line.
 */
export function teammateChatSelector<TObservation = unknown, TAction = SubmittedAction>(
  options: TeammateChatSelectorOptions<TObservation, TAction>,
): CandidateSelector<TObservation, TAction> {
  const { firstLine, replanRule, repeatThreshold, ...rest } = options;
  const threshold = repeatThreshold ?? 0.6;
  repeatsLine('', undefined, threshold); // validates the threshold
  const rule = replanRule ?? DEFAULT_REPLAN_RULE;
  const inner = modelSelector<TObservation, TAction>({
    ...rest,
    direction: (request) => {
      const base = typeof options.direction === 'function' ? options.direction(request) : options.direction;
      return request.talk?.spoke && rule ? [base, rule].filter(Boolean).join('\n\n') : base;
    },
    line: (request) => (request.talk?.spoke ? 'optional' : firstLine ?? 'required'),
  });
  return {
    id: inner.id,
    kind: 'model',
    async select(request, candidates) {
      const selection = await inner.select(request, candidates);
      if (selection?.line === undefined || !repeatsLine(selection.line, request.talk?.spoke, threshold)) {
        return selection;
      }
      const { line: _repeated, ...quiet } = selection;
      return quiet;
    },
  };
}

/** Someone who may answer a line without choosing anything, for example a teammate already locked in. */
export interface ChatResponder {
  /** Id the model answers with. Unique within one request. */
  id: string;
  name: string;
  /** Persona, style, and what they know, as product text. */
  about?: string;
  /** What this responder already said in the current exchange. */
  spoke?: string;
}

export interface ChatReply {
  who: string;
  line: string;
}

export interface ChatRepliesRequest {
  /** Plain text of what is shown to everyone. */
  table?: string;
  transcript?: readonly ChatLine[];
  /** The line being answered. Without it a responder may make one remark. */
  said?: { speaker: string; line: string };
  responders: readonly ChatResponder[];
  signal?: AbortSignal;
}

export interface ChatRepliesPromptInput {
  request: ChatRepliesRequest;
  direction: string;
  maxReplies: number;
}

export interface ChatRepliesOptions {
  /** Providers tried in order. */
  providers: readonly ExperienceReasoningProvider[];
  /** Product system prompt: voices, tone, what responders may speak about. */
  direction: string | ((request: ChatRepliesRequest) => string);
  /** Overall budget for all attempts and providers. */
  timeoutMs: number;
  maxOutputTokens?: number;
  temperature?: number;
  /** Most replies kept. Default 2. */
  maxReplies?: number;
  /** Longer replies are dropped. Default 200 characters. */
  maxLineLength?: number;
  /** Attempts per provider when the model answers with nothing at all. Default 2. */
  emptyAttempts?: number;
  /** A reply that repeats its responder's `spoke` is dropped. Default 0.6; see `repeatsLine`. */
  repeatThreshold?: number;
  formatPrompt?: (input: ChatRepliesPromptInput) => readonly ExperienceReasoningMessage[];
}

export interface ChatRepliesResult {
  replies: readonly ChatReply[];
  usage?: ExperienceReasoningUsage;
  /** Set when the model gave no usable answer; replies is then empty. */
  fallback?: DecisionFallbackReason;
}

/** Default prompt for `askChatReplies`. */
export function defaultChatRepliesPrompt(input: ChatRepliesPromptInput): ExperienceReasoningMessage[] {
  const { request, maxReplies } = input;
  const lines: string[] = [];
  if (request.table) lines.push(request.table, '');
  const said = request.transcript === undefined ? '' : formatTranscript(request.transcript);
  if (said) lines.push(said, '');
  lines.push(request.said === undefined
    ? 'Nobody has asked anything; one responder may make one remark.'
    : `${request.said.speaker} just said: "${collapse(request.said.line)}"`);
  lines.push('', 'Responders:');
  for (const responder of request.responders) {
    const about = responder.about ? `: ${collapse(responder.about)}` : '';
    const spoke = responder.spoke ? ` Said already: "${collapse(responder.spoke)}"` : '';
    lines.push(`- id ${responder.id} (${responder.name})${about}${spoke}`);
  }
  lines.push('', `Answer with JSON only: {"replies": [{"who": "<responder id>", "line": "<what they say>"}]} `
    + `(at most ${maxReplies}; an empty list is fine).`);
  return [
    { role: 'system', content: input.direction },
    { role: 'user', content: lines.join('\n') },
  ];
}

/**
 * Read {"replies": [{"who": id, "line": "..."}]} from model text. Entries from
 * unknown or repeated responders, and empty or over-long lines, are skipped;
 * at most `maxReplies` are kept. Returns null when the text holds no such object.
 */
export function parseChatReplies(
  text: string,
  responderIds: readonly string[],
  options: { maxReplies?: number; maxLineLength?: number } = {},
): ChatReply[] | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (match === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const { replies } = parsed as { replies?: unknown };
  if (!Array.isArray(replies)) return null;
  const max = options.maxReplies ?? 2;
  const maxLength = options.maxLineLength ?? 200;
  const allowed = new Set(responderIds);
  const seen = new Set<string>();
  const out: ChatReply[] = [];
  for (const reply of replies) {
    if (out.length >= max) break;
    if (reply === null || typeof reply !== 'object') continue;
    const { who, line } = reply as { who?: unknown; line?: unknown };
    if (typeof who !== 'string' || !allowed.has(who) || seen.has(who) || typeof line !== 'string') continue;
    const said = collapse(line);
    if (!said || said.length > maxLength) continue;
    seen.add(who);
    out.push({ who, line: said });
  }
  return out;
}

/**
 * Ask a model which responders answer a line, and what they say. Never throws
 * for a model failure: on timeout, error, or an unusable answer it returns no
 * replies and says why in `fallback`.
 */
export async function askChatReplies(
  options: ChatRepliesOptions,
  request: ChatRepliesRequest,
): Promise<ChatRepliesResult> {
  if (!Array.isArray(options.providers) || options.providers.length === 0) {
    throw new TypeError('askChatReplies needs at least one reasoning provider');
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new RangeError('askChatReplies timeoutMs must be positive');
  }
  const maxReplies = options.maxReplies ?? 2;
  if (!Number.isSafeInteger(maxReplies) || maxReplies < 1) {
    throw new RangeError('askChatReplies maxReplies must be a positive integer');
  }
  const threshold = options.repeatThreshold ?? 0.6;
  repeatsLine('', undefined, threshold); // validates the threshold
  const ids = new Set<string>();
  for (const responder of request.responders) {
    assertId(responder.id, 'responder id');
    if (ids.has(responder.id)) throw new TypeError(`duplicate responder id: ${responder.id}`);
    ids.add(responder.id);
  }
  if (ids.size === 0 || request.signal?.aborted) return { replies: [] };
  const direction = typeof options.direction === 'function' ? options.direction(request) : options.direction;
  const messages = (options.formatPrompt ?? defaultChatRepliesPrompt)({ request, direction, maxReplies });
  const attempts = options.emptyAttempts ?? 2;
  const deadline = linkedTimeout(request.signal, options.timeoutMs);
  let usage: ExperienceReasoningUsage | undefined;
  let failed = false;
  const result = (replies: readonly ChatReply[], fallback?: DecisionFallbackReason): ChatRepliesResult => ({
    replies,
    ...(usage === undefined ? {} : { usage }),
    ...(fallback === undefined ? {} : { fallback }),
  });
  try {
    for (const provider of options.providers) {
      for (let attempt = 0; attempt < attempts; attempt++) {
        if (deadline.signal.aborted) return result([], 'error');
        let reply: { text: string; usage?: ExperienceReasoningUsage };
        try {
          reply = await collectText(provider, messages, options.maxOutputTokens ?? 200, options.temperature, deadline.signal);
        } catch {
          if (deadline.signal.aborted) return result([], 'error');
          failed = true;
          break; // provider failed: try the next provider
        }
        usage = addUsage(usage, reply.usage);
        if (!reply.text.trim()) continue;
        const parsed = parseChatReplies(reply.text, [...ids], {
          maxReplies,
          ...(options.maxLineLength === undefined ? {} : { maxLineLength: options.maxLineLength }),
        });
        if (parsed === null) return result([], 'invalid');
        const spoke = new Map(request.responders.map((responder) => [responder.id, responder.spoke]));
        return result(parsed.filter((entry) => !repeatsLine(entry.line, spoke.get(entry.who), threshold)));
      }
    }
    return result([], failed ? 'error' : 'null');
  } finally {
    deadline.dispose();
  }
}
