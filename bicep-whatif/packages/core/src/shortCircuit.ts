/**
 * Short-circuited resources, and the potential detaches they cause.
 *
 * When a resource's id depends on something Azure can only know during the
 * deploy, typically `reference(<identity>).principalId` inside a `guid()`, the
 * what-if cannot match the declared resource to the one already deployed. It
 * reports the declared one as `unsupported`, with the unevaluated template
 * expression for its id, and, because the stack already holds the deployed one
 * and nothing in the template names it, reports that as a *potential* detach
 * (or delete). Azure's `ShortCircuitedResourceId` warning says as much: "every
 * such resource will be marked as potentially deleted".
 *
 * So one unchanged role assignment arrives as two alarming rows, and a stack
 * with a hundred of them buries its real changes. This module pairs them back
 * up. Nothing in the payload links the two rows, so the pairing is by what both
 * sides do carry:
 *
 *   - the resource type, and
 *   - the scope: the id up to the resource's own `/providers/` segment. A
 *     detach carries it in its id; an unsupported row carries it in the
 *     arguments of the `extensionResourceId` / `resourceId` call its id is
 *     built from, which ARM has already evaluated to literals.
 *
 * Then counts are compared, per stack, per (type, scope). That is a count, not
 * an identity: a detach has no properties, so there is no principal or role to
 * compare, and a real removal plus a real addition on one scope looks exactly
 * like a pair. Everything here is careful to claim only that much:
 *
 *   - A scope is **matched** only when it holds at least as many re-declared
 *     resources as potential detaches. Fewer, and none of its detaches is
 *     touched, because there is no telling which of them is the real one.
 *   - Only a *potential* detach is paired. A definite one is Azure's own
 *     certainty and stays as it is.
 *   - A paired detach drops from protection loss to `unevaluated`, the rung its
 *     twin already sits on: it is exactly as unknown as the twin. A potential
 *     *delete* is labelled but keeps its rung, since a delete is never ranked
 *     down on a count.
 *   - Any id this cannot read is left unpaired, which leaves its detaches as
 *     loud as before. Failing to pair is always the safe direction.
 */
import type { ResourceRow, ShortCircuitScope } from './model.js';
import { SEVERITY_RANK, type SeverityReason } from './severity.js';

// ---------------------------------------------------------------------------
// A small reader for ARM template expressions.
// ---------------------------------------------------------------------------

/** The parts of the ARM expression language this module needs to see. */
export type TemplateExpression =
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'call'; name: string; args: TemplateExpression[] }
  | { kind: 'member'; target: TemplateExpression; name: string }
  | { kind: 'index'; target: TemplateExpression; index: TemplateExpression };

/** Deeper than any real id; a guard against a pathological payload, not a limit. */
const MAX_DEPTH = 64;

/**
 * Parse `[fn(args…)]` into a tree. Returns undefined for anything that is not
 * a whole, well-formed expression, including a `[[`-escaped literal string.
 * Never throws.
 */
