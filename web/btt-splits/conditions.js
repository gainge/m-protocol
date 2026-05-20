"use strict";

// Split condition DSL.
//
// AST nodes:
//   { eq:  [left, right] }   { neq: [left, right] }
//   { lt:  [left, right] }   { lte: [left, right] }
//   { gt:  [left, right] }   { gte: [left, right] }
//   { and: [expr, expr, ...] }
//   { or:  [expr, expr, ...] }
//   { not: expr }
//
// Operands inside leaf comparisons may be:
//   - a string starting with a letter/dot — interpreted as a memory path
//     (e.g. "stage.btargets.remaining", "player.active.position_y")
//   - any other JSON value — interpreted as a literal
//
// The virtual path prefix `player.active.*` is rewritten to
// `player.<resolvedPort>.*` (1..4) at evaluation/collection time.

const CMP = {
  eq: (a, b) => a === b,
  neq: (a, b) => a !== b,
  lt: (a, b) => a < b,
  lte: (a, b) => a <= b,
  gt: (a, b) => a > b,
  gte: (a, b) => a >= b,
};

function isPathString(v) {
  return typeof v === "string" && /^[a-zA-Z][\w.]*$/.test(v);
}

function resolvePath(path, activePort) {
  if (path.startsWith("player.active.")) {
    return "player." + activePort + path.slice("player.active".length);
  }
  return path;
}

function resolveOperand(operand, values, activePort) {
  if (isPathString(operand)) {
    return values[resolvePath(operand, activePort)];
  }
  return operand;
}

// Evaluate an AST against a flat values map keyed by full memory path.
// activePort is the 1-based port index used to resolve `player.active.*`.
// Returns true/false. An undefined operand causes the leaf to return false
// (we never want a split to fire on missing data).
function evaluate(expr, values, activePort) {
  if (expr == null || typeof expr !== "object") return false;

  if (expr.and) return expr.and.every((e) => evaluate(e, values, activePort));
  if (expr.or) return expr.or.some((e) => evaluate(e, values, activePort));
  if (expr.not) return !evaluate(expr.not, values, activePort);

  for (const op of Object.keys(CMP)) {
    if (op in expr) {
      const [l, r] = expr[op];
      const lv = resolveOperand(l, values, activePort);
      const rv = resolveOperand(r, values, activePort);
      if (lv === undefined || rv === undefined) return false;
      return CMP[op](lv, rv);
    }
  }
  return false;
}

// Walk the AST and collect every memory path referenced. Paths that use the
// `player.active.*` virtual prefix are returned in resolved form for the given
// activePort, so the caller can compare directly against incoming WS paths.
function collectPaths(expr, activePort, out) {
  out = out || new Set();
  if (expr == null || typeof expr !== "object") return out;

  if (expr.and) {
    for (const e of expr.and) collectPaths(e, activePort, out);
    return out;
  }
  if (expr.or) {
    for (const e of expr.or) collectPaths(e, activePort, out);
    return out;
  }
  if (expr.not) {
    collectPaths(expr.not, activePort, out);
    return out;
  }

  for (const op of Object.keys(CMP)) {
    if (op in expr) {
      for (const operand of expr[op]) {
        if (isPathString(operand)) out.add(resolvePath(operand, activePort));
      }
      return out;
    }
  }
  return out;
}

window.Conditions = { evaluate, collectPaths };
