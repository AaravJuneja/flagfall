import { castlingSide } from "chessops/chess";
import { INITIAL_FEN, makeFen } from "chessops/fen";
import { ChildNode, defaultHeaders, makePgn, Node, PgnParser, startingPosition } from "chessops/pgn";
import { makeSan, parseSan } from "chessops/san";
import { kingCastlesTo, makeUci } from "chessops/util";

export function gameTitle(headers) {
  const names = [headers.get("White"), headers.get("Black")];
  if (names.some((name) => name && name !== "?")) return names.map((name) => name && name !== "?" ? name : "Unknown").join(" vs ");
  const event = headers.get("Event");
  return event && event !== "?" ? event : "Untitled game";
}

function createReader() {
  const games = [];
  let failure;
  const parser = new PgnParser((game, error) => {
    if (error) { failure = error; return; }
    if (game.moves.children.length || game.comments?.length || game.headers.has("FEN") || game.headers.has("FlagfallName") ||
        gameTitle(game.headers) !== "Untitled game") {
      games.push(game);
    }
  }, defaultHeaders, Infinity);
  return {
    parser,
    result() {
      if (failure) throw failure;
      if (!games.length) throw new Error("No chess games found in this PGN.");
      return { games };
    },
  };
}

export function readPgn(text) {
  const { parser, result } = createReader();
  parser.parse(text);
  return result();
}

export async function readPgnStream(stream) {
  const { parser, result } = createReader();
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) parser.parse(chunk, { stream: true });
  parser.parse("");
  return result();
}

export function moveEntry(position, move, chess960 = false) {
  if (!move || !position.isLegal(move) || position.isEnd()) return null;
  const side = castlingSide(position, move);
  const target = side && !chess960 ? { ...move, to: kingCastlesTo(position.turn, side) } : move;
  const after = position.clone();
  after.play(move);
  return { position: after, san: makeSan(position, move), uci: makeUci(target) };
}

export function addNode(tree, parent, entry) {
  const node = { ...entry, id: tree.length, parent: parent.id, children: [] };
  tree.push(node);
  parent.children.push(node);
  return node;
}

export function studyTree(game) {
  const start = startingPosition(game.headers);
  if (start.isErr) throw new Error("This game has an invalid position or an unsupported chess variant.");
  const position = start.unwrap();
  const fen = makeFen(position.toSetup());
  const chess960 = /960|fischer|^wild\//i.test(game.headers.get("Variant") ?? "") || /[A-Ha-h]/.test(fen.split(" ")[2]);
  const root = { id: 0, position, children: [], comments: game.comments };
  const tree = [root];
  const stack = [[game.moves, root]];
  while (stack.length) {
    const [source, parent] = stack.pop();
    for (const child of source.children) {
      const entry = moveEntry(parent.position, parseSan(parent.position, child.data.san), chess960);
      if (!entry) throw new Error(`Illegal move in PGN: ${child.data.san}. The board was left as it was.`);
      const { comments, startingComments, nags } = child.data;
      const node = addNode(tree, parent, { ...entry, comments, startingComments, nags });
      stack.push([child, node]);
    }
  }
  return { tree, fen, chess960 };
}

export function writeStudy(headers, nodes, fen) {
  const tags = new Map([...defaultHeaders(), ...headers]);
  if (fen !== INITIAL_FEN || tags.has("FEN")) {
    tags.set("SetUp", "1");
    tags.set("FEN", fen);
  }
  const moves = new Node();
  const children = [moves];
  for (const { parent, san, nags, startingComments, comments, review } of nodes.slice(1)) {
    const evaluation = review?.eval?.replace(/^#\+/, "#");
    const notes = evaluation && !comments?.some((comment) => comment.includes("[%eval")) ?
      [...(comments ?? []), `[%eval ${evaluation}]`] : comments;
    const child = new ChildNode({ san, nags, startingComments, comments: notes });
    children[parent].children.push(child);
    children.push(child);
  }
  return makePgn({ headers: tags, moves, comments: nodes[0].comments });
}
