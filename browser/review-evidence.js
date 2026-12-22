import { castlingSide } from "chessops/chess";
import { makeSan, makeSanVariation } from "chessops/san";
import { kingCastlesTo, makeSquare, makeUci, parseUci } from "chessops/util";
import { whiteShare } from "/assets/board.js";
import { JUDGEMENTS, judgement, parseScore } from "/assets/game-accuracy.js";

export const REVIEW_LABELS = {
  ...JUDGEMENTS,
  best: { name: "Best found" },
  good: { name: "Good" },
  forced: { name: "Forced", glyph: "□" },
  only: { name: "Only move", glyph: "□" },
  great: { name: "Great", glyph: "!" },
  brilliant: { name: "Brilliant", glyph: "!!" },
  miss: { name: "Miss", glyph: "?" },
  uncertain: { name: "Unconfirmed" },
};

const MATERIAL = { pawn: 1, knight: 3, bishop: 3, rook: 5, queen: 9, king: 0 };
const PROMOTIONS = ["queen", "rook", "bishop", "knight"];

export function legalReviewMoves(position, count = Infinity) {
  const result = [];
  for (const [from, targets] of position.allDests()) {
    for (const to of targets) {
      const move = { from, to };
      const side = castlingSide(position, move);
      if (side) result.push({ from, to: kingCastlesTo(position.turn, side) });
      else if (position.board.pawn.has(from) && (to < 8 || to >= 56)) {
        for (const promotion of PROMOTIONS) result.push({ ...move, promotion });
      } else result.push(move);
      if (result.length >= count) return result;
    }
  }
  return result;
}

export function moverShare(line, color) {
  return color === "white" ? whiteShare(line.eval) : 1 - whiteShare(line.eval);
}

function grade(best, played, color) {
  const before = parseScore(best?.eval);
  const after = parseScore(played?.eval);
  return before && after ? judgement(before, after, color === "white") : null;
}

export function scoreGap(best, played, color) {
  return best?.eval && played?.eval ? Math.max(0, moverShare(best, color) - moverShare(played, color)) : 0;
}

export function afterPlayed(entry, node, line) {
  const moves = [node.uci, ...(line?.moves ?? [])];
  let pv;
  return {
    eval: line?.eval, depth: line?.depth, uci: node.uci, move: node.san, moves,
    get pv() { return pv ??= makeSanVariation(entry.position, moves.map(parseUci)); },
  };
}

export function assessMove(entry, node, root, after, paired = root) {
  const { turn } = entry.position;
  const candidates = root?.lines ?? [];
  const [choice, runner] = candidates;
  const matching = paired?.lines.find(({ uci }) => uci === node.uci);
  const played = matching ?? afterPlayed(entry, node, after);
  const best = paired?.lines.find(({ uci }) => uci === choice?.uci) ?? choice;
  const severity = grade(best, played, turn);
  const loss = scoreGap(best, played, turn);
  return { entry, node, choice: best, candidates, runner, played, loss, severity, kind: "uncertain", basis: "preliminary" };
}

export function changedVerdict(result, playedUci, turn) {
  const { lines, previous } = result ?? {};
  if (!previous?.length || !lines?.length) return false;
  const [best, second] = lines;
  const [oldBest, oldSecond] = previous;
  if (best.uci !== oldBest.uci && Math.max(scoreGap(best, second, turn), scoreGap(oldBest, oldSecond, turn)) >= 0.05) return true;
  const played = lines.find(({ uci }) => uci === playedUci);
  const oldPlayed = previous.find(({ uci }) => uci === playedUci);
  return !!(played && oldPlayed && grade(best, played, turn) !== grade(oldBest, oldPlayed, turn));
}

function offeredPiece(entry, node, replies) {
  const fromMove = parseUci(node.uci);
  const took = MATERIAL[entry.position.board.get(fromMove.to)?.role] ?? 0;
  let offer;
  for (const move of replies) {
    const target = node.position.board.get(move.to);
    if (target?.color !== entry.position.turn || MATERIAL[target.role] < 3 || MATERIAL[target.role] <= took) continue;
    if (!offer || MATERIAL[target.role] > MATERIAL[offer.role]) offer = { square: move.to, role: target.role };
  }
  return offer;
}

export function sacrificeSearches(decision) {
  const { entry, node, choice, runner } = decision;
  const turn = entry.position.turn;
  if (!choice || choice.uci !== node.uci || !runner || moverShare(choice, turn) < 0.45 ||
      moverShare(runner, turn) >= 0.75 || scoreGap(choice, runner, turn) < 0.10 || node.position.isEnd()) return null;
  const replies = legalReviewMoves(node.position);
  const offer = offeredPiece(entry, node, replies);
  if (!offer) return null;
  const accept = [];
  const decline = [];
  for (const move of replies) {
    (move.to === offer.square ? accept : decline).push(makeUci(move));
  }
  return accept.length && decline.length ? { offer, accept, decline } : null;
}

