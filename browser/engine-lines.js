import { castlingSide } from "chessops/chess";
import { makeSan, makeSanVariation } from "chessops/san";
import { kingCastlesTo, makeUci, parseUci } from "chessops/util";

export const ALTERNATIVE_PLIES = 10;

export function scoreText(mate, cp) {
  if (Number.isFinite(mate)) return `#${mate >= 0 ? "+" : ""}${mate}`;
  return Number.isFinite(cp) ? `${cp >= 0 ? "+" : ""}${(cp / 100).toFixed(2)}` : null;
}

export function variationLine(pos, variation, evaluation, depth) {
  if (!variation.length || !evaluation) return null;
  const first = variation[0];
  return { eval: evaluation, depth, move: makeSan(pos, first), uci: rootUci(pos, first), pv: makeSanVariation(pos, variation) };
}

function rootUci(pos, move) {
  const side = castlingSide(pos, move);
  return makeUci(side ? { ...move, to: kingCastlesTo(pos.turn, side) } : move);
}

function legalVariation(pos, moves, moveLimit) {
  const position = pos.clone();
  const variation = [];
  for (const uci of moves.trim().split(/\s+/, moveLimit)) {
    const move = parseUci(uci);
    if (!move || !position.isLegal(move)) break;
    variation.push(move);
    position.play(move);
  }
  return variation;
}

export function formatLine(pos, { moves, mate, cp }, depth, moveLimit) {
  const evaluation = scoreText(mate, cp);
  if (typeof moves !== "string" || !evaluation) return null;
  return variationLine(pos, legalVariation(pos, moves, moveLimit), evaluation, depth);
}

export function formatReviewLine(pos, { moves, mate, cp }, depth) {
  const evaluation = scoreText(mate, cp);
  if (typeof moves !== "string" || !evaluation) return null;
  // Review uses scores from successive batches, but only displays lines it keeps.
  const first = parseUci(moves.match(/^\s*(\S+)/)?.[1] ?? "");
  if (!first || !pos.isLegal(first)) return null;
  let variation, san, pv, continuation;
  return {
    eval: evaluation, depth, uci: rootUci(pos, first),
    get move() { return san ??= makeSan(pos, first); },
    get pv() { return pv ??= makeSanVariation(pos, variation ??= legalVariation(pos, moves)); },
    get moves() { return continuation ??= (variation ??= legalVariation(pos, moves)).map(makeUci); },
  };
}
