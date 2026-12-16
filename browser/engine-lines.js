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
  const side = castlingSide(pos, first);
  const move = side ? { ...first, to: kingCastlesTo(pos.turn, side) } : first;
  return { eval: evaluation, depth, move: makeSan(pos, first), uci: makeUci(move), pv: makeSanVariation(pos, variation) };
}

export function formatLine(pos, { moves, mate, cp }, depth, moveLimit) {
  if (typeof moves !== "string" || (!Number.isFinite(mate) && !Number.isFinite(cp))) return null;
  const position = pos.clone();
  const variation = [];
  for (const uci of moves.trim().split(/\s+/, moveLimit)) {
    const move = parseUci(uci);
    if (!move || !position.isLegal(move)) break;
    variation.push(move);
    position.play(move);
  }
  return variationLine(pos, variation, scoreText(mate, cp), depth);
}
