import { DumpOptions } from './options.js';
import { generateBase } from './generator.js';
import { isPlainObject } from '../common/utils.js';
import { sanitize, SanitizedValue } from './sanitize.js';

export function dump(
  obj: Record<string, unknown>,
  options: DumpOptions = {}
): string {
  if (!isPlainObject(obj)) {
    throw new Error('dump requires a plain object (TOML table) as input');
  }
  try {
    const sanitized = sanitize(obj, options) as {
      [key: string]: SanitizedValue;
    };
    return generateBase(sanitized, options);
  } catch (error) {
    // Both passes recurse once per level of nesting. Report native stack
    // exhaustion as an ordinary dump error, as load() does for parsing.
    if (error instanceof RangeError && /call stack/i.test(error.message)) {
      throw new Error('Cannot dump: nesting is too deep');
    }
    throw error;
  }
}
