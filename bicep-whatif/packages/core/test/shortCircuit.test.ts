/**
 * Pairing potential detaches with the short-circuited resources that explain
 * them. The rules are in `src/shortCircuit.ts`; the ones that matter most are
 * the conservative ones: a scope with fewer re-declared resources than
 * detaches pairs nothing, and nothing but a potential detach is ranked down.
 */
import { describe, expect, it } from 'vitest';
import {
  normalizeStackWhatIf,
  pairShortCircuits,
  parseTemplateExpression,
  scopeContextOf,
  scopeOfExpression,
  scopeOfResourceId,
  type ResourceRow,
} from '../src/index.js';
import { load } from './fixtures.js';

const SUB = '00000000-0000-4000-8000-000000000001';
const RG = `/subscriptions/${SUB}/resourceGroups/rg-a`;
const KV = `${RG}/providers/Microsoft.KeyVault/vaults/kv-a`;
const RA = 'Microsoft.Authorization/roleAssignments';
const REF = "reference('/subscriptions/x/resourceGroups/rg-a/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-a', '2023-01-31').principalId";

describe('parseTemplateExpression', () => {
  it('reads calls, strings, member access and indexes', () => {
    expect(parseTemplateExpression("[f('a', g(1), h().x[0])]")).toEqual({
      kind: 'call',
      name: 'f',
      args: [
        { kind: 'string', value: 'a' },
        { kind: 'call', name: 'g', args: [{ kind: 'number', value: 1 }] },
        {
          kind: 'index',
          target: { kind: 'member', target: { kind: 'call', name: 'h', args: [] }, name: 'x' },
          index: { kind: 'number', value: 0 },
        },
      ],
    });
  });

  it("unescapes a doubled quote inside a string", () => {
    expect(parseTemplateExpression("[f('it''s')]")).toEqual({
      kind: 'call',
      name: 'f',
      args: [{ kind: 'string', value: "it's" }],
    });
  });

  it.each([
    ['not an expression', '/subscriptions/x'],
    ['an escaped literal', "[[f('a')]"],
    ['an unclosed call', "[f('a'"],
    ['an unclosed string', "[f('a)]"],
    ['trailing text', "[f('a') g]"],
    ['empty', '[]'],
  ])('returns undefined for %s, and never throws', (_label, text) => {
    expect(parseTemplateExpression(text)).toBeUndefined();
  });
});

describe('scopeOfResourceId', () => {
  it('is everything before the last provider segment', () => {
    expect(scopeOfResourceId(`${KV}/providers/${RA}/r1`)).toBe(KV);
    expect(scopeOfResourceId(`${RG}/providers/${RA}/r1`)).toBe(RG);
    expect(scopeOfResourceId(`${RG}/providers/Microsoft.DBforPostgreSQL/flexibleServers/psql/administrators/a1`)).toBe(RG);
    expect(scopeOfResourceId(`${RG}`)).toBeUndefined();
  });
});

