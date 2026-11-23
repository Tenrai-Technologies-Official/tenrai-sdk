import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

interface Matcher {
  globParts: string[][];
  set: unknown[][];
  match(path: string): boolean;
  matchOne(file: string[], pattern: unknown[], partial?: boolean): boolean;
}
interface MatcherModule {
  Minimatch: new (pattern: string, options?: {
    dot?: boolean; optimizationLevel?: number; braceExpandMax?: number;
  }) => Matcher;
}

const require = createRequire(import.meta.url);
const typeDocRequire = createRequire(require.resolve("typedoc/package.json"));
const commonPath = typeDocRequire.resolve("minimatch");
const common = typeDocRequire("minimatch") as MatcherModule;
const esm = await import(pathToFileURL(resolve(dirname(commonPath), "../esm/index.js")).href) as MatcherModule;

for (const [format, module] of [["commonjs", common], ["esm", esm]] as const) {
  test(`documentation ${format} glob expansion respects its configured cap`, () => {
    const pattern = "root/**/../a/b/**/../c/d/**/../e/f/**/../g/h/**/../i/j";
    for (const cap of [1, 2, 8, 16]) {
      const matcher = new module.Minimatch(pattern, { optimizationLevel: 2, braceExpandMax: cap });
      assert.ok(matcher.globParts.length <= cap, `expanded ${matcher.globParts.length} rows with cap ${cap}`);
    }
  });

  test(`documentation ${format} retains the partial traversal API used by TypeDoc`, () => {
    const matcher = new module.Minimatch("src/**/*.ts", { dot: true });
    const row = matcher.set[0];
    assert.ok(row);
    assert.equal(typeof matcher.matchOne, "function");
    assert.equal(matcher.matchOne(["src", "nested"], row, true), true);
    assert.equal(matcher.match("src/nested/example.ts"), true);
    assert.equal(matcher.match("src/nested/example.js"), false);
    assert.equal(matcher.match("other/example.ts"), false);
  });
}
