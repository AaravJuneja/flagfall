import { TABLEBASE_WIN } from "./board.js";

// Lichess's published formulas (lichess.org/page/accuracy and lila's Advice.scala).
export const JUDGEMENTS = {
  inaccuracy: { glyph: "?!", name: "Inaccuracy" },
  mistake: { glyph: "?", name: "Mistake" },
  blunder: { glyph: "??", name: "Blunder" },
};

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const winningChances = (cp) => 2 / (1 + Math.exp(-0.00368208 * cp)) - 1;

// "#+3" means White mates; "#-0" means White has been mated.
export function parseScore(text) {
  const raw = String(text ?? "");
  // Treat a tablebase win as decisive, like the ±10 pawn cap Lichess applies to scores.
  const won = raw.match(TABLEBASE_WIN);
  if (won) return { cp: won[1] === "1-0" ? 1000 : -1000, tablebase: true };
  const mate = raw.match(/^#([+-]?)(\d+)$/);
  if (mate) return { mate: Number(mate[2]), white: mate[1] !== "-" };
  const pawns = Number.parseFloat(raw);
  return Number.isFinite(pawns) ? { cp: Math.round(pawns * 100) } : null;
}

function winPercent(score) {
  const cp = score.mate === undefined ? score.cp : score.white ? 1000 : -1000;
  return 50 + 50 * winningChances(clamp(cp, -1000, 1000));
}

export function judgement(before, after, white) {
  const sign = white ? 1 : -1;
  if (before.cp !== undefined && after.cp !== undefined) {
    const drop = winningChances(before.cp * sign) - winningChances(after.cp * sign);
    return drop >= 0.3 ? "blunder" : drop >= 0.2 ? "mistake" : drop >= 0.1 ? "inaccuracy" : null;
  }
  const against = after.mate !== undefined && after.white !== white;
  if (before.cp !== undefined && against) {
    const cp = before.cp * sign;
    return cp < -999 ? "inaccuracy" : cp < -700 ? "mistake" : "blunder";
  }
  if (before.mate !== undefined && before.white === white && (after.cp !== undefined || against)) {
    const cp = (after.cp ?? 0) * sign;
    return cp > 999 ? "inaccuracy" : cp > 700 ? "mistake" : "blunder";
  }
  return null;
}

export function gameAccuracy(scores, startWhite, comparisons = []) {
  const wins = scores.map(winPercent);
  const size = clamp(Math.floor((wins.length - 1) / 10), 2, 8);
  const windows = Array.from({ length: Math.max(0, Math.min(size, wins.length) - 2) }, () => wins.slice(0, size));
  for (let i = 0; i === 0 || i + size <= wins.length; i++) windows.push(wins.slice(i, i + size));
  const weights = windows.map((values) => {
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    return clamp(Math.sqrt(variance), 0.5, 12);
  });
  const sides = { white: [], black: [] };
  for (let i = 0; i + 1 < wins.length; i++) {
    const white = (i % 2 === 0) === startWhite;
    const pair = comparisons[i]?.map(winPercent) ?? [wins[i], wins[i + 1]];
    const [before, after] = white ? pair : [pair[1], pair[0]];
    const accuracy = after >= before ? 100 :
      clamp(103.1668100711649 * Math.exp(-0.04354415386753951 * (before - after)) - 2.166924740191411, 0, 100);
    sides[white ? "white" : "black"].push([accuracy, weights[i]]);
  }
  const result = {};
  for (const [side, moves] of Object.entries(sides)) {
    if (!moves.length) continue;
    const weighted = moves.reduce((sum, [a, w]) => sum + a * w, 0) / moves.reduce((sum, [, w]) => sum + w, 0);
    const harmonic = moves.length / moves.reduce((sum, [a]) => sum + 1 / a, 0);
    result[side] = Math.round((weighted + harmonic) / 2);
  }
  return result;
}