describe('scopeOfExpression', () => {
  it('reads the scope argument of extensionResourceId', () => {
    const id = `[extensionResourceId('${KV}', '${RA}', guid('${KV}', 'role', ${REF}))]`;
    expect(scopeOfExpression(id, RA)).toBe(KV);
  });

  it('reads the subscription and group of a resourceId', () => {
    const id = `[resourceId('${SUB}', 'rg-a', '${RA}', guid('${RG}', 'role', ${REF}))]`;
    expect(scopeOfExpression(id, RA)).toBe(RG);
  });

  it("reads a child resource's group when its parent's name hides inside format()", () => {
    const type = 'Microsoft.DBforPostgreSQL/flexibleServers/administrators';
    const hidden = `filter(split(format('{0}/{1}', 'psql', ${REF}), '/'), lambda('s', not(empty(lambdaVariables('s')))))`;
    const id = `[resourceId('${SUB}', 'rg-a', '${type}', ${hidden}[0], ${hidden}[1])]`;
    expect(scopeOfExpression(id, type)).toBe(RG);
  });

  it("fills in the stack's own subscription and group for a shorter resourceId", () => {
    const ctx = { subscriptionId: SUB, resourceGroup: 'rg-a' };
    expect(scopeOfExpression(`[resourceId('rg-a', '${RA}', guid(${REF}))]`, RA, ctx)).toBe(RG);
    expect(scopeOfExpression(`[resourceId('${RA}', guid(${REF}))]`, RA, ctx)).toBe(RG);
    expect(scopeOfExpression(`[subscriptionResourceId('${RA}', guid(${REF}))]`, RA, ctx)).toBe(`/subscriptions/${SUB}`);
    expect(scopeOfExpression(`[resourceId('${RA}', guid(${REF}))]`, RA, {})).toBeUndefined();
  });

  it('evaluates a nested id for the scope argument when every part is known', () => {
    const ctx = { subscriptionId: SUB, resourceGroup: 'rg-a' };
    const id = `[extensionResourceId(resourceId('Microsoft.KeyVault/vaults', 'kv-a'), '${RA}', guid(${REF}))]`;
    expect(scopeOfExpression(id, RA, ctx)).toBe(KV);
    expect(scopeOfExpression(`[extensionResourceId(resourceGroup().id, '${RA}', guid(${REF}))]`, RA, ctx)).toBe(RG);
  });

  it('gives up on a scope it cannot evaluate, or a type that does not match the row', () => {
    expect(scopeOfExpression(`[extensionResourceId(${REF}, '${RA}', 'x')]`, RA)).toBeUndefined();
    expect(scopeOfExpression(`[extensionResourceId('${KV}', '${RA}', 'x')]`, 'Microsoft.Other/things')).toBeUndefined();
    expect(scopeOfExpression(`[format('{0}', ${REF})]`, RA)).toBeUndefined();
  });

  it('takes the stack context off the stack id', () => {
    expect(scopeContextOf(`/subscriptions/${SUB}/providers/Microsoft.Resources/deploymentStacks/s`)).toEqual({
      subscriptionId: SUB,
      resourceGroup: undefined,
    });
    expect(scopeContextOf(`${RG}/providers/Microsoft.Resources/deploymentStacks/s`)).toEqual({
      subscriptionId: SUB,
      resourceGroup: 'rg-a',
    });
  });
});

/** The smallest stack payload that normalizes to the given resource changes. */
function stack(resourceChanges: unknown[]): unknown {
  return {
    properties: {
      deploymentStackResourceId: `/subscriptions/${SUB}/providers/Microsoft.Resources/deploymentStacks/s`,
      changes: { resourceChanges },
    },
  };
}

const detach = (scope: string, name: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: `${scope}/providers/${RA}/${name}`,
  type: RA,
  changeType: 'detach',
  changeCertainty: 'potential',
  managementStatusChange: { before: 'managed', after: 'notManaged' },
  ...extra,
});
const twin = (scope: string): Record<string, unknown> => ({
  id: `[extensionResourceId('${scope}', '${RA}', guid('${scope}', ${REF}))]`,
  type: RA,
  changeType: 'unsupported',
  changeCertainty: 'definite',
});