export function soundOffer(decision, probe, accepted, declined) {
  const { node, entry } = decision;
  const capture = parseUci(accepted?.moves?.[0] ?? "");
  if (!capture || !declined || [accepted, declined].some((line) => moverShare(line, entry.position.turn) < 0.45)) return null;
  const reply = parseUci(accepted.moves[1] ?? "");
  const attacker = node.position.board.get(capture.from);
  if (reply?.to === capture.to && MATERIAL[attacker.role] >= MATERIAL[probe.offer.role]) return null;
  return { ...probe.offer, accepted: afterPlayed(entry, node, accepted), declined: afterPlayed(entry, node, declined) };
}

export function promoteDecision(decision, previous) {
  const { entry, node, choice, runner, played, severity, sacrifice, basis } = decision;
  if (basis !== "verified" || !choice || !played.eval) return;
  const turn = entry.position.turn;
  const best = moverShare(choice, turn);
  const found = moverShare(played, turn);
  const next = runner ? moverShare(runner, turn) : best;
  decision.kind = severity ?? (choice.uci === node.uci ? "best" : "good");
  if (sacrifice) decision.kind = "brilliant";
  else if (choice.uci === node.uci && best >= 0.42 && next <= 0.25 && best - next >= 0.15) decision.kind = "only";
  else if (choice.uci === node.uci && best >= 0.42 && next < 0.75 && best - next >= 0.15) decision.kind = "great";
  else if (severity && previous?.basis === "verified" && previous.severity && best >= 0.74 && found >= 0.35 && found < 0.64) {
    decision.kind = "miss";
  }
}

export function needsRecheck(decision, result) {
  const { entry, node, choice, runner, loss, severity } = decision;
  const { turn } = entry.position;
  return !choice || !runner || severity || loss >= 0.035 || scoreGap(choice, runner, turn) >= 0.10 ||
    changedVerdict(result, node.uci, turn) || parseScore(choice.eval)?.mate !== undefined;
}

export function confirmDecision(decision, root, paired, targetDepth) {
  const { entry, node, choice, played, severity } = decision;
  if (!choice || choice.depth < targetDepth || played.depth !== choice.depth || paired?.lines[0]?.uci !== choice.uci ||
      !paired.lines.includes(played)) return;
  const oldBest = paired.previous?.[0];
  const oldPlayed = paired.previous?.find(({ uci }) => uci === node.uci);
  if (!oldBest || !oldPlayed || oldBest.uci !== choice.uci || grade(oldBest, oldPlayed, entry.position.turn) !== severity) return;
  if (paired === root && (decision.runner?.uci !== root.previous[1]?.uci ||
      scoreGap(oldBest, root.previous[1], entry.position.turn) < 0.10)) decision.runner = undefined;
  decision.basis = "verified";
}

export function isTurningPoint(decision) {
  return decision?.basis === "verified" && (decision.severity || ["only", "great", "brilliant"].includes(decision.kind));
}

export function describeDecision({ entry, node, played, choice, runner, kind, sacrifice }) {
  if (kind === "forced") return `${node.san} was the only legal move.`;
  if (sacrifice) return `${node.san} allows the ${sacrifice.role} on ${makeSquare(sacrifice.square)} to be taken. Stockfish checked both taking it and declining it.`;
  if (!choice) return "The search did not return a complete comparison.";
  if (choice.uci === node.uci) {
    return runner ? `${node.san} was Stockfish’s first choice. ${runner.move} was the strongest alternative it found.` :
      `${node.san} was Stockfish’s first choice.`;
  }
  const reply = parseUci(played.moves[1] ?? "");
  const captured = reply && node.position.board.get(reply.to);
  const first = reply ? `Stockfish’s line after ${node.san} starts with ${makeSan(node.position, reply)}${captured?.color === entry.position.turn ? `, capturing the ${captured.role} on ${makeSquare(reply.to)}` : ""}.` :
    `Stockfish prefers ${choice.move} to ${node.san}.`;
  const alternative = entry.position.clone();
  const original = node.position.clone();
  alternative.play(parseUci(choice.moves[0]));
  for (const uci of played.moves.slice(1)) {
    const move = parseUci(uci);
    if (!alternative.isLegal(move)) {
      if (original.turn === entry.position.turn) break;
      const attacker = original.board.get(move.from);
      const replacement = alternative.board.get(move.from);
      if (attacker && (replacement?.role !== attacker.role || replacement.color !== attacker.color)) {
        return `${first} After ${choice.move}, that sequence breaks: the ${attacker.role} on ${makeSquare(move.from)} is no longer there to play ${makeSan(original, move)}.`;
      }
      return `${first} After ${choice.move}, the same continuation breaks at ${makeSan(original, move)}.`;
    }
    alternative.play(move);
    original.play(move);
  }
  return reply ? `${first} Compare that with ${choice.move} in the better line.` : first;
}
