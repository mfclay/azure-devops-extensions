/**
 * @vitest-environment jsdom
 *
 * Azure's diagnostics on a what-if: the stack line that says a result may be
 * incomplete, the stack detail that shows them all, and the row that says why
 * it could not be predicted.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { surprisingReason } from '../src/components/ResourceRows.js';
import { RowDetail } from '../src/components/RowDetail.js';
import { StackDetail } from '../src/components/StackDetail.js';
import { StackList } from '../src/components/StackList.js';
import { Totals } from '../src/components/Totals.js';
import { buildEstateView, type GridRow } from '../src/model/estate.js';
import { summaryGroups } from '../src/model/summary.js';
import { countsForStrip, defaultViewState } from '../src/model/view.js';
import type { StageResult } from '../src/model/stage.js';
import { fixture } from './fixtures.js';

afterEach(cleanup);

const SHORT_CIRCUIT: StageResult = {
  stageId: 'WhatIf_Identity',
  displayName: 'Identity',
  stackId: 'identity',
  payload: fixture('synthetic/synthetic-short-circuit.json'),
  notes: [],
};

const NETWORK: StageResult = {
  stageId: 'WhatIf_Network',
  displayName: 'Network',
  stackId: 'network',
  payload: fixture('real/build-7700017-app-network.json'),
  notes: [],
};

const view = buildEstateView([NETWORK, SHORT_CIRCUIT]);
const identity = view.stacks.find((s) => s.key === 'identity')!;

function detailFor(changeType: string, row?: GridRow, stack = identity) {
  const r = row ?? view.rows.find((x) => x.stackKey === 'identity' && x.changeType === changeType)!;
  render(<RowDetail row={r} stack={stack} hideNoise={false} withStack={false} />);
  return screen.getByRole('region', { name: `Details for ${r.name}` });
}

function factsOf(root: HTMLElement): Record<string, string> {
  const out: Record<string, string> = {};
  for (const dt of root.querySelectorAll(':scope > dl.facts dt')) {
    out[dt.textContent ?? ''] = dt.nextElementSibling?.textContent ?? '';
  }
  return out;
}

function byStack(rows: readonly GridRow[]): Map<string, GridRow[]> {
  const out = new Map<string, GridRow[]>();
  for (const r of rows) if (!r.isStagePlaceholder) out.set(r.stackKey, [...(out.get(r.stackKey) ?? []), r]);
  return out;
}

describe('the stack line', () => {
  it('says Azure warned about this stack, and nothing about a stack it did not', () => {
    const rows = byStack(view.rows);
    render(
      <StackList
        groups={summaryGroups(view.stacks)}
        rowsByStack={rows}
        allRowsByStack={rows}
        stacks={new Map(view.stacks.map((s) => [s.key, s]))}
        openStacks={new Set()}
        openRows={new Set()}
        hideNoise={false}
        unchangedHidden
        matchedHidden={false}
        onToggleStack={vi.fn()}
        onToggleRow={vi.fn()}
        onShowUnchanged={vi.fn()}
        onShowMatched={vi.fn()}
      />,
    );
    const lines = document.querySelectorAll<HTMLElement>('[data-stack-key]');
    const identityLine = [...lines].find((l) => l.dataset.stackKey === 'identity')!;
    const networkLine = [...lines].find((l) => l.dataset.stackKey === 'network')!;
    // In a plain sentence, never Azure's shouting. Its one potential detach is
    // matched by the resource re-declared on its scope, so the line says that
    // rather than that deletes can't be ruled out (see plainDiagnostics.test.ts).
    expect(identityLine.textContent).toMatch(
      /Result may be incomplete — Azure couldn't resolve some resource ids before the deploy\. Its one potential detach is matched by a resource re-declared on the same scope\. Open for Azure's message\./,
    );
    expect(identityLine.textContent).not.toMatch(/NON-DETERMINISTIC/);
    // Info-level messages stay in the stack's detail.
    expect(identityLine.textContent).not.toMatch(/SyntheticInformational/);
    expect(networkLine.textContent).not.toMatch(/incomplete/);
    // The warning is marked with the triangle, named for anyone who can't see it.
    expect(within(identityLine).getByRole('img', { name: 'warning' })).toBeTruthy();
    expect(within(networkLine).queryByRole('img', { name: 'warning' })).toBeNull();
    // The legend says what each mark means, in words, so its icons need no names of their own.
    const legend = document.querySelector<HTMLElement>('.legend')!;
    expect(within(legend).queryAllByRole('img')).toHaveLength(0);
    expect(legend.textContent).toMatch(/dashed = potential.*hatched = no result for this stack/);
    expect(legend.textContent).toMatch(
      /destructive.*protection loss.*new.*modified.*not evaluated \/ not predicted.*unchanged/,
    );
  });
});

describe('two stack lines with one name', () => {
  it('tells them apart by a stage chip, and says whether they are the same stack', () => {
    const smoke = buildEstateView([
      { stageId: 'WhatIf_Smoke81', displayName: 'smoke-81-short-circuit', stackId: 'smoke-81', payload: fixture('real/smoke-81-short-circuit.json'), notes: [] },
      { stageId: 'WhatIf_Smoke85', displayName: 'smoke-85-short-circuit-after-create', stackId: 'smoke-85', payload: fixture('real/smoke-85-short-circuit-after-create.json'), notes: [] },
    ]);
    const rows = byStack(smoke.rows);
    render(
      <StackList
        groups={summaryGroups(smoke.stacks)}
        rowsByStack={rows}
        allRowsByStack={rows}
        stacks={new Map(smoke.stacks.map((s) => [s.key, s]))}
        openStacks={new Set()}
        openRows={new Set()}
        hideNoise={false}
        unchangedHidden
        matchedHidden={false}
        onToggleStack={vi.fn()}
        onToggleRow={vi.fn()}
        onShowUnchanged={vi.fn()}
        onShowMatched={vi.fn()}
      />,
    );
    const line = document.querySelector<HTMLElement>('[data-stack-key="smoke-81"]')!;
    expect(line.querySelector('.stack__stagechip')?.textContent).toBe('smoke-81-short-circuit');
    expect(line.querySelector('.stack__stage')).toBeNull();
    expect(line.textContent).toMatch(/· same stack also in stage smoke-85-short-circuit-after-create/);
  });
});

describe('the stack detail', () => {
  it('says what the warning means first, with Azure\'s own text one click under it', () => {
    render(<StackDetail stack={identity} />);
    const note = screen.getByRole('note');
    // Its one potential detach is matched, so the callout says so, and what a match can't prove.
    expect(within(note).getByText("This result isn't complete, but every potential detach is matched.")).toBeTruthy();
    expect(note.textContent).toMatch(/A count can't prove it/);
    expect(within(note).queryByRole('listitem')).toBeNull();

    const disclosure = within(note).getByRole('button', { name: /Show Azure's messages \(1 warning, 1 info\)/ });
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(disclosure);
    expect(disclosure.getAttribute('aria-expanded')).toBe('true');
    const items = within(note).getAllByRole('listitem').map((li) => li.textContent ?? '');
    expect(items[0]).toMatch(/ShortCircuitedResourceId/);
    expect(items[items.length - 1]).toMatch(/SyntheticInformational/);
  });

  it('has no callout and no disclosure for a stack without diagnostics', () => {
    render(<StackDetail stack={view.stacks.find((s) => s.key === 'network')!} />);
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.queryByRole('button', { name: /Show Azure/ })).toBeNull();
  });
});

describe('a row', () => {
  it('says why it was not predicted', () => {
    const detail = detailFor('unsupported');
    expect(factsOf(detail)['Not predicted']).toMatch(/cannot be calculated until the deployment is under way/);
    // No target, as Azure sends it: nothing is about this resource alone, and
    // the stack's own diagnostics are said once, on the stack.
    expect(within(detail).queryByRole('heading', { name: /Azure diagnostics/ })).toBeNull();
  });

  it('marks a potential change', () => {
    expect(factsOf(detailFor('detach'))['Certainty']).toMatch(/^potential — may or may not/);
  });

  it('shows a diagnostic that names this resource', () => {
    const row = view.rows.find((r) => r.stackKey === 'identity' && r.changeType === 'noChange')!;
    const own = { level: 'warning', levelKnown: true, code: 'Mine', message: 'about me', target: row.resourceId };
    const stack = { ...identity, stack: { ...identity.stack!, diagnostics: [...identity.stack!.diagnostics, own] } };
    const detail = detailFor('noChange', row, stack);
    const section = within(detail).getByRole('heading', { name: 'Azure diagnostics about this resource' }).closest('section')!;
    expect(section.textContent).toMatch(/Mine/);
    expect(section.textContent).not.toMatch(/ShortCircuitedResourceId/);
  });

  it('shows no certainty when definite, and nothing it was not predicted for', () => {
    const f = factsOf(detailFor('noChange'));
    expect(f['Certainty']).toBeUndefined();
    expect(f['Not predicted']).toBeUndefined();
  });
});

describe('a potential change', () => {
  const real = buildEstateView([
    {
      stageId: 'WhatIf_ShortCircuit',
      displayName: 'Short circuit',
      stackId: 'short-circuit',
      payload: fixture('real/smoke-85-short-circuit-after-create.json'),
      notes: [],
    },
  ]);
  // The synthetic pairs stack: two potential detaches on a storage account
  // with only one re-declared resource, so neither is matched.
  const pairs = buildEstateView([
    {
      stageId: 'WhatIf_Pairs',
      displayName: 'Pairs',
      stackId: 'pairs',
      payload: fixture('synthetic/synthetic-short-circuit-pairs.json'),
      notes: [],
    },
  ]);
  const loud = pairs.rows.find((r) => r.changeType === 'detach' && r.severity === 'protectionLoss')!;

  it('keeps its rank when unmatched, and says why it is only potential and why it is not matched', () => {
    expect(loud.potential).toBe(true);
    expect(loud.matchedPair).toBe(false);
    expect(loud.certaintyNote).toBe(
      "Azure couldn't tell whether this happens: this stack's what-if short-circuited. " +
        'No match on stsyntheticpairs: 2 potential detaches but only 1 re-declared, so at least 1 may really leave the stack.',
    );
    expect(surprisingReason(loud)).toBe(loud.certaintyNote);
    expect(loud.haystack).toContain('potential');
  });

  it('says where it was matched when the pairing ranked it down', () => {
    // Smoke build 85: the deployed group, reported as a potential detach because
    // the template's copy of it short-circuited, and matched with that copy.
    const detach = real.rows.find((r) => r.changeType === 'detach')!;
    expect(detach.severity).toBe('unevaluated');
    expect(detach.matchedPair).toBe(true);
    expect(detach.certaintyNote).toBe(
      'Matched on rg-bicep-whatif-short-circuit: 1 potential detach, 1 re-declared under a name Azure works out during the deploy.',
    );
    expect(detach.haystack).toContain('matched');
    const twin = real.rows.find((r) => r.changeType === 'unsupported')!;
    expect(twin.matchedPair).toBe(true);
    expect(surprisingReason(twin)).toMatch(/^Azure couldn't work out this resource's name before the deploy\. A potential detach/);
  });

  it('falls back to what potential means when Azure gave no warning', () => {
    const payload = SHORT_CIRCUIT.payload as { properties: Record<string, unknown> };
    const withoutWarning = { ...payload, properties: { ...payload.properties, diagnostics: [] } };
    const quiet = buildEstateView([{ ...SHORT_CIRCUIT, payload: withoutWarning }]);
    const modify = quiet.rows.find((r) => r.changeType === 'modify')!;
    expect(modify.certaintyNote).toBe('Azure says this may or may not happen, depending on the deploy.');
  });

  it('leaves a definite row alone', () => {
    const definite = real.rows.filter((r) => !r.potential);
    expect(definite.length).toBeGreaterThan(0);
    for (const r of definite) expect(r.certaintyNote).toBeUndefined();
  });

  it('is counted under its rung in the totals, and a matched pair as a pair', () => {
    const state = defaultViewState();
    const potential = countsForStrip(pairs.rows, state, (r) => r.potential && !r.matchedPair);
    const matched = countsForStrip(pairs.rows, state, (r) => r.matchedPair && r.resource?.shortCircuit?.side === 'removed');
    expect(potential.protectionLoss).toBe(2);
    render(
      <Totals counts={countsForStrip(pairs.rows, state)} potentialCounts={potential} matchedPairs={matched.unevaluated} />,
    );
    const total = (rung: string): string =>
      document.querySelector(`.total[data-rung="${rung}"]`)?.textContent ?? '';
    expect(total('protectionLoss')).toBe('2 protection loss, 2 potential');
    expect(total('unevaluated')).toBe('10 not predicted, 4 matched pairs');
    expect(total('modify')).not.toMatch(/potential/);
  });
});
