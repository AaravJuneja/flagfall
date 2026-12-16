import { Chess } from "chessops/chess";
import { parseFen } from "chessops/fen";
import { Node } from "chessops/pgn";
import { parseUci } from "chessops/util";

export const mateDrills = [
  { id: "back-rank-white", fen: "7k/6pp/8/8/8/8/5PPP/R5K1 w - - 0 1", title: "Back-rank mate" },
  { id: "back-rank-black", fen: "r5k1/5ppp/8/8/8/8/6PP/7K b - - 0 1", title: "Back-rank mate" },
  { id: "queen-mate", fen: "7k/5Q2/6K1/8/8/8/8/8 w - - 0 1", title: "King and queen mate" },
  { id: "queen-mate-black", fen: "8/8/8/8/8/6k1/5q2/7K b - - 0 1", title: "King and queen mate" },
];

export const endgameDrills = {
  rook: { title: "King and rook endgame", fen: "k7/8/8/8/4K3/8/8/7R w - - 0 1" },
  queen: { title: "King and queen endgame", fen: "6k1/8/8/8/4K3/8/8/Q7 w - - 0 1" },
  pawn: { title: "King and pawn endgame", fen: "8/4k3/8/4K3/4P3/8/8/8 w - - 0 1" },
};

export function puzzleGame(puzzle) {
  const board = parseFen(puzzle.fen).chain((setup) => Chess.fromSetup(setup)).unwrap();
  if (board.isEnd()) throw new Error("Puzzle already ended");
  if (puzzle.solution) {
    const copy = board.clone();
    if (!Array.isArray(puzzle.solution) || !puzzle.solution.length) throw new Error("Puzzle has no solution");
    for (const uci of puzzle.solution) {
      const move = parseUci(uci);
      if (!move || !copy.isLegal(move) || copy.isEnd()) throw new Error("Invalid puzzle solution");
      copy.play(move);
    }
  }
  return { headers: new Map([["Event", puzzle.title], ["SetUp", "1"], ["FEN", puzzle.fen]]), moves: new Node() };
}

export function mateMove(position) {
  for (const [from, squares] of position.allDests()) {
    for (const to of squares) {
      const promotions = position.board.pawn.has(from) && (to < 8 || to >= 56) ? ["queen", "rook", "bishop", "knight"] : [undefined];
      for (const promotion of promotions) {
        const move = { from, to, promotion };
        const after = position.clone();
        after.play(move);
        if (after.isCheckmate()) return move;
      }
    }
  }
  return null;
}
