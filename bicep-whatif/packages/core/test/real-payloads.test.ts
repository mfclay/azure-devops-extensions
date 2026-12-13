/**
 * The real captures. These are the payloads the pipeline actually produced, so a
 * failure here means the normalizer has drifted from reality — not from a guess
 * about reality.
 *
 * The counts asserted below were verified against the raw artifacts before
 * scrubbing, and the scrub is structure-preserving by construction.
 */
import { describe, expect, it } from 'vitest';
import {
  normalizeStackWhatIf,
  normalizeEstate,
  flattenPropertyChanges,
  NAME_UNKNOWN_UNTIL_DEPLOY,
} from '../src/index.js';
import {
  REAL_NETWORK,
  REAL_SHARED_INFRA,
  REAL_SHORT_CIRCUIT,
  REAL_SHORT_CIRCUIT_AFTER_CREATE,
} from './fixtures.js';

describe('real payloads from build 7700017', () => {
  it('normalizes app-network: 7 changes, 5 modify + 2 noChange', () => {
    const r = normalizeStackWhatIf(REAL_NETWORK());
    expect(r.total).toBe(7);
    expect(r.rows.filter((x) => x.changeType === 'modify')).toHaveLength(5);
    expect(r.rows.filter((x) => x.changeType === 'noChange')).toHaveLength(2);
    expect(r.provisioningState).toBe('succeeded');
  });

  it('normalizes app-shared-infra: 4 changes, 2 modify + 2 noChange', () => {
    const r = normalizeStackWhatIf(REAL_SHARED_INFRA());
    expect(r.total).toBe(4);
    expect(r.rows.filter((x) => x.changeType === 'modify')).toHaveLength(2);
    expect(r.rows.filter((x) => x.changeType === 'noChange')).toHaveLength(2);
  });

  it('parses both without a single warning', () => {
    // A clean payload must produce an empty warnings array. If this starts
    // failing, the parser is coping with something it did not used to have to.
    expect(normalizeStackWhatIf(REAL_NETWORK()).warnings).toEqual([]);
    expect(normalizeStackWhatIf(REAL_SHARED_INFRA()).warnings).toEqual([]);
  });

  it('reads the parity inputs off the payload rather than a sidecar', () => {
    const r = normalizeStackWhatIf(REAL_NETWORK());
    expect(r.actionOnUnmanage).toEqual({
      managementGroups: 'detach',
      resourceGroups: 'detach',
      resources: 'detach',
      resourcesWithoutDeleteSupport: 'fail',
    });
    expect(r.denySettings?.mode?.value).toBe('none');
    expect(r.retentionInterval).toBe('3:00:00');
  });

  it('recognises every change type present — no raw strings leak through', () => {
    for (const payload of [REAL_NETWORK(), REAL_SHARED_INFRA()]) {
      for (const row of normalizeStackWhatIf(payload).rows) {
        expect(row.changeTypeKnown).toBe(true);
      }
    }
  });

  it('names the stack from its own id, not from the what-if result name', () => {
    // Regression guard. `root.name` is `whatif-{stackId}-{buildId}` (decision C3),
    // so it changes every run; grouping on it would splinter one stack per build.
    const r = normalizeStackWhatIf(REAL_NETWORK());
    expect(r.stackName).toBe('app-network');
    expect(r.resultName).toBe('whatif-network-7700017');
    expect(r.stackResourceId).toMatch(/deploymentStacks\/app-network$/);
  });

  it('dissects ARM ids into subscription, resource group and name', () => {
    const r = normalizeStackWhatIf(REAL_SHARED_INFRA());
    const pe = r.rows.find((x) => x.name === 'appregistry-container-reg-pe');
    expect(pe).toBeDefined();
    expect(pe?.subscriptionId).toBe('00000000-0000-4000-8000-000000000001');
    expect(pe?.resourceType).toBe('Microsoft.Network/privateEndpoints');
  });

  it('walks the nested property delta — real captures nest three deep', () => {
    const rows = [REAL_NETWORK(), REAL_SHARED_INFRA()].flatMap((p) => normalizeStackWhatIf(p).rows);
    const flat = rows.flatMap((r) => flattenPropertyChanges(r.propertyChanges));
    expect(flat.length).toBeGreaterThan(0);
    // Every property change type in the captures is one this build knows.
    for (const c of flat) expect(c.changeTypeKnown).toBe(true);
    // The delta enum is genuinely different from the resource enum: `array` and
    // `noEffect` appear here and can never appear on a resource.
    const seen = new Set(flat.map((c) => c.changeType));
    expect(seen.has('array')).toBe(true);
    expect(seen.has('noEffect')).toBe(true);
    // Nesting is real, not theoretical.
    const nested = rows.some((r) => r.propertyChanges.some((c) => c.children.length > 0));
    expect(nested).toBe(true);
  });

  it('aggregates N stacks — exercised against two', () => {
    const e = normalizeEstate([REAL_NETWORK(), REAL_SHARED_INFRA()]);
    expect(e.stacks).toHaveLength(2);
    expect(e.total).toBe(11);
    expect(e.counts.modify).toBe(7);
    expect(e.counts.noChange).toBe(4);
    expect(e.highestSeverity).toBe('modify');
    // Rows stay attributable to their stack, so stack can be a filter.
    expect(new Set(e.rows.map((r) => r.stackName))).toEqual(
      new Set(['app-network', 'app-shared-infra']),
    );
  });
});

