/**
 * @vitest-environment jsdom
 *
 * Matched short-circuit pairs: each stack's folded into one line, and the
 * "Hide matched pairs" toggle. The model first, then the tab, rendered.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../src/App.js';
import type { LoadResult, WhatIfSource } from '../src/data/source.js';
import { buildEstateView } from '../src/model/estate.js';
import { foldPairs, pairsChange, pairsTitle, scopeLines, type PairsItem } from '../src/model/pairs.js';
import type { StageResult } from '../src/model/stage.js';
import { applyFilters, defaultViewState } from '../src/model/view.js';
import { createWindowNavigation } from '../src/nav/navigation.js';
import { fixture } from './fixtures.js';

const PAIRS: StageResult = {
  stageId: 'WhatIf_Pairs',
  displayName: 'Pairs',
  stackId: 'pairs',
  payload: fixture('synthetic/synthetic-short-circuit-pairs.json'),
  notes: [],
};

const IDENTITY: StageResult = {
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

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

describe('folding', () => {
  const rows = applyFilters(buildEstateView([PAIRS]).rows, defaultViewState());
  const items = foldPairs(rows);
  const pairs = items.filter((i): i is PairsItem => i.kind === 'pairs');

  it("folds a stack's matched pairs into one item, and leaves every other row alone", () => {
    expect(pairs).toHaveLength(1);
    const [item] = pairs;
    expect(item?.key).toBe('pairs:pairs');
    expect(item?.rows).toHaveLength(8);
    expect(items.filter((i) => i.kind === 'row')).toHaveLength(rows.length - 8);
    // The unmatched detaches and the lone re-declared queue assignment stay rows.
    const loose = items.flatMap((i) => (i.kind === 'row' ? [i.row] : []));
    expect(loose.filter((r) => r.changeType === 'detach')).toHaveLength(2);
    expect(loose.filter((r) => r.changeType === 'unsupported')).toHaveLength(2);
  });

  it('names the line by its pairs and scopes, and counts each scope once', () => {
    const [item] = pairs;
    if (!item) throw new Error('no pairs');
    expect(pairsTitle(item)).toBe('4 matched pairs on 3 scopes');
    expect(pairsChange(item)).toBe('4 + 4');
    // Role assignments and a Postgres admin: no one type to show.
    expect(item.resourceType).toBeUndefined();
    expect(scopeLines(item).map((l) => [l.label, l.detached, l.redeclared])).toEqual([
      ['kv-synthetic-pairs', 2, 2],
      ['synthetic-pairs-rg', 1, 1],
      ['synthetic-pairs-rg', 1, 1],
    ]);
  });

  it('says so when more resources are re-declared than detached', () => {
    const [item] = pairs;
    if (!item) throw new Error('no pairs');
    expect(pairsTitle({ ...item, redeclared: 5 })).toBe('4 potential detaches matched by 5 re-declared resources on 3 scopes');
  });

  it('keeps stacks apart', () => {
    const both = foldPairs(applyFilters(buildEstateView([PAIRS, IDENTITY]).rows, defaultViewState()));
    expect(both.filter((i) => i.kind === 'pairs').map((i) => i.key).sort()).toEqual(['pairs:identity', 'pairs:pairs']);
  });
});

function sourceOf(stages: StageResult[]): WhatIfSource {
  return {
    kind: 'mock',
    load: (): Promise<LoadResult> => Promise.resolve({ stages, buildLabel: 'build 1', notes: [] }),
  };
}

function stackLine(key: string): HTMLElement {
  const wrap = document.querySelector<HTMLElement>(`[data-stack-key="${key}"]`);
  if (!wrap) throw new Error(`No stack line ${key}`);
  return wrap.querySelector<HTMLElement>('.stack')!;
}

describe('the tab', () => {
  it('opens a stack on its real changes and one matched line, which opens to the count on each scope', async () => {
    render(<App source={sourceOf([PAIRS, IDENTITY, NETWORK])} navigation={createWindowNavigation()} />);
    await screen.findByRole('status', { name: 'Summary' });
    fireEvent.click(stackLine('pairs'));
    const line = screen.getByText('4 matched pairs on 3 scopes').closest<HTMLElement>('[role="button"]')!;
    expect(line.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('table')).toBeNull();
    fireEvent.click(line);
    const table = screen.getByRole('table');
    expect(within(table).getByText('kv-synthetic-pairs')).toBeTruthy();
    expect(line.getAttribute('aria-expanded')).toBe('true');
  });

  it('files a fully matched stack as incomplete, apart from the clean ones', async () => {
    render(<App source={sourceOf([PAIRS, IDENTITY, NETWORK])} navigation={createWindowNavigation()} />);
    await screen.findByRole('status', { name: 'Summary' });
    const group = screen.getByRole('region', { name: 'Incomplete — every potential detach matched' });
    expect(group.querySelector('[data-stack-key="identity"]')).not.toBeNull();
  });

  it('hides matched pairs on request, counts what it hid, and brings them back', async () => {
    render(<App source={sourceOf([PAIRS, IDENTITY, NETWORK])} navigation={createWindowNavigation()} />);
    const summary = await screen.findByRole('status', { name: 'Summary' });
    const headline = summary.textContent;
    fireEvent.click(stackLine('pairs'));

    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide matched pairs' }));
    expect(window.location.hash).toMatch(/hidematched=1/);
    expect(screen.queryByText('4 matched pairs on 3 scopes')).toBeNull();
    expect(screen.getByText(/4 matched pairs hidden\./)).toBeTruthy();
    // What the pairing left unmatched is never hidden.
    expect(screen.getAllByText(/No match on stsyntheticpairs/)).toHaveLength(2);
    // The fully matched stack goes back where its other changes put it, and says what is hidden.
    expect(screen.queryByRole('region', { name: 'Incomplete — every potential detach matched' })).toBeNull();
    expect(stackLine('identity').textContent).toMatch(/Short-circuited: 1 matched pair hidden\./);
    // The headline is written from the whole build, not the filters.
    expect(summary.textContent).toBe(headline);

    fireEvent.click(screen.getByRole('button', { name: 'Show matched pairs' }));
    expect(screen.getByText('4 matched pairs on 3 scopes')).toBeTruthy();
    expect(window.location.hash).not.toMatch(/hidematched/);
  });

  it('offers the toggle only when there is something to hide', async () => {
    render(<App source={sourceOf([NETWORK])} navigation={createWindowNavigation()} />);
    await screen.findByRole('status', { name: 'Summary' });
    expect(screen.queryByRole('checkbox', { name: 'Hide matched pairs' })).toBeNull();
  });
});
