# Similar projects: chess reviews, commentary, and Guess the Elo

Researched December 16, 2026. Comparisons are based on public project documentation, code and examples where available. They describe the projects' published features; these are not hands-on performance or accuracy rankings.

**Closest matches:** [Chess Post-Mortem Skills](https://github.com/brumar/chess-postmortem-skills) for an engine-backed agent workflow with PGN, HTML, and video; [ChessBeast](https://github.com/rlefko/chessbeast) for automated annotation; [Kibitz](https://github.com/n0nick/kibitz) for story-led coaching; and [EloGuessr](https://eloguessr.net/) for the rating reveal. A GothamChess-inspired review can combine the useful parts: establish the game’s stakes, explain a few verified decisions, and end with a lesson.

## Agent skills, tools, and annotation pipelines

| Project | What it does | What is worth studying |
| --- | --- | --- |
| [Chess Post-Mortem Skills](https://github.com/brumar/chess-postmortem-skills) | MIT-licensed Claude Code skills for game and position analysis. Produces annotated PGN, a standalone viewer, and narrated video. Can align a think-aloud recording to PGN clocks. | Ask why the tempting move fails and test the opponent's most natural reply. Attribute a player's thoughts only to notes from that position. |
| [Chess Review Open](https://github.com/kevina0817-ctrl/chess-review-skill-en) | English agent skills for Stockfish-backed offline HTML reviews, legal-move practice, and an archive of recurring mistakes. The project code uses a noncommercial license. | Alternate between the played and suggested lines on the same board. |
| [AIchessCoach](https://github.com/Raphlaur4/AIchessCoach) | Claude Agent SDK portfolio project with Stockfish tools, MCP, and separate coaching skills by player level. | Audience instructions can change the explanation without changing the chess evidence. |
| [ChessBeast](https://github.com/rlefko/chessbeast) | CLI annotator using Stockfish, Maia2, and an LLM. The [architecture](https://github.com/rlefko/chessbeast/blob/main/docs/architecture.md) documents a quick sweep followed by deeper MultiPV at selected positions. | Verify more deeply where the story turns; human plausibility and objective move quality are separate inputs. |
| [jarvis-chess](https://github.com/sadanbermudez/jarvis-chess) | Stockfish-backed MCP server for PGN review and position facts. Has a separate `check_claims` tool for pins, hanging pieces, mate in one, and more. | Check individual claims against the board. Its [example evaluation](https://github.com/sadanbermudez/jarvis-chess/blob/main/evals/faithfulness-report.md) shows that providing engine context does not eliminate errors. |
| [Chess Review MCP](https://github.com/Chess-analysis-mcp/tintins-chess-analysis) | MIT-licensed MCP and interactive board with engine-backed explanations, game imports, and puzzles from past mistakes. | Show the played move, a useful alternative, and the punishment. Turn a real mistake into a drill. |
| [pgn-postmortem](https://github.com/diegoami/pgn-postmortem) | MIT-licensed static Markdown archive with move-by-move Stockfish analysis, annotated diagrams, opening departures, and lines for both improvement and punishment. | Keep reports readable in Git; measure changes in winning chances rather than treating every centipawn swing as equally important. |
| [chess-review-pipeline](https://github.com/kennethkimbrough/chess-review-pipeline) | Publishes a player's game reviews using an automated Stockfish sweep and checks AI-written move references and some tactic claims before publication. | Verify generated commentary before making it public, and separate the played line from what the engine suggested. |
| [Chess Game Animator](https://github.com/wdjoyner/chess-animator) | Manim pipeline to turn a PGN into video, with an evaluation bar and original notes keyed to the ply. | Anchor the script and visual cues to the same board position; sync using plies instead of guessed timestamps. |

## Game-review apps and websites

| Project | Where it fits |
| --- | --- |
| [Kibitz](https://github.com/n0nick/kibitz) | MIT-licensed mobile-first web app. Narrative summaries, a short headline for each turning point, alternative lines, and engine-grounded follow-up chat. Closest editorial analogue among the open-source apps. |
| [Patzer](https://github.com/SikamikanikoBG/patzer) | MIT-licensed self-hosted review and training suite with Stockfish, optional user-hosted LLM coaching, and game imports. |
| [Chess Review browser extension](https://github.com/T-Julsgaard/Chess-Review) | Open-source Chess.com and Lichess extension. Runs Stockfish in the browser and provides classifications, accuracy, a graph, and a performance estimate. |
| [what's this position](https://github.com/acunli/whatsthisposition) | GPL-licensed app with browser Stockfish and concrete explanations of sacrifices, alternative replies, and plans for each side. |
| [CARA](https://github.com/pguntermann/CARA) and [En Croissant](https://github.com/franciscoBSalgueiro/en-croissant) | Desktop tools for deeper engine review and PGN work. CARA supports interactive LLM summaries, while En Croissant offers engine game reports and repertoire tools. |
| [Lichess analysis and Studies](https://lichess.org/features) | Free baseline for engine analysis, PGN import/export, shared annotations, and mistake retry. Its [accuracy calculation](https://lichess.org/page/accuracy) is public. |
| [Chess.com Game Review](https://support.chess.com/en/articles/8584089-how-does-game-review-work) | Platform baseline for move labels, coach explanations, retry, and estimated game performance. That performance estimate is different from a recorded player rating. |
| [DecodeChess](https://decodechess.com/) and [Explain My Chess](https://explainmychess.com/) | Web alternatives for plain-language explanation. DecodeChess breaks a position into threats, plans, and piece roles. Explain My Chess offers browser-local engine review, with a separate optional coach. |
| [Aimchess](https://aimchess.com/) and [Maia Chess](https://maiachess.com/) | Aimchess turns game history into personalized drills. Maia complements engine strength with a model of what humans at different ratings tend to play. |
| [Chess2Story](https://chess2story.com/about) | Engine-backed coach reviews alongside fictional story and comic modes, all synced to the real move sequence. Closest match for story-first presentation. |
| [RV Chess](https://rvchess.com/plugin) and [Lumichess](https://lumichess.com/developers/mcp) | Hosted options for assistant workflows. RV Chess has an interactive review in MCP Apps hosts; Lumichess returns position or game data and web links. |

## Guess the Elo, research, and reusable data

| Project | What it offers |
| --- | --- |
| [EloGuessr](https://eloguessr.net/), [EloGuess](https://eloguess.com/), and [RV Chess Guess the Elo](https://rvchess.com/guess-the-elo) | Playable rating quizzes. RV Chess shows one target side and names the source rating pool. EloGuessr also supports user-supplied PGNs for custom sessions. |
| [kamui-fin/guess-the-elo](https://github.com/kamui-fin/guess-the-elo) and [hieuimba/Guess-The-ELO](https://github.com/hieuimba/Guess-The-ELO) | Community implementations inspired by the format. The first uses Chess.com games and lets you guess each side or the average; the second uses Lichess games in a multiple-choice quiz. |
| [Ai-Guess-the-elo](https://github.com/HliasOuzounis/Ai-Guess-the-elo), [RatingNet](https://github.com/AstroBoy1/RatingNet), and [Chessable's Rating Your Moves](https://www.chessable.com/blog/rating-your-moves-guess-the-elo-move-by-move) | Modeling examples, from Stockfish features or move-and-clock models to updating a rating-band distribution over a game. Treat results as population-dependent estimates; one game is noisy, and rating pools differ. |
| [Concept-guided Chess Commentary](https://github.com/ml-postech/concept-guided-chess-commentary) and [ChessGPT](https://github.com/waterhorse1/ChessGPT) | Research code for chess language generation. The [concept-guided paper](https://arxiv.org/abs/2410.20811) gives a useful precedent for selecting specific chess concepts and checking factual commentary. |
| [Maia-3](https://github.com/CSSLab/maia3) and [Nova](https://github.com/novachessai/novachess-engine) | Human-move prediction models. Useful for testing whether a candidate is plausible for a given audience; use Stockfish or a tablebase to assess the position itself. |
| [Stockfish](https://github.com/official-stockfish/Stockfish), [python-chess](https://github.com/niklasf/python-chess), and [chessops](https://github.com/niklasf/chessops) | Engine search, PGN/FEN and legal-move tools in Python, and chess rules in TypeScript, respectively. Use rules to verify the moves and an engine to support the evaluation. |
| [Lichess Open Database](https://database.lichess.org/), [opening names](https://github.com/lichess-org/chess-openings), and [tablebase server](https://github.com/lichess-org/lila-tablebase) | Rated game scores, clocks, broadcast scores, engine evaluations, and puzzles from the database; opening lookup and provable outcomes for eligible endgames from the other two projects. |
