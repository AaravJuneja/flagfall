import { defaultPosition } from "chessops/variant";
import { makeFen, parseFen } from "chessops/fen";
import { parseVariant, startingPosition } from "chessops/pgn";
import { parseFen as readBoard } from "/assets/board.js";
import { downloadText } from "/assets/study-transfer.js";

function randomBackRank() {
  let number = Math.floor(Math.random() * 960);
  const rank = Array(8).fill("");
  rank[(number % 4) * 2 + 1] = "B";
  number = Math.floor(number / 4);
  rank[(number % 4) * 2] = "B";
  number = Math.floor(number / 4);
  const open = () => rank.flatMap((piece, file) => piece ? [] : [file]);
  rank[open()[number % 6]] = "Q";
  number = Math.floor(number / 6);
  const available = open();
  const pairs = available.flatMap((first, index) => available.slice(index + 1).map((second) => [first, second]));
  for (const file of pairs[number]) rank[file] = "N";
  open().forEach((file, index) => { rank[file] = "RKR"[index]; });
  return rank.join("");
}

export function variantStart(variant) {
  const rules = parseVariant(variant);
  if (!rules) return null;
  if (variant !== "Chess960") return makeFen(defaultPosition(rules).toSetup());
  const rank = randomBackRank();
  const rooks = "ABCDEFGH"[rank.lastIndexOf("R")] + "ABCDEFGH"[rank.indexOf("R")];
  return `${rank.toLowerCase()}/pppppppp/8/8/8/8/PPPPPPPP/${rank} w ${rooks}${rooks.toLowerCase()} - 0 1`;
}

export function positionFromInput(value, variant) {
  const fields = value.trim().split(/\s+/);
  if (fields.length < 4 || fields.length > (variant === "Three-check" ? 7 : 6) || fields.length === 5 && variant !== "Three-check") return null;
  if (variant === "Standard" && !/^(?:-|K?Q?k?q?)$/.test(fields[2])) return null;
  const setup = parseFen(value.trim());
  if (setup.isErr) return null;
  const tags = new Map([["Variant", variant], ["FEN", value.trim()]]);
  const result = startingPosition(tags);
  if (result.isErr) return null;
  const position = result.unwrap();
  const fen = makeFen(position.toSetup());
  if (variant === "Standard" && fen.split(" ")[2] !== fields[2]) return null;
  return { position, fen };
}

const PIECES = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };

export function downloadDiagram(fen, flipped) {
  const board = readBoard(fen);
  const contents = [];
  for (let index = 0; index < 64; index++) {
    const column = index % 8;
    const row = Math.floor(index / 8);
    const file = flipped ? 7 - column : column;
    const rank = flipped ? row + 1 : 8 - row;
    const square = "abcdefgh"[file] + rank;
    const y = row * 64;
    const x = column * 64;
    const color = (file + rank) % 2 ? "#865b35" : "#bf9e68";
    contents.push(`<rect x="${x}" y="${y}" width="64" height="64" fill="${color}"/>`);
    const piece = board.squares.get(square);
    const icon = piece && PIECES[piece.toLowerCase()];
    if (icon) {
      const white = piece === piece.toUpperCase();
      contents.push(`<text x="${x + 32}" y="${y + 48}" text-anchor="middle" fill="${white ? "#ffffff" : "#171914"}" stroke="${white ? "#302719" : "#f1dec2"}">${icon}</text>`);
    }
  }
  const turn = board.turn === "w" ? "White" : "Black";
  downloadText(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" role="img" font-family="DejaVu Sans, sans-serif" font-size="46" stroke-width="0.9"><title>Chess position, ${turn} to move</title>${contents.join("")}</svg>\n`, "flagfall-position.svg", "image/svg+xml");
}
