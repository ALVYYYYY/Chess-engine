export const MATE = 30000;

const TT_EXACT = 0;
const TT_LOWER = 1;
const TT_UPPER = 2;

// Globaal geheugen voor berekende stellingen
const transpositionTable = new Map();

export function clearTT() {
    transpositionTable.clear();
}

export function search(board, { evaluate, timeMs, maxDepth, maxNodes }) {
    const startTime = performance.now();
    let nodes = 0;
    let abortSearch = false;
    let globalBestMove = null;
    let globalBestScore = -Infinity;
    let reachedDepth = 0;

    // Het recursieve hart van de engine met Alpha-Beta en Transposition Table
    function alphaBeta(board, depth, alpha, beta, ply) {
        if (abortSearch) return 0;

        // Verbreek het zoeken als de nodelimiet of de tijd is overschreden
        if (++nodes >= maxNodes) abortSearch = true;
        // Check de klok alleen elke 1024 nodes om CPU-tijd te besparen
        if (nodes % 1024 === 0 && performance.now() - startTime >= timeMs) {
            abortSearch = true;
        }
        if (abortSearch) return 0;

        // Check op einde wedstrijd
        if (board.isGameOver()) {
            if (board.isCheckmate()) return -MATE + ply; // Mat zo snel mogelijk forceren
            return 0; // Remise
        }

        // Bodem van de zoekboom bereikt: roep jouw neurale netwerk aan
        if (depth === 0) {
            return evaluate(board);
        }

        const hash = board.fen();
        const ttEntry = transpositionTable.get(hash);

        // 1. TT Lookup: Hebben we dit al eens berekend?
        if (ttEntry && ttEntry.depth >= depth) {
            if (ttEntry.flag === TT_EXACT) return ttEntry.value;
            if (ttEntry.flag === TT_LOWER && ttEntry.value > alpha) alpha = ttEntry.value;
            if (ttEntry.flag === TT_UPPER && ttEntry.value < beta) beta = ttEntry.value;
            if (alpha >= beta) return ttEntry.value; // Directe cutoff!
        }

        let bestScore = -Infinity;
        let bestMoveUci = null;
        const alphaOrig = alpha;

        const moves = board.moves({ verbose: true });

        // 2. Move Ordering: Test de eerder berekende beste zet altijd als allereerste!
        if (ttEntry && ttEntry.bestMove) {
            moves.sort((a, b) => {
                const aUci = a.from + a.to + (a.promotion || '');
                const bUci = b.from + b.to + (b.promotion || '');
                return (aUci === ttEntry.bestMove) ? -1 : (bUci === ttEntry.bestMove ? 1 : 0);
            });
        }

        // 3. Doorzoek de vertakkingen
        for (const move of moves) {
            const moveUci = move.from + move.to + (move.promotion || '');
            board.move(move);

            const score = -alphaBeta(board, depth - 1, -beta, -alpha, ply + 1);

            board.undo();

            if (abortSearch) return 0;

            if (score > bestScore) {
                bestScore = score;
                bestMoveUci = moveUci;
            }
            if (bestScore > alpha) {
                alpha = bestScore;
            }
            if (alpha >= beta) {
                break; // Alpha-Beta snoeiing
            }
        }

        // 4. Sla de afgewerkte resultaten op in de tabel
        if (!abortSearch) {
            let flag = TT_EXACT;
            if (bestScore <= alphaOrig) flag = TT_UPPER;
            else if (bestScore >= beta) flag = TT_LOWER;

            transpositionTable.set(hash, {
                value: bestScore,
                depth: depth,
                flag: flag,
                bestMove: bestMoveUci
            });
        }

        return bestScore;
    }

    // Iterative Deepening: Bouw de zoekboom laag per laag op.
    for (let d = 1; d <= maxDepth; d++) {
        const score = alphaBeta(board, d, -Infinity, Infinity, 0);

        // Stop de loop als de tijd op was, maar bewaar wel het resultaat van de vorige diepte
        if (abortSearch && d > 1) break;

        reachedDepth = d;
        globalBestScore = score;

        const rootEntry = transpositionTable.get(board.fen());
        if (rootEntry && rootEntry.bestMove) {
            globalBestMove = rootEntry.bestMove;
        }

        if (Math.abs(globalBestScore) > MATE - 100) break; // Geforceerd schaakmat gevonden
        if (performance.now() - startTime >= timeMs) break; // Tijdslimiet bereikt
    }

    // Fallback: Mocht de engine extreem weinig tijd hebben gehad
    if (!globalBestMove) {
        const moves = board.moves({ verbose: true });
        if (moves.length > 0) {
            const m = moves[0];
            globalBestMove = m.from + m.to + (m.promotion || '');
        } else {
            globalBestMove = '0000';
        }
    }

    return {
        depth: reachedDepth,
        nodes: nodes,
        timeMs: performance.now() - startTime,
        score: globalBestScore,
        move: globalBestMove
    };
}