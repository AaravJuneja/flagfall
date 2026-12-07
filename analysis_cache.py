import json
import sqlite3
import sys


class AnalysisCache:
    def __init__(self, path, engine_profile):
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.profile = engine_profile
        self.enabled = True
        self.connection = sqlite3.connect(path)
        try:
            # Checkpoints are written once per depth on the event loop. WAL without a sync per
            # commit keeps each write well under a millisecond; a power cut can only lose the
            # newest checkpoints, never corrupt older ones.
            self.connection.execute("PRAGMA journal_mode = WAL")
            self.connection.execute("PRAGMA synchronous = NORMAL")
            self.connection.execute("""
                CREATE TABLE IF NOT EXISTS analysis (
                    position TEXT PRIMARY KEY,
                    depth INTEGER NOT NULL,
                    lines TEXT NOT NULL
                )
            """)
        except sqlite3.Error:
            self.close()
            raise

    def close(self):
        self.connection.close()

    def key(self, board, count):
        # Identical FENs can have different repetition histories.
        return json.dumps([self.profile, count, board.root().fen(), [move.uci() for move in board.move_stack]])

    def load(self, key):
        if self.enabled:
            try:
                row = self.connection.execute("SELECT depth, lines FROM analysis WHERE position = ?", (key,)).fetchone()
                if row is not None:
                    return row[0], json.loads(row[1])
            except (sqlite3.Error, json.JSONDecodeError) as error:
                self.disable(error)
        return 0, []

    def save(self, key, depth, lines):
        if not self.enabled:
            return
        try:
            with self.connection:
                self.connection.execute("""
                    INSERT INTO analysis (position, depth, lines) VALUES (?, ?, ?)
                    ON CONFLICT(position) DO UPDATE SET depth = excluded.depth, lines = excluded.lines
                    WHERE excluded.depth > analysis.depth
                """, (key, depth, json.dumps(lines)))
        except sqlite3.Error as error:
            self.disable(error)

    def disable(self, error):
        self.enabled = False
        print(f"Analysis cache unavailable: {error}", file=sys.stderr, flush=True)
