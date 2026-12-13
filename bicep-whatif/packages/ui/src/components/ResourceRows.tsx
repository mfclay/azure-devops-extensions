import { SEVERITY_RANK, SEVERITY_TONE } from '@bicep-whatif/core';
import type { GridRow, StackView } from '../model/estate.js';
import { PAIRS_WHY, foldPairs, pairsChange, pairsTitle, scopeLines, type PairsItem } from '../model/pairs.js';
import { shortType } from '../model/view.js';
import { Chevron, Glyph } from './Glyph.js';
import { RowDetail } from './RowDetail.js';

/**
 * Show the reason only when the rung is not what the change type alone predicts.
 *
 * A `modify` that ranked `modify` explains itself; printing "Properties change on
 * an existing resource" on two hundred rows would train people to stop reading
 * the line, and then the one row that says "the stack stops governing this
 * resource" gets skipped along with the rest. So the line appears exactly when it
 * is load-bearing — which is also exactly when the ranking looks surprising.
 */
export function surprisingReason(row: GridRow): string | undefined {
  // A potential change always says so: it is the one thing that row's rank
  // cannot tell you.
  if (row.certaintyNote !== undefined) return row.certaintyNote;
  const top = row.reasons[0];
  if (!top) return undefined;
  if (row.isStagePlaceholder) return top.detail;
  const routine = top.code === 'resourceModified' || top.code === 'resourceCreated' || top.code === 'noChange';
  if (routine && row.reasons.length <= 1) return undefined;
  return top.detail;
}

/**
 * The provider in the type, less the `Microsoft.` everyone shares, and in a
 * lighter tone: `Storage/storageAccounts` tells a storage account from a
 * Network one where `storageAccounts` alone would not always. The full type
 * shows on hover, and the cell ends in an ellipsis when it runs out of room.
 */
function TypeCell({ resourceType }: { resourceType: string }): React.ReactElement {
  const { namespace, rest } = shortType(resourceType);
  return (
    <span className="cell cell--mono cell--type" title={resourceType}>
      {namespace !== '' && <span className="cell__ns">{namespace}</span>}
      {rest}
    </span>
  );
}

export interface ResourceRowsProps {
  rows: readonly GridRow[];
  open: ReadonlySet<string>;
  stacks: ReadonlyMap<string, StackView>;
  hideNoise: boolean;
  /** The flat list names each row's stack; a stack's own rows do not need to. */
  withStack: boolean;
  /** The tab's search, passed down to the property table. */
  query?: string | undefined;
  onToggle: (key: string) => void;
}

/** One resource row, opening in place beneath itself. */
function ResourceRow(props: ResourceRowsProps & { row: GridRow; sub?: boolean }): React.ReactElement {
  const { row } = props;
  const open = props.open.has(row.key);
  const why = surprisingReason(row);
  return (
    <div className="rowwrap" data-row-key={row.key}>
      <div
        className={props.sub === true ? 'row row--sub' : 'row'}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        data-open={open}
        onClick={() => {
          props.onToggle(row.key);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            props.onToggle(row.key);
          }
        }}
      >
        {/*
          The severity rail. Opacity tracks rank, so same-rung rows form
          one band and the left edge reads as a histogram of the run.
        */}
        <span
          className="rail"
          data-tone={SEVERITY_TONE[row.severity]}
          data-rank={row.severityRank}
          data-potential={row.potential && row.severity !== 'unevaluated'}
          aria-hidden="true"
        />
        <Glyph severity={row.severity} label={row.isStagePlaceholder ? 'not evaluated' : undefined} />
        <span className="cell cell--name">
          <span className="cell__name">
            <Chevron open={open} />
            {row.name}
            {row.potential && <span className="pill">potential</span>}
            {row.resource?.shortCircuit?.scope.matched === true && <span className="pill pill--matched">matched</span>}
          </span>
          {why !== undefined && <span className="cell__why">{why}</span>}
        </span>
        {props.withStack && <span className="cell cell--mono">{row.stackLabel}</span>}
        <TypeCell resourceType={row.resourceType} />
        {row.isStagePlaceholder ? (
          <span className="cell cell--change" data-placeholder="true">
            not evaluated
          </span>
        ) : (
          <span className="cell cell--change" data-known={row.changeTypeKnown}>
            {row.changeType}
          </span>
        )}
      </div>
      {open && (
        <RowDetail
          row={row}
          stack={props.stacks.get(row.stackKey)}
          hideNoise={props.hideNoise}
          withStack={props.withStack}
          query={props.query}
        />
      )}
    </div>
  );
}

/**
 * A stack's matched short-circuit pairs as one line. Opened, it shows the
 * count on each scope behind the match, then the rows themselves. A link that
 * names one of those rows opens the line too, so the row is not hidden.
 */
function PairsLine(props: ResourceRowsProps & { item: PairsItem }): React.ReactElement {
  const { item } = props;
  const open = props.open.has(item.key) || item.rows.some((r) => props.open.has(r.key));
  const toggle = (): void => {
    props.onToggle(item.key);
  };
  return (
    <div className="rowwrap" data-row-key={item.key}>
      <div
        className="row row--pairs"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        data-open={open}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggle();
          }
        }}
      >
        <span className="rail" data-tone="neutral" data-rank={SEVERITY_RANK.unevaluated} aria-hidden="true" />
        <Glyph severity="unevaluated" label="matched pairs" />
        <span className="cell cell--name">
          <span className="cell__name">
            <Chevron open={open} />
            {pairsTitle(item)}
            <span className="pill pill--matched">matched</span>
          </span>
          <span className="cell__why">{PAIRS_WHY}</span>
        </span>
        {props.withStack && <span className="cell cell--mono">{item.stackLabel}</span>}
        {item.resourceType === undefined ? (
          <span className="cell cell--type">several types</span>
        ) : (
          <TypeCell resourceType={item.resourceType} />
        )}
        <span className="cell cell--change" title="potential detaches + re-declared">
          {pairsChange(item)}
        </span>
      </div>
      {open && (
        <div className="pairs">
          <table className="pairs__scopes">
            <thead>
              <tr>
                <th>Scope</th>
                <th>Type</th>
                <th className="num">Potential detaches</th>
                <th className="num">Re-declared</th>
              </tr>
            </thead>
            <tbody>
              {scopeLines(item).map((line) => (
                <tr key={`${line.scope}|${line.resourceType}`}>
                  <td className="mono" title={line.scope}>
                    {line.label}
                  </td>
                  <td>
                    <TypeCell resourceType={line.resourceType} />
                  </td>
                  <td className="num">{line.detached}</td>
                  <td className="num">{line.redeclared}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {item.rows.map((row) => (
            <ResourceRow key={row.key} {...props} row={row} sub />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Resource rows, each opening in place beneath itself, with each stack's
 * matched short-circuit pairs folded into one line (`model/pairs.ts`).
 *
 * Not virtualized. Rows that open in place have no fixed height, and the
 * estates this reads are hundreds of rows, not tens of thousands; the stack
 * layout renders only the stacks someone opened. Sorting and filtering stay
 * pure functions in `model/view.ts`.
 */
export function ResourceRows(props: ResourceRowsProps): React.ReactElement {
  return (
    <div className="rows" data-with-stack={props.withStack}>
      {foldPairs(props.rows).map((item) =>
        item.kind === 'row' ? (
          <ResourceRow key={item.row.key} {...props} row={item.row} />
        ) : (
          <PairsLine key={item.key} {...props} item={item} />
        ),
      )}
    </div>
  );
}
