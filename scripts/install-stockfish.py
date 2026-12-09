import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from stockfish import install_main


if __name__ == "__main__":
    install_main()