export function parseTemplateExpression(text: string): TemplateExpression | undefined {
  const src = text.trim();
  if (!src.startsWith('[') || !src.endsWith(']') || src.startsWith('[[')) return undefined;
  let pos = 1;
  const end = src.length - 1;

  const skip = (): void => {
    while (pos < end && /\s/.test(src.charAt(pos))) pos += 1;
  };
  const fail = (): never => {
    throw new SyntaxError('unreadable expression');
  };

  const readString = (): TemplateExpression => {
    pos += 1; // opening quote
    let out = '';
    for (;;) {
      if (pos >= end) fail();
      const ch = src.charAt(pos);
      if (ch === "'") {
        if (src.charAt(pos + 1) === "'") {
          out += "'";
          pos += 2;
          continue;
        }
        pos += 1;
        return { kind: 'string', value: out };
      }
      out += ch;
      pos += 1;
    }
  };

  const readName = (): string => {
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(pos, end));
    if (!m) return fail();
    pos += m[0].length;
    return m[0];
  };

  const readPrimary = (depth: number): TemplateExpression => {
    if (depth > MAX_DEPTH) fail();
    skip();
    const ch = src.charAt(pos);
    if (ch === "'") return readString();
    if (/[-0-9]/.test(ch)) {
      const m = /^-?\d+(\.\d+)?/.exec(src.slice(pos, end));
      if (!m) return fail();
      pos += m[0].length;
      return { kind: 'number', value: Number(m[0]) };
    }
    const name = readName();
    skip();
    if (src.charAt(pos) !== '(') return fail();
    pos += 1;
    const args: TemplateExpression[] = [];
    skip();
    if (src.charAt(pos) === ')') {
      pos += 1;
      return { kind: 'call', name, args };
    }
    for (;;) {
      args.push(readExpression(depth + 1));
      skip();
      const next = src.charAt(pos);
      pos += 1;
      if (next === ')') return { kind: 'call', name, args };
      if (next !== ',') fail();
    }
  };

  const readExpression = (depth: number): TemplateExpression => {
    let node = readPrimary(depth);
    for (;;) {
      skip();
      const ch = src.charAt(pos);
      if (ch === '.') {
        pos += 1;
        node = { kind: 'member', target: node, name: readName() };
      } else if (ch === '[') {
        pos += 1;
        const index = readExpression(depth + 1);
        skip();
        if (src.charAt(pos) !== ']') fail();
        pos += 1;
        node = { kind: 'index', target: node, index };
      } else {
        return node;
      }
    }
  };

  try {
    const tree = readExpression(0);
    skip();
    return pos === end ? tree : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Scopes.
// ---------------------------------------------------------------------------

/** Where the stack itself lives, for an id function called without a subscription or group. */
export interface ScopeContext {
  subscriptionId?: string | undefined;
  resourceGroup?: string | undefined;
}

/** Pull the stack's subscription and group off its own resource id. */
export function scopeContextOf(stackResourceId: string | undefined): ScopeContext {
  if (stackResourceId === undefined) return {};
  const segments = stackResourceId.split('/').filter(Boolean);
  const at = (key: string): string | undefined => {
    const i = segments.findIndex((s) => s.toLowerCase() === key);
    return i >= 0 ? segments[i + 1] : undefined;
  };
  return { subscriptionId: at('subscriptions'), resourceGroup: at('resourcegroups') };
}

/**
 * A resource id's scope: everything before its last `/providers/`. For an
 * extension resource such as a role assignment that is the resource it is
 * assigned on; for an ordinary one it is the resource group or subscription.
 * Undefined for an id with no provider segment.
 */
export function scopeOfResourceId(id: string): string | undefined {
  const i = id.toLowerCase().lastIndexOf('/providers/');
  return i < 0 ? undefined : id.slice(0, i);
}

const literal = (e: TemplateExpression | undefined): string | undefined =>
  e?.kind === 'string' ? e.value : undefined;

const sameType = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function groupScope(subscriptionId: string | undefined, resourceGroup: string | undefined): string | undefined {
  if (subscriptionId === undefined) return undefined;
  return resourceGroup === undefined
    ? `/subscriptions/${subscriptionId}`
    : `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}`;
}

/** `Ns/t1/t2` with names `[n1, n2]` → `/providers/Ns/t1/n1/t2/n2`. Undefined when they don't line up. */
function providerPath(type: string, names: readonly string[]): string | undefined {
  const [namespace, ...types] = type.split('/');
  if (namespace === undefined || types.length === 0 || types.length !== names.length) return undefined;
  return `/providers/${namespace}${types.map((t, i) => `/${t}/${names[i] ?? ''}`).join('')}`;
}

/**
 * Where the type argument sits in a `resourceId`-family call: the first
 * literal that is a resource type, a namespace and at least one type joined by
 * slashes. The arguments before it are the subscription and group.
 */
function typeArgIndex(args: readonly TemplateExpression[], type?: string): number {
  return args.findIndex((a) => {
    const v = literal(a);
    if (v === undefined) return false;
    return type === undefined ? /^[A-Za-z][\w.]*\/[\w/]+$/.test(v) && !v.startsWith('/') : sameType(v, type);
  });
}

/**
 * The scope part of a `resourceId`-family call (subscription and group), from
 * the arguments before its type argument.
 */
function callScope(call: { name: string; args: TemplateExpression[] }, typeAt: number, ctx: ScopeContext): string | undefined {
  const before = call.args.slice(0, typeAt).map(literal);
  if (before.some((v) => v === undefined)) return undefined;
  switch (call.name.toLowerCase()) {
    case 'resourceid':
      if (before.length === 2) return groupScope(before[0], before[1]);
      if (before.length === 1) return groupScope(ctx.subscriptionId, before[0]);
      if (before.length === 0) return groupScope(ctx.subscriptionId, ctx.resourceGroup);
      return undefined;
    case 'subscriptionresourceid':
      if (before.length === 1) return groupScope(before[0], undefined);
      if (before.length === 0) return groupScope(ctx.subscriptionId, undefined);
      return undefined;
    case 'tenantresourceid':
      return before.length === 0 ? '' : undefined;
    default:
      return undefined;
  }
}

/** A whole resource id, when every part of it is known. Used for `extensionResourceId`'s scope argument. */
function evaluateId(e: TemplateExpression, ctx: ScopeContext, depth = 0): string | undefined {
  if (depth > MAX_DEPTH) return undefined;
  if (e.kind === 'string') return e.value;
  if (e.kind === 'member' && e.name.toLowerCase() === 'id' && e.target.kind === 'call' && e.target.args.length === 0) {
    const fn = e.target.name.toLowerCase();
    if (fn === 'resourcegroup') return groupScope(ctx.subscriptionId, ctx.resourceGroup);
    if (fn === 'subscription') return groupScope(ctx.subscriptionId, undefined);
    return undefined;
  }
  if (e.kind !== 'call') return undefined;
  if (e.name.toLowerCase() === 'extensionresourceid') {
    const scope = e.args[0] === undefined ? undefined : evaluateId(e.args[0], ctx, depth + 1);
    const type = literal(e.args[1]);
    const names = e.args.slice(2).map(literal);
    if (scope === undefined || type === undefined || names.some((n) => n === undefined)) return undefined;
    const path = providerPath(type, names as string[]);
    return path === undefined ? undefined : `${scope}${path}`;
  }
  const at = typeArgIndex(e.args);
  if (at < 0) return undefined;
  const scope = callScope(e, at, ctx);
  const type = literal(e.args[at]);
  const names = e.args.slice(at + 1).map(literal);
  if (scope === undefined || type === undefined || names.some((n) => n === undefined)) return undefined;
  const path = providerPath(type, names as string[]);
  return path === undefined ? undefined : `${scope}${path}`;
}

/**
 * The scope a short-circuited resource's id expression names, or undefined
 * when it cannot be read. Three forms are understood, the ones Bicep emits:
 *
 *   - `extensionResourceId(<scope>, <type>, …)`: the scope is the first
 *     argument (a role assignment on a vault, a queue, a registry…).
 *   - `resourceId([<sub>,] [<group>,] <type>, <name>…)`: the scope is the
 *     subscription and group before the type, defaulting to the stack's own.
 *   - `subscriptionResourceId` and `tenantResourceId`, likewise.
 *
 * The names after the type may be anything, `guid(…reference(…))` or a
 * `filter(split(format(…)))` that hides a parent's name; only the scope is
 * read, so a child resource pairs on its parent's group, not its parent.
 */
export function scopeOfExpression(id: string, resourceType: string, ctx: ScopeContext = {}): string | undefined {
  const tree = parseTemplateExpression(id);
  if (tree?.kind !== 'call') return undefined;
  if (tree.name.toLowerCase() === 'extensionresourceid') {
    const type = literal(tree.args[1]);
    if (type === undefined || !sameType(type, resourceType) || tree.args[0] === undefined) return undefined;
    return evaluateId(tree.args[0], ctx);
  }
  const at = typeArgIndex(tree.args, resourceType);
  return at < 0 ? undefined : callScope(tree, at, ctx);
}

// ---------------------------------------------------------------------------
// Pairing.
// ---------------------------------------------------------------------------

/** Why a paired row sits where it does. */
const PAIRED_DETACH: SeverityReason = {
  code: 'redeclaredUnderExpression',
  severity: 'unevaluated',
  detail:
    'A resource of this type is re-declared on the same scope under a name Azure works out only during the ' +
    'deploy, so this is most likely the same resource, kept. Counted, not proven.',
};

const PAIRED_TWIN: SeverityReason = {
  code: 'redeclaredUnderExpression',
  severity: 'unevaluated',
  detail:
    "Azure couldn't work out this resource's name before the deploy. A potential detach on the same scope " +
    'is most likely its deployed copy.',
};

/**
 * What a detach's own reasons may be for it to be ranked down when paired.
 * All three are consequences of one event, the resource leaving the stack: a
 * resource that leaves loses the stack's management and its deny assignment
 * with it. Anything else, such as an unrecognised change type, keeps its rank.
 */
const DETACH_REASONS: ReadonlySet<string> = new Set(['resourceDetached', 'managementLost', 'denyWeakened']);

const isPotential = (row: ResourceRow): boolean => row.changeCertainty?.toLowerCase() === 'potential';

function keyOf(resourceType: string, scope: string): string {
  return `${resourceType.toLowerCase()}|${scope.toLowerCase().replace(/\/+$/, '')}`;
}

export interface PairedRows {
  rows: ResourceRow[];
  /** Every (type, scope) holding both a potential detach or delete and a re-declared resource. */
  scopes: ShortCircuitScope[];
}

/**
 * Pair one stack's potential detaches with its short-circuited resources.
 * Returns new rows (the input is not changed) and the scopes it compared.
 */
export function pairShortCircuits(rows: readonly ResourceRow[], ctx: ScopeContext = {}): PairedRows {
  interface Side {
    scope: ShortCircuitScope;
    removed: number[];
    redeclared: number[];
  }
  const byKey = new Map<string, Side>();
  const sideFor = (resourceType: string, scope: string): Side => {
    const key = keyOf(resourceType, scope);
    let side = byKey.get(key);
    if (side === undefined) {
      side = {
        scope: { resourceType, scope, detached: 0, deleted: 0, redeclared: 0, matched: false },
        removed: [],
        redeclared: [],
      };
      byKey.set(key, side);
    }
    return side;
  };

  for (const [i, row] of rows.entries()) {
    if (row.resourceType.length === 0 || row.resourceId.length === 0) continue;
    if (row.resourceId.startsWith('[')) {
      if (row.changeType !== 'unsupported') continue;
      const scope = scopeOfExpression(row.resourceId, row.resourceType, ctx);
      if (scope === undefined) continue;
      sideFor(row.resourceType, scope).redeclared.push(i);
      continue;
    }
    if ((row.changeType === 'detach' || row.changeType === 'delete') && isPotential(row)) {
      const scope = scopeOfResourceId(row.resourceId);
      if (scope === undefined) continue;
      sideFor(row.resourceType, scope).removed.push(i);
    }
  }

  const scopes: ShortCircuitScope[] = [];
  const out = [...rows];
  for (const side of byKey.values()) {
    if (side.removed.length === 0 || side.redeclared.length === 0) continue;
    const s = side.scope;
    for (const i of side.removed) {
      if (rows[i]?.changeType === 'delete') s.deleted += 1;
      else s.detached += 1;
    }
    s.redeclared = side.redeclared.length;
    s.matched = s.redeclared >= s.detached + s.deleted;
    scopes.push(s);

    for (const i of side.removed) {
      const row = out[i];
      if (row === undefined) continue;
      const demote =
        s.matched && row.changeType === 'detach' && row.severityReasons.every((r) => DETACH_REASONS.has(r.code));
      out[i] = demote
        ? {
            ...row,
            severity: 'unevaluated',
            severityRank: SEVERITY_RANK.unevaluated,
            // The pairing decided the rung, so it goes first; the detach's own
            // reasons stay after it, so nothing Azure said is lost.
            severityReasons: [PAIRED_DETACH, ...row.severityReasons],
            shortCircuit: { side: 'removed', scope: s },
          }
        : { ...row, shortCircuit: { side: 'removed', scope: s } };
    }
    for (const i of side.redeclared) {
      const row = out[i];
      if (row === undefined) continue;
      out[i] = s.matched
        ? { ...row, severityReasons: [PAIRED_TWIN, ...row.severityReasons], shortCircuit: { side: 'redeclared', scope: s } }
        : { ...row, shortCircuit: { side: 'redeclared', scope: s } };
    }
  }
  return { rows: out, scopes };
}
