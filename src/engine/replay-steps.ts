/**
 * Replay steps: group the frames one action produces.
 *
 * One action often lands as several verified frames: a seat moves, attacks,
 * the attack hits and damage is dealt. A replay viewer usually wants to step
 * through actions rather than frames and to say who did what at each step.
 * {@link groupReplaySteps} merges consecutive frames into steps using rules the
 * product supplies: which event types are actions, who an action's actor is,
 * and how to name actors and describe actions. The SDK reads no event type of
 * its own.
 */

/** A frame of a replay or presentation stream: the events that produced it. */
export interface ReplayStepFrame<TEvent> {
  events: readonly TEvent[];
}

/** Product rules for {@link groupReplaySteps}. */
export interface ReplayStepOptions<TEvent> {
  /** Event types that are actions. Every other event is an effect of the current step. */
  actionTypes: Iterable<string>;
  /** An event's type. Defaults to its string `type` property. */
  typeOf?(event: TEvent): string;
  /** Who performed an action event, or undefined when nobody did. */
  actorOf(event: TEvent): string | undefined;
  /**
   * Which action an action event belongs to. Frames whose actions all belong
   * to actions already in the current step join it. Defaults to the actor, so
   * consecutive frames of one actor form one step; return a command or action
   * id to keep two actions of the same actor apart.
   */
  actionKeyOf?(event: TEvent): string;
  /** A display name for an actor. Defaults to the actor id. */
  nameOf?(actor: string): string;
  /** A short description of an action event. Defaults to its type. */
  describe?(event: TEvent): string;
  /** Builds a step's line from actor names and action descriptions. Defaults to `names · descriptions`. */
  formatLine?(names: readonly string[], descriptions: readonly string[]): string;
}

/** Consecutive frames that one action, or one set of simultaneous actions, produced. */
export interface ReplayStep<TEvent> {
  /** Index of the step's first frame. */
  firstFrame: number;
  /** Index of the step's last frame. */
  lastFrame: number;
  /** Action events of the step, in frame and event order. */
  actions: TEvent[];
  /** Distinct actors, in the order they first acted in the step. */
  actors: string[];
  /** Who does what, for example `North · move, attack`. Empty when the step has no action. */
  line: string;
}

const defaultTypeOf = (event: unknown): string => {
  const type = event !== null && typeof event === 'object' ? (event as { type?: unknown }).type : undefined;
  return typeof type === 'string' ? type : '';
};

const defaultFormat = (names: readonly string[], descriptions: readonly string[]): string =>
  [names.join(', '), descriptions.join(', ')].filter((part) => part !== '').join(' · ');

/**
 * Group frames into steps.
 *
 * A frame with no action events joins the current step, as an effect of it.
 * A frame whose action events all belong to actions already in the current
 * step joins it too. Any other frame with an action starts a new step. Frames
 * before the first action form a step of their own with no actors.
 *
 * Every frame belongs to exactly one step and steps keep frame order, so the
 * same frames and options always give the same steps.
 */
export function groupReplaySteps<TEvent>(
  frames: readonly ReplayStepFrame<TEvent>[],
  options: ReplayStepOptions<TEvent>,
): ReplayStep<TEvent>[] {
  const actionTypes = new Set(options.actionTypes);
  const typeOf = options.typeOf ?? defaultTypeOf;
  const keyOf = options.actionKeyOf ?? ((event: TEvent) => options.actorOf(event) ?? '');
  const nameOf = options.nameOf ?? ((actor: string) => actor);
  const describe = options.describe ?? typeOf;
  const format = options.formatLine ?? defaultFormat;

  const steps: { step: ReplayStep<TEvent>; keys: Set<string> }[] = [];
  frames.forEach((frame, index) => {
    const actions = frame.events.filter((event) => actionTypes.has(typeOf(event)));
    const current = steps[steps.length - 1];
    const joins = current !== undefined
      && (actions.length === 0 || (current.keys.size > 0 && actions.every((event) => current.keys.has(keyOf(event)))));
    if (current && joins) {
      current.step.lastFrame = index;
      current.step.actions.push(...actions);
      return;
    }
    steps.push({
      step: { firstFrame: index, lastFrame: index, actions: [...actions], actors: [], line: '' },
      keys: new Set(actions.map(keyOf)),
    });
  });

  return steps.map(({ step }) => {
    const actors: string[] = [];
    const descriptions: string[] = [];
    for (const event of step.actions) {
      const actor = options.actorOf(event);
      if (actor !== undefined && !actors.includes(actor)) actors.push(actor);
      const description = describe(event);
      if (description !== '' && descriptions[descriptions.length - 1] !== description) descriptions.push(description);
    }
    const line = step.actions.length === 0 ? '' : format(actors.map(nameOf), descriptions);
    return { ...step, actors, line };
  });
}

/** Indexes of the steps in which an actor acted, in order. */
export function replayStepsOf<TEvent>(steps: readonly ReplayStep<TEvent>[], actor: string): number[] {
  return steps.flatMap((step, index) => (step.actors.includes(actor) ? [index] : []));
}

/** Index of the step that contains a frame, or -1 when no step does. */
export function replayStepAtFrame<TEvent>(steps: readonly ReplayStep<TEvent>[], frame: number): number {
  let low = 0;
  let high = steps.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const step = steps[middle]!;
    if (frame < step.firstFrame) high = middle - 1;
    else if (frame > step.lastFrame) low = middle + 1;
    else return middle;
  }
  return -1;
}
