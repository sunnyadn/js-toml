import { Lexer } from 'chevrotain';
import { envs } from '../common/environment.js';
import { allTokens } from './tokens/index.js';

export const lexer = new Lexer(allTokens, {
  ensureOptimizations: true,
  // `load` rejects the document on the first lexing error, so recovery is wasted
  // work. It also retries every token at each skipped character, which takes
  // quadratic time on a rejected string full of escaped quotes.
  recoveryEnabled: false,
  skipValidations: !envs.isDebug(),
  traceInitPerf: envs.isDebug(),
});
