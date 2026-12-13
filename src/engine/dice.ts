export type DieValue = number | string;

export interface DieFace<T extends DieValue = DieValue> {
  /** Stable identity; faces may share the same value. */
  readonly id: string;
  readonly value: T;
}

export interface DieDefinition<T extends DieValue = DieValue> {
  /** Ordered, equally likely faces. Order is part of replay compatibility. */
  readonly faces: readonly DieFace<T>[];
}

export interface DieRollResult<T extends DieValue = DieValue> {
  readonly faceId: string;
  readonly faceIndex: number;
  readonly value: T;
}

export type StandardDieSides = 4 | 6 | 8 | 10 | 12 | 20;

function assertFaces(faces: readonly DieFace[]): void {
  if (!Array.isArray(faces) || faces.length === 0) {
    throw new TypeError('die faces must be a non-empty array');
  }
  const ids = new Set<string>();
  for (const face of faces) {
    if (!face || typeof face.id !== 'string' || face.id.length === 0) {
      throw new TypeError('die face ids must be non-empty strings');
    }
    if (ids.has(face.id)) throw new TypeError('die face ids must be unique');
    if (typeof face.value !== 'string'
      && (typeof face.value !== 'number' || !Number.isFinite(face.value))) {
      throw new TypeError('die face values must be strings or finite numbers');
    }
    ids.add(face.id);
  }
}

/** Validate and copy a JSON-compatible face list. Repeated values are allowed. */
export function defineDie<T extends readonly DieFace[]>(faces: T): DieDefinition<T[number]['value']> {
  assertFaces(faces);
  return Object.freeze({
    faces: Object.freeze(faces.map(({ id, value }) => Object.freeze({ id, value }))),
  });
}

/** Standard dice use the same face-list model, with values 1 through sides. */
export function standardDie(sides: StandardDieSides): DieDefinition<number> {
  if (![4, 6, 8, 10, 12, 20].includes(sides)) {
    throw new RangeError('standard die sides must be 4, 6, 8, 10, 12, or 20');
  }
  return defineDie(Array.from({ length: sides }, (_, index) => ({
    id: `face-${index + 1}`,
    value: index + 1,
  })));
}

/**
 * Select a face with exactly one caller-owned RNG draw in [0, 1).
 * Validate before drawing, so malformed definitions do not advance the stream.
 */
export function rollDie<T extends DieValue>(
  die: DieDefinition<T>,
  random: () => number,
): DieRollResult<T> {
  assertFaces(die?.faces);
  const sample = random();
  if (!Number.isFinite(sample) || sample < 0 || sample >= 1) {
    throw new RangeError('die random sample must be finite and in [0, 1)');
  }
  const faceIndex = Math.floor(sample * die.faces.length);
  const face = die.faces[faceIndex]!;
  return { faceId: face.id, faceIndex, value: face.value };
}
