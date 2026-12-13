/**
 * Matched short-circuit pairs, folded into one line per stack.
 *
 * `core` pairs each potential detach with the resource re-declared on the same
 * scope under a name Azure works out only during the deploy, and ranks both
 * `unevaluated`. A stack with a hundred of them would still list two hundred
 * rows, so the list shows them as one line that opens to the per-scope counts
 * behind the match, then the rows themselves.
 *
 * Kept free of React, like `view.ts`: what folds, and what the line says, are
 * product decisions.
 */
import type { ShortCircuitScope } from '@bicep-whatif/core';
import { scopeLabel, type GridRow } from './estate.js';

export interface PairsItem {
  kind: 'pairs';
  /** `pairs:<stack key>`. Opens like a row, through the same set of open keys. */
  key: string;
  stackKey: string;
  stackLabel: string;
  /** The folded rows, in the order they were given. */
  rows: GridRow[];
  /** The matched scopes behind them, in the order first seen. */
  scopes: ShortCircuitScope[];
  /** Potential detaches matched, over every scope. */
  detached: number;
  /** Resources re-declared on those scopes. At least `detached`. */
  redeclared: number;
  /** The resource type, or undefined when the pairs span several. */
  resourceType: string | undefined;
}

export type RowItem = { kind: 'row'; row: GridRow } | PairsItem;

export function pairsKey(stackKey: string): string {
  return `pairs:${stackKey}`;
}

/**
 * The rows, with each stack's matched pairs folded into one item where its
 * first matched row stood. Every other row passes through in order.
 */
export function foldPairs(rows: readonly GridRow[]): RowItem[] {
  const out: RowItem[] = [];
  const byStack = new Map<string, PairsItem>();
  for (const row of rows) {
    const scope = row.matchedPair ? row.resource?.shortCircuit?.scope : undefined;
    if (scope === undefined) {
      out.push({ kind: 'row', row });
      continue;
    }
    let item = byStack.get(row.stackKey);
    if (item === undefined) {
      item = {
        kind: 'pairs',
        key: pairsKey(row.stackKey),
        stackKey: row.stackKey,
        stackLabel: row.stackLabel,
        rows: [],
        scopes: [],
        detached: 0,
        redeclared: 0,
        resourceType: row.resourceType,
      };
      byStack.set(row.stackKey, item);
      out.push(item);
    }
    item.rows.push(row);
    if (!item.scopes.includes(scope)) {
      item.scopes.push(scope);
      item.detached += scope.detached;
      item.redeclared += scope.redeclared;
    }
    if (item.resourceType?.toLowerCase() !== row.resourceType.toLowerCase()) item.resourceType = undefined;
  }
  return out;
}

function plural(n: number, one: string, many: string): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

/** The folded line's name: "24 matched pairs on 3 scopes". */
export function pairsTitle(item: PairsItem): string {
  const where = plural(item.scopes.length, 'scope', 'scopes');
  if (item.redeclared === item.detached) {
    return `${plural(item.detached, 'matched pair', 'matched pairs')} on ${where}`;
  }
  return (
    `${plural(item.detached, 'potential detach', 'potential detaches')} matched by ` +
    `${String(item.redeclared)} re-declared resources on ${where}`
  );
}

/** The line under it: what a pair is, and how far the match goes. */
export const PAIRS_WHY =
  'Each potential detach has a resource of its type re-declared on the same scope, under a name Azure works out ' +
  'only during the deploy. Most likely the same resources, kept. Matched by count, not proven.';

/** The change column: detaches + re-declared. */
export function pairsChange(item: PairsItem): string {
  return `${String(item.detached)} + ${String(item.redeclared)}`;
}

export interface ScopeLine {
  scope: string;
  /** The resource or group the scope names, as a reader recognises it. */
  label: string;
  resourceType: string;
  detached: number;
  redeclared: number;
}

/** The opened line's table, one row per scope, most pairs first. */
export function scopeLines(item: PairsItem): ScopeLine[] {
  return [...item.scopes]
    .sort((a, b) => b.detached - a.detached || scopeLabel(a.scope).localeCompare(scopeLabel(b.scope)))
    .map((s) => ({
      scope: s.scope,
      label: scopeLabel(s.scope),
      resourceType: s.resourceType,
      detached: s.detached,
      redeclared: s.redeclared,
    }));
}
