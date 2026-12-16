"""Generate the browser's CC0 ECO index from a local lichess-org/chess-openings clone."""

from pathlib import Path
import csv
import io
import json
import sys

import chess.pgn


def main():
    source = Path(sys.argv[1])
    output = Path(sys.argv[2])
    index = {}
    for filename in "abcde":
        with (source / f"{filename}.tsv").open(encoding="utf-8") as file:
            for opening in csv.DictReader(file, delimiter="\t"):
                game = chess.pgn.read_game(io.StringIO(opening["pgn"]))
                if game is None or game.errors:
                    raise ValueError(f"Invalid opening: {opening['pgn']}")
                position = game.end().board().epd(en_passant="legal")
                if position in index:
                    raise ValueError(f"Repeated opening position: {position}")
                index[position] = [opening["eco"], opening["name"], opening["pgn"]]
    output.write_text(json.dumps(index, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