describe('a real short-circuited what-if (smoke builds 81 and 85)', () => {
  it('carries Azure\'s warning, with no target, and parses without a warning of its own', () => {
    for (const payload of [REAL_SHORT_CIRCUIT(), REAL_SHORT_CIRCUIT_AFTER_CREATE()]) {
      const r = normalizeStackWhatIf(payload);
      expect(r.diagnostics).toHaveLength(1);
      expect(r.diagnostics[0]).toMatchObject({ level: 'warning', code: 'ShortCircuitedResourceId', target: undefined });
      expect(r.warnings).toEqual([]);
    }
  });

  it('gives the short-circuited group a row of its own, named as unknown', () => {
    const r = normalizeStackWhatIf(REAL_SHORT_CIRCUIT());
    const row = r.rows.find((x) => x.changeType === 'unsupported')!;
    expect(row.name).toBe(NAME_UNKNOWN_UNTIL_DEPLOY);
    expect(row.resourceType).toBe('Microsoft.Network/networkSecurityGroups');
    expect(row.unsupportedReason).toMatch(/cannot be calculated until the deployment is under way/);
    expect(r.counts).toMatchObject({ create: 2, unevaluated: 1 });
  });

  it('once the stack exists, reports the deployed group as a potential detach', () => {
    // The same group as the unsupported row: Azure cannot match the two, so it
    // says the one it has may be let go. This is the pairing a real estate
    // shows for role assignments named after a principal id.
    const r = normalizeStackWhatIf(REAL_SHORT_CIRCUIT_AFTER_CREATE());
    const detach = r.rows.find((x) => x.changeType === 'detach')!;
    expect(detach.changeCertainty).toBe('potential');
    expect(detach.resourceType).toBe('Microsoft.Network/networkSecurityGroups');
    expect(r.counts).toMatchObject({ unevaluated: 2, noChange: 2 });
  });

  it('pairs that detach with the group re-declared under an expression, on the same resource group', () => {
    // The real evidence for the pairing: `resourceId(<sub>, <group>, <type>, format(…reference(…)))`
    // names the same group the detach's id sits in.
    const r = normalizeStackWhatIf(REAL_SHORT_CIRCUIT_AFTER_CREATE());
    const detach = r.rows.find((x) => x.changeType === 'detach')!;
    const twin = r.rows.find((x) => x.changeType === 'unsupported')!;
    expect(r.shortCircuitScopes).toEqual([
      expect.objectContaining({ resourceType: 'Microsoft.Network/networkSecurityGroups', detached: 1, redeclared: 1, matched: true }),
    ]);
    expect(r.shortCircuitScopes[0]?.scope).toMatch(/\/resourceGroups\/rg-bicep-whatif-short-circuit$/);
    expect(detach.severity).toBe('unevaluated');
    expect(detach.severityReasons[0]?.code).toBe('redeclaredUnderExpression');
    expect(detach.severityReasons.map((x) => x.code)).toContain('resourceDetached');
    expect(detach.shortCircuit?.side).toBe('removed');
    expect(twin.shortCircuit?.side).toBe('redeclared');
    expect(twin.severityReasons[0]?.code).toBe('redeclaredUnderExpression');
  });
});
