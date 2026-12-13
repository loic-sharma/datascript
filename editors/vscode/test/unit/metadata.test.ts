// Static validation of VS Code extension JSON metadata (snippets and language configurations).

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const extensionRoot = path.resolve(__dirname, '../../..');

function readJson(relativePath: string): unknown {
  const fullPath = path.join(extensionRoot, relativePath);
  const raw = fs.readFileSync(fullPath, 'utf8');
  return JSON.parse(raw) as unknown;
}

describe('static JSON metadata', () => {
  it('validates snippets/datascript.code-snippets syntax and required fields', () => {
    const parsed = readJson('snippets/datascript.code-snippets');
    assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
    const entries = Object.entries(parsed as Record<string, unknown>);
    assert.ok(entries.length > 0, 'snippets file has at least one snippet');

    for (const [name, value] of entries) {
      assert.ok(value && typeof value === 'object' && !Array.isArray(value), `${name} is an object`);
      const snippet = value as Record<string, unknown>;

      // prefix: non-empty string or non-empty array of non-empty strings
      const validPrefix =
        (typeof snippet.prefix === 'string' && snippet.prefix.length > 0) ||
        (Array.isArray(snippet.prefix) &&
          snippet.prefix.length > 0 &&
          snippet.prefix.every((p) => typeof p === 'string' && p.length > 0));
      assert.ok(validPrefix, `${name} has a valid prefix`);

      // body: non-empty string or non-empty array of strings
      const validBody =
        (typeof snippet.body === 'string' && snippet.body.length > 0) ||
        (Array.isArray(snippet.body) &&
          snippet.body.length > 0 &&
          snippet.body.every((line) => typeof line === 'string'));
      assert.ok(validBody, `${name} has a valid body`);

      // description: non-empty string
      assert.equal(typeof snippet.description, 'string', `${name} has a string description`);
      assert.ok((snippet.description as string).trim().length > 0, `${name} has non-empty description`);
    }
  });

  it('validates language-configuration.json syntax, fields, and regexes', () => {
    const config = readJson('language-configuration.json') as Record<string, unknown>;
    assert.ok(config && typeof config === 'object' && !Array.isArray(config));

    const comments = config.comments as Record<string, unknown>;
    assert.equal(comments?.lineComment, '//');
    assert.deepEqual(comments?.blockComment, ['/*', '*/']);

    assert.ok(Array.isArray(config.brackets) && config.brackets.length > 0);
    for (const pair of config.brackets as unknown[]) {
      assert.ok(
        Array.isArray(pair) &&
          pair.length === 2 &&
          typeof pair[0] === 'string' &&
          typeof pair[1] === 'string',
        `invalid bracket pair: ${JSON.stringify(pair)}`,
      );
    }

    assert.ok(Array.isArray(config.autoClosingPairs) && config.autoClosingPairs.length > 0);
    for (const pair of config.autoClosingPairs as unknown[]) {
      assert.ok(pair && typeof pair === 'object' && !Array.isArray(pair));
      const p = pair as Record<string, unknown>;
      assert.equal(typeof p.open, 'string');
      assert.equal(typeof p.close, 'string');
      if (p.notIn !== undefined) {
        assert.ok(
          Array.isArray(p.notIn) && p.notIn.every((n) => typeof n === 'string'),
          'notIn must be a string array',
        );
      }
    }

    assert.ok(Array.isArray(config.surroundingPairs) && config.surroundingPairs.length > 0);
    for (const pair of config.surroundingPairs as unknown[]) {
      assert.ok(
        Array.isArray(pair) &&
          pair.length === 2 &&
          typeof pair[0] === 'string' &&
          typeof pair[1] === 'string',
      );
    }

    assert.equal(typeof config.wordPattern, 'string');
    assert.doesNotThrow(() => new RegExp(config.wordPattern as string));

    const indent = config.indentationRules as Record<string, unknown>;
    assert.equal(typeof indent?.increaseIndentPattern, 'string');
    assert.equal(typeof indent?.decreaseIndentPattern, 'string');
    assert.doesNotThrow(() => new RegExp(indent.increaseIndentPattern as string));
    assert.doesNotThrow(() => new RegExp(indent.decreaseIndentPattern as string));
  });

  it('validates notebook-language-configuration.json syntax and required fields', () => {
    const config = readJson('notebook-language-configuration.json') as Record<string, unknown>;
    assert.ok(config && typeof config === 'object' && !Array.isArray(config));

    const comments = config.comments as Record<string, unknown>;
    assert.deepEqual(comments?.blockComment, ['<!--', '-->']);

    assert.ok(Array.isArray(config.brackets) && config.brackets.length > 0);
    for (const pair of config.brackets as unknown[]) {
      assert.ok(
        Array.isArray(pair) &&
          pair.length === 2 &&
          typeof pair[0] === 'string' &&
          typeof pair[1] === 'string',
      );
    }

    assert.ok(Array.isArray(config.autoClosingPairs) && config.autoClosingPairs.length > 0);
    for (const pair of config.autoClosingPairs as unknown[]) {
      assert.ok(pair && typeof pair === 'object' && !Array.isArray(pair));
      const p = pair as Record<string, unknown>;
      assert.equal(typeof p.open, 'string');
      assert.equal(typeof p.close, 'string');
      if (p.notIn !== undefined) {
        assert.ok(
          Array.isArray(p.notIn) && p.notIn.every((n) => typeof n === 'string'),
          'notIn must be a string array',
        );
      }
    }

    assert.ok(Array.isArray(config.surroundingPairs) && config.surroundingPairs.length > 0);
    for (const pair of config.surroundingPairs as unknown[]) {
      assert.ok(
        Array.isArray(pair) &&
          pair.length === 2 &&
          typeof pair[0] === 'string' &&
          typeof pair[1] === 'string',
      );
    }
  });

  it('references valid snippet and language configuration files from package.json', () => {
    const pkg = readJson('package.json') as {
      contributes: {
        languages: Array<{ id: string; configuration: string }>;
        snippets: Array<{ language: string; path: string }>;
      };
    };
    for (const lang of pkg.contributes.languages) {
      assert.ok(
        fs.existsSync(path.join(extensionRoot, lang.configuration)),
        `language configuration exists: ${lang.configuration}`,
      );
    }
    for (const snippet of pkg.contributes.snippets) {
      assert.ok(
        fs.existsSync(path.join(extensionRoot, snippet.path)),
        `snippet file exists: ${snippet.path}`,
      );
    }
  });
});
