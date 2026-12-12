import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const CURRENT_PLAN_HINT = 'plan_definitions!subscriptions_plan_definition_id_fkey(';
const UNQUALIFIED_EMBED = 'plan_definitions(';

function listProductionJs(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      listProductionJs(full, acc);
      continue;
    }
    if (extname(full) !== '.js') continue;
    if (name.endsWith('.test.js')) continue;
    acc.push(full);
  }
  return acc;
}

function mentionsSubscriptions(src) {
  return (
    src.includes("from('subscriptions')") ||
    src.includes('from("subscriptions")') ||
    src.includes(", 'subscriptions'") ||
    src.includes(', "subscriptions"')
  );
}

describe('PostgREST subscriptions → plan_definitions embed (PGRST201)', () => {
  it('never uses an unqualified plan_definitions( embed in production JS', () => {
    const offenders = listProductionJs(SRC_ROOT)
      .filter((file) => readFileSync(file, 'utf8').includes(UNQUALIFIED_EMBED))
      .map((file) => relative(SRC_ROOT, file));
    expect(offenders).toEqual([]);
  });

  it('qualifies every subscriptions current-plan embed with subscriptions_plan_definition_id_fkey', () => {
    const missingHint = [];
    for (const file of listProductionJs(SRC_ROOT)) {
      const src = readFileSync(file, 'utf8');
      if (!mentionsSubscriptions(src)) continue;
      if (!src.includes('plan_definitions')) continue;
      if (!src.includes(CURRENT_PLAN_HINT) && /plan_definitions\s*[!(]/.test(src)) {
        missingHint.push(relative(SRC_ROOT, file));
      }
    }
    expect(missingHint).toEqual([]);
  });
});