describe('pairing', () => {
  it('ranks a matched potential detach as unevaluated, and says why first', () => {
    const r = normalizeStackWhatIf(stack([detach(KV, 'a'), twin(KV)]));
    const [d, t] = r.rows;
    expect(d?.severity).toBe('unevaluated');
    expect(d?.severityReasons.map((x) => x.code)).toEqual(['redeclaredUnderExpression', 'resourceDetached', 'managementLost']);
    expect(t?.severity).toBe('unevaluated');
    expect(t?.severityReasons[0]?.code).toBe('redeclaredUnderExpression');
    expect(r.counts.protectionLoss).toBe(0);
    expect(r.counts.unevaluated).toBe(2);
    expect(r.highestSeverity).toBe('unevaluated');
    expect(r.shortCircuitScopes).toEqual([
      { resourceType: RA, scope: KV, detached: 1, deleted: 0, redeclared: 1, matched: true },
    ]);
  });

  it('pairs nothing on a scope with fewer re-declared resources than detaches', () => {
    const r = normalizeStackWhatIf(stack([detach(KV, 'a'), detach(KV, 'b'), twin(KV)]));
    expect(r.counts.protectionLoss).toBe(2);
    expect(r.shortCircuitScopes[0]).toMatchObject({ detached: 2, redeclared: 1, matched: false });
    // Still marked, so a UI can say how the scope came out short.
    expect(r.rows.every((x) => x.shortCircuit?.scope.matched === false)).toBe(true);
    expect(r.rows.find((x) => x.changeType === 'unsupported')?.severityReasons[0]?.code).toBe('changeTypeUnsupported');
  });

  it('pairs every detach on a scope with more re-declared resources than detaches', () => {
    // A new assignment added beside the existing ones: 1 deployed, 2 declared.
    const r = normalizeStackWhatIf(stack([detach(KV, 'a'), twin(KV), twin(KV)]));
    expect(r.counts.protectionLoss).toBe(0);
    expect(r.shortCircuitScopes[0]).toMatchObject({ detached: 1, redeclared: 2, matched: true });
  });

  it('keeps scopes apart, and matches them without regard to case', () => {
    const other = `${RG}/providers/Microsoft.Storage/storageAccounts/st-a`;
    const r = normalizeStackWhatIf(stack([detach(KV.toUpperCase(), 'a'), twin(KV), detach(other, 'b')]));
    expect(r.counts.protectionLoss).toBe(1);
    expect(r.rows.find((x) => x.resourceId.includes('st-a'))?.shortCircuit).toBeUndefined();
  });

  it('leaves a definite detach alone', () => {
    const r = normalizeStackWhatIf(stack([detach(KV, 'a', { changeCertainty: 'definite' }), twin(KV)]));
    expect(r.counts.protectionLoss).toBe(1);
    expect(r.shortCircuitScopes).toEqual([]);
  });

  it('labels a matched potential delete but never ranks it down', () => {
    const r = normalizeStackWhatIf(stack([detach(KV, 'a', { changeType: 'delete' }), twin(KV)]));
    const del = r.rows[0];
    expect(del?.severity).toBe('destructive');
    expect(del?.shortCircuit?.side).toBe('removed');
    expect(r.shortCircuitScopes[0]).toMatchObject({ detached: 0, deleted: 1, matched: true });
  });

  it('ranks down a detach whose deny assignment goes with it', () => {
    const r = normalizeStackWhatIf(
      stack([detach(KV, 'a', { denyStatusChange: { before: 'denyWriteAndDelete', after: 'removedBySystem' } }), twin(KV)]),
    );
    expect(r.rows[0]?.severity).toBe('unevaluated');
    expect(r.rows[0]?.severityReasons.map((x) => x.code)).toContain('denyWeakened');
  });

  it('pairs nothing for a re-declared resource it cannot read', () => {
    const unreadable = { ...twin(KV), id: `[extensionResourceId(${REF}, '${RA}', 'x')]` };
    const r = normalizeStackWhatIf(stack([detach(KV, 'a'), unreadable]));
    expect(r.counts.protectionLoss).toBe(1);
    expect(r.shortCircuitScopes).toEqual([]);
  });

  it('does not change the rows it was given', () => {
    const before = normalizeStackWhatIf(stack([detach(KV, 'a'), twin(KV)]));
    const rows: ResourceRow[] = before.rows.map((r) => ({ ...r, severity: 'protectionLoss', shortCircuit: undefined }));
    const snapshot = JSON.stringify(rows);
    pairShortCircuits(rows, { subscriptionId: SUB });
    expect(JSON.stringify(rows)).toBe(snapshot);
  });
});

describe('the synthetic pairs fixture', () => {
  const r = normalizeStackWhatIf(load('synthetic/synthetic-short-circuit-pairs.json'));

  it('matches the vault, the group and the Postgres admin, and not the storage account', () => {
    const byScope = Object.fromEntries(
      r.shortCircuitScopes.map((s) => [s.scope.split('/').pop(), { d: s.detached, u: s.redeclared, m: s.matched }]),
    );
    expect(byScope).toEqual({
      'kv-synthetic-pairs': { d: 2, u: 2, m: true },
      'synthetic-pairs-rg': { d: 1, u: 1, m: true },
      stsyntheticpairs: { d: 2, u: 1, m: false },
    });
    // Two scopes end in the group: role assignments on it, and the Postgres admin under it.
    expect(r.shortCircuitScopes.filter((s) => s.scope.endsWith('synthetic-pairs-rg')).map((s) => s.resourceType).sort()).toEqual([
      'Microsoft.Authorization/roleAssignments',
      'Microsoft.DBforPostgreSQL/flexibleServers/administrators',
    ]);
  });

  it('keeps the unmatched detaches loud and the real changes where they were', () => {
    expect(r.counts).toEqual({
      destructive: 0,
      protectionLoss: 2,
      create: 1,
      modify: 1,
      unevaluated: 10,
      noChange: 1,
    });
  });
});
