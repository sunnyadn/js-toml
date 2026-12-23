import { describe, it, expect } from 'vitest';
import { load, SyntaxParseError } from '../src/index.js';

describe('Security', () => {
  describe('Radix-prefixed integer literal length cap', () => {
    // Each of these inputs would, on an unpatched build, run the hand-written
    // `parseBigInt` loop `O(n^2)` times.  With the 1000-digit cap they are
    // rejected at the interpreter callsite in microseconds.
    it('should reject 0x literals longer than 1000 hex digits', () => {
      const toml = `x = 0x${'f'.repeat(1001)}`;
      expect(() => load(toml)).toThrow(SyntaxParseError);
    });

    it('should reject 0o literals longer than 1000 octal digits', () => {
      const toml = `x = 0o${'7'.repeat(1001)}`;
      expect(() => load(toml)).toThrow(SyntaxParseError);
    });

    it('should reject 0b literals longer than 1000 binary digits', () => {
      const toml = `x = 0b${'1'.repeat(1001)}`;
      expect(() => load(toml)).toThrow(SyntaxParseError);
    });

    it('should accept 0x literals up to the 1000-digit cap', () => {
      const toml = `x = 0x${'1'.repeat(1000)}`;
      const result = load(toml) as { x: bigint };
      // 4 bits per hex digit, leading `1` so result has 1000*4 - 3 bits set
      expect(typeof result.x).toBe('bigint');
      expect(result.x.toString(16)).toBe('1'.repeat(1000));
    });

    it('should reject the literal in microseconds, not seconds', () => {
      const toml = `x = 0x${'f'.repeat(50_000)}`;
      const t0 = process.hrtime.bigint();
      expect(() => load(toml)).toThrow(SyntaxParseError);
      const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
      // Unpatched build needs ~200 ms here; the cap should make it < 50 ms
      // even on slow CI runners.
      expect(elapsedMs).toBeLessThan(500);
    });
  });

  describe('Decimal integer literal length cap', () => {
    // Sibling of the radix cap above. The asymmetry was the bug: the same
    // directory capped 0x/0o/0b and left plain decimals unbounded.
    it('should reject decimal literals longer than 1000 digits', () => {
      const toml = `x = ${'9'.repeat(1001)}`;
      expect(() => load(toml)).toThrow(SyntaxParseError);
    });

    it('should apply the cap to the digits, not the sign', () => {
      expect(() => load(`x = -${'9'.repeat(1001)}`)).toThrow(SyntaxParseError);
      expect(() => load(`x = +${'9'.repeat(1000)}`)).not.toThrow();
    });

    it('should not count underscores towards the cap', () => {
      // 1000 digits written with a separator after every digit
      const toml = `x = ${'9_'.repeat(999)}9`;
      const result = load(toml) as { x: bigint };
      expect(result.x.toString()).toBe('9'.repeat(1000));
    });

    it('should accept decimal literals up to the 1000-digit cap', () => {
      const result = load(`x = ${'9'.repeat(1000)}`) as { x: bigint };
      expect(typeof result.x).toBe('bigint');
      expect(result.x.toString()).toBe('9'.repeat(1000));
    });

    it('should leave ordinary integers on the safe-integer fast path', () => {
      expect(load('x = 0')).toEqual({ x: 0 });
      expect(load('x = -17')).toEqual({ x: -17 });
      expect(load('x = 9_223_372_036_854_775_807')).toEqual({
        x: 9223372036854775807n,
      });
    });
  });

  describe('Multi-line basic string escaped-newline ReDoS', () => {
    // The escaped-newline rule used to end in an ambiguous `(ws|newline)*`,
    // so an unterminated string backtracked exponentially: doubling every ~3
    // bytes, ~100 bytes hung for 9 s. Request-size limits did not help.
    const payload = (n: number) => `x = """${'\\\n '.repeat(n)}`;

    it('should fail fast on an unterminated escaped-newline run', () => {
      const t0 = process.hrtime.bigint();
      expect(() => load(payload(30))).toThrow();
      const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
      // Unpatched: ~9000 ms here, and every extra repetition doubles it.
      // Patched: ~1 ms. The threshold is loose enough for a slow CI runner.
      expect(elapsedMs).toBeLessThan(1000);
    }, 30_000);

    it('should stay linear as the run grows', () => {
      const t0 = process.hrtime.bigint();
      expect(() => load(payload(2000))).toThrow();
      const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
      expect(elapsedMs).toBeLessThan(1000);
    }, 30_000);

    it('should also fail fast in array and inline-table value positions', () => {
      const run = '\\\n '.repeat(28);
      const t0 = process.hrtime.bigint();
      expect(() => load(`x = ["""${run}`)).toThrow();
      expect(() => load(`x = { y = """${run}`)).toThrow();
      const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
      expect(elapsedMs).toBeLessThan(1000);
    });

    // The fix removes a redundant group, so the accepted language must be
    // unchanged. `unescapeString` does the trimming at interpretation time.
    it('should still trim whitespace and newlines after a line-ending backslash', () => {
      const toml = 'x = """the quick \\\n\n   brown fox"""';
      expect(load(toml)).toEqual({ x: 'the quick brown fox' });
    });

    it('should still trim a run of mixed spaces, tabs and newlines', () => {
      const toml = 'x = """a\\\n  \n \t \n b"""';
      expect(load(toml)).toEqual({ x: 'ab' });
    });

    it('should still preserve whitespace that is not preceded by a backslash', () => {
      const toml = 'x = """a  \n  b"""';
      expect(load(toml)).toEqual({ x: 'a  \n  b' });
    });
  });

  describe('Rejected string full of escaped quotes (GHSA-g647-w4f9-6gwh)', () => {
    // With lexer recovery on, the string token is tried again from every `"`
    // and scans to the end of the input each time: over 1 s at this size.
    const escapedQuotes = '\\"'.repeat(25_000);

    it.each([
      ['an unclosed basic string', '"', ''],
      ['an unclosed multi-line string', '"""', ''],
      ['a string that ends in an invalid escape', '"', '\\q"'],
    ])('should fail fast on %s', (_, open, end) => {
      const t0 = process.hrtime.bigint();
      expect(() => load(`x = ${open}${escapedQuotes}${end}`)).toThrow(
        SyntaxParseError
      );
      const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
      expect(elapsedMs).toBeLessThan(500);
    });

    it('should still accept the same string when it is closed', () => {
      expect(load(`x = "${escapedQuotes}"`)).toEqual({ x: '"'.repeat(25_000) });
    });
  });

  describe('Falsy-primitive duplicate-key bypass (GHSA-m34p-749j-x6m6)', () => {
    // A falsy-typed value (false, 0, 0.0, -0.0, nan, "") followed by a table,
    // dotted-key sub-table, or array-of-tables sharing the same name must be a
    // duplicate-key parse error, not a silent overwrite. The interpreter used
    // `if (object[key])` (truthy test) instead of `if (key in object)`.
    const falsyValues = [
      'false',
      '0',
      '0x0',
      '0o0',
      '0b0',
      '0.0',
      '-0.0',
      'nan',
      '""',
    ];

    it('should reject the advisory PoC (boolean false shadowed by a table)', () => {
      const toml = `isAdmin = false\n[isAdmin]\nforced = "yes"`;
      expect(() => load(toml)).toThrow(SyntaxParseError);
    });

    falsyValues.forEach((value) => {
      it(`should reject a [stdTable] redefining a key valued ${value}`, () => {
        expect(() => load(`k = ${value}\n[k]\nx = 1`)).toThrow(
          SyntaxParseError
        );
      });

      it(`should reject a dotted-key sub-table over a key valued ${value}`, () => {
        expect(() => load(`k = ${value}\nk.b = "x"`)).toThrow(SyntaxParseError);
      });

      it(`should reject an array-of-tables over a key valued ${value}`, () => {
        expect(() => load(`k = ${value}\n[[k]]\nb = 1`)).toThrow(
          SyntaxParseError
        );
      });
    });

    it('should still accept a single falsy primitive value', () => {
      expect(load('k = false')).toEqual({ k: false });
      expect(load('k = 0')).toEqual({ k: 0 });
      expect(load('k = ""')).toEqual({ k: '' });
    });

    it('should still accept a falsy value alongside an unrelated table', () => {
      const result = load(`flag = false\n[other]\nx = 1`);
      expect(result).toEqual({ flag: false, other: { x: 1 } });
    });
  });

  describe('Prototype Pollution Prevention', () => {
    it('should not allow __proto__ pollution', () => {
      const toml = `
[__proto__]
polluted = true
`;

      const result = load(toml);

      const testObj = {};
      expect('polluted' in testObj).toBe(false);
      expect('polluted' in Object.prototype).toBe(false);

      expect(result).toHaveProperty('__proto__');
      expect(result['__proto__']).toHaveProperty('polluted', true);
    });

    it('should not allow constructor pollution', () => {
      const toml = `
[constructor]
[constructor.prototype]
polluted = true
`;

      const result = load(toml);

      const testObj = {};
      expect('polluted' in testObj).toBe(false);
      expect('polluted' in Object.prototype).toBe(false);

      expect(result).toHaveProperty('constructor');
    });

    it('should reproduce the authentication bypass scenario', () => {
      const toml = `
[__proto__]
isAdmin = true
`;

      // Simulate the vulnerable authentication function
      const isAdmin = (user: Record<string, unknown>) => {
        return user.isAdmin === true;
      };

      // Parse the malicious TOML
      load(toml);

      // Create a user object that should not be admin
      const user = { username: 'foo' };

      // This should return false (user is not admin)
      // If prototype pollution occurred, this would return true
      expect(isAdmin(user)).toBe(false);
      expect('isAdmin' in user).toBe(false);
    });

    it('should handle dotted __proto__ keys safely', () => {
      const toml = `
[table.__proto__]
polluted = true
`;

      const result = load(toml);

      const testObj = {};
      expect('polluted' in testObj).toBe(false);
      expect('polluted' in Object.prototype).toBe(false);

      expect('table' in result).toBe(true);
      expect('__proto__' in result['table']).toBe(true);
    });

    it('should handle inline table __proto__ safely', () => {
      const toml = `
obj = { __proto__ = { polluted = true } }
`;

      const result = load(toml);

      const testObj = {};
      expect('polluted' in testObj).toBe(false);
      expect('polluted' in Object.prototype).toBe(false);

      expect(result).toHaveProperty('obj');
    });
  });

  it('should not allow pollution via array of tables syntax', () => {
    const toml = `
[[__proto__]]
polluted = true
`;
    const result = load(toml);

    expect('polluted' in Object.prototype).toBe(false);
    expect('polluted' in Array.prototype).toBe(false);

    expect(result).toHaveProperty('__proto__');
    expect(Array.isArray(result['__proto__'])).toBe(true);
    expect(result['__proto__'][0]).toEqual({ polluted: true });
  });

  it('should handle deeply nested __proto__ keys safely', () => {
    const toml = `
[a.b.__proto__.c]
polluted = true
`;
    const result = load(toml);

    const testObj = {};
    expect('polluted' in testObj).toBe(false);

    const resultObj = result as Record<
      string,
      Record<string, Record<string, Record<string, unknown>>>
    >;
    expect(resultObj.a.b['__proto__'].c).toEqual({ polluted: true });
  });

  it('should treat "prototype" as a regular key', () => {
    const toml = `
[prototype]
polluted = true
`;
    const result = load(toml);

    const testObj = {};
    expect('polluted' in testObj).toBe(false);

    expect(result).toHaveProperty('prototype');
    expect(result['prototype']).toEqual({ polluted: true });
  });

  describe('Recursion depth limit (GHSA-3g82-77xr-68x5)', () => {
    // Deeply nested input or a long dotted key must NOT drive recursion past the V8
    // call stack and surface a raw RangeError. It must be rejected as a
    // SyntaxParseError, preserving the documented error contract.

    const deepArray = (n: number) => 'x = ' + '['.repeat(n) + ']'.repeat(n);
    const deepInlineTable = (n: number) => {
      let v = '1';
      for (let i = 0; i < n; i++) v = `{ a = ${v} }`;
      return 'x = ' + v;
    };
    const deepDottedKey = (n: number) =>
      Array.from({ length: n }, (_, i) => 'a' + i).join('.') + ' = 1';

    it('should reject deeply nested arrays as SyntaxParseError, not RangeError', () => {
      expect(() => load(deepArray(1000))).toThrow(SyntaxParseError);
      expect(() => load(deepArray(1000))).not.toThrow(RangeError);
    });

    it('should reject deeply nested inline tables as SyntaxParseError, not RangeError', () => {
      expect(() => load(deepInlineTable(1000))).toThrow(SyntaxParseError);
      expect(() => load(deepInlineTable(1000))).not.toThrow(RangeError);
    });

    it('should reject deep dotted keys as SyntaxParseError, not RangeError', () => {
      expect(() => load(deepDottedKey(5000))).toThrow(SyntaxParseError);
      expect(() => load(deepDottedKey(5000))).not.toThrow(RangeError);
    });

    it('should accept documents within the default depth limit', () => {
      expect(load(deepArray(50))).toEqual({
        x: expect.anything(),
      });
      const dotted = load(deepDottedKey(50)) as Record<string, unknown>;
      expect(dotted).toHaveProperty('a0');
    });

    it('should accept depth that a raised maxDepth permits', () => {
      // depth 200 exceeds the default (100) but is allowed with maxDepth 500
      expect(() => load(deepArray(200))).toThrow(SyntaxParseError);
      expect(() => load(deepArray(200), { maxDepth: 500 })).not.toThrow();
      expect(() => load(deepDottedKey(200), { maxDepth: 500 })).not.toThrow();
    });

    it('should reject depth that a lowered maxDepth forbids', () => {
      // depth 30 is fine by default but rejected with maxDepth 10
      expect(() => load(deepArray(30))).not.toThrow();
      expect(() => load(deepArray(30), { maxDepth: 10 })).toThrow(
        SyntaxParseError
      );
    });

    it('should never leak a RangeError even when maxDepth exceeds native capacity', () => {
      // Pre-scan passes (depth 1000 < 5000) but the native stack overflows first;
      // the top-level backstop must still surface a SyntaxParseError.
      expect(() => load(deepInlineTable(1000), { maxDepth: 5000 })).toThrow(
        SyntaxParseError
      );
      expect(() => load(deepInlineTable(1000), { maxDepth: 5000 })).not.toThrow(
        RangeError
      );
    });
  });
});
