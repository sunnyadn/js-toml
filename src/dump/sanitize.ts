import { DumpOptions } from './options.js';
import { isPlainObject } from '../common/utils.js';

export type SanitizedValue =
  | string
  | number
  | bigint
  | boolean
  | Date
  | SanitizedValue[]
  | { [key: string]: SanitizedValue };

export function sanitize(
  value: unknown,
  options: DumpOptions,
  // Containers on the path from the root to `value`. Only ancestors count, so
  // the same object may still appear twice in different branches.
  ancestors: Set<object> = new Set()
): SanitizedValue | undefined {
  if (value === undefined || value === null) {
    if (options.ignoreUndefined) return undefined;
    throw new Error(`Cannot dump unsupported value type: ${value}`);
  }

  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    typeof value === 'boolean' ||
    value instanceof Date
  ) {
    return value;
  }

  if (Array.isArray(value)) {
    enter(value, ancestors);
    const result: SanitizedValue[] = [];
    for (const item of value) {
      const sanitized = sanitize(item, options, ancestors);
      if (sanitized !== undefined) result.push(sanitized);
    }
    ancestors.delete(value);
    return result;
  }

  if (isPlainObject(value)) {
    enter(value, ancestors);
    // A null prototype keeps keys such as `__proto__` as ordinary data.
    const result: { [key: string]: SanitizedValue } = Object.create(null);
    for (const [k, v] of Object.entries(value)) {
      const sanitized = sanitize(v, options, ancestors);
      if (sanitized !== undefined) result[k] = sanitized;
    }
    ancestors.delete(value);
    return result;
  }

  if (options.ignoreUndefined) return undefined;
  throw new Error(`Cannot dump unsupported type: ${typeof value}`);
}

function enter(container: object, ancestors: Set<object>): void {
  if (ancestors.has(container)) {
    throw new Error('Cannot dump a circular reference');
  }
  ancestors.add(container);
}
