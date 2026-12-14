/**
 * Game catalog. Each entry carries the mechanics and analysis focus that the
 * reasoning prompt uses, so adding a game is a data change rather than a code
 * change. `probability` marks titles where NEXUS can compute grounded odds.
 */

export const CATEGORIES = [
  { id: 'aviator', label: 'Aviator', blurb: 'Multiplier rounds, single cash-out' },
  { id: 'chicken-road', label: 'Chicken Road', blurb: 'Lane-by-lane risk climbing' },
  { id: 'mines', label: 'Mines / Bomb', blurb: 'Hidden hazard grids' },
  { id: 'crash', label: 'Crash Games', blurb: 'Rising multiplier cash-out' },
  { id: 'puzzle', label: 'Puzzle Games', blurb: 'Board and logic challenges' },
  { id: 'strategy', label: 'Strategy Games', blurb: 'Turn-based tactical play' },
  { id: 'other', label: 'Other Supported', blurb: 'Anything else NEXUS can read' },
];

export const GAMES = [
  {
    id: 'mines-classic',
    name: 'Mines Classic',
    category: 'mines',
    icon: '💣',
    blurb: 'Five-by-five grid with hidden mines; each safe tile raises the multiplier.',
    mechanics: [
      'Mines are placed randomly before the first pick and never move.',
      'Each revealed safe tile increases the multiplier; one mine ends the round.',
      'The number of mines is chosen by the player before the round starts.',
    ],
    focus: [
      'Read how many tiles are revealed and how many mines remain.',
      'State the exact next-pick safe probability from the visible grid.',
      'Explain the multiplier step-up in terms of risk, not a predicted outcome.',
    ],
    risks: [
      'Deeper picks multiply payout and risk together; there is no safe pattern.',
      'Hidden mine positions cannot be inferred from previous rounds.',
    ],
    tags: ['mines', 'grid', 'probability'],
    probability: 'mines',
  },
  {
    id: 'bomb-rush',
    name: 'Bomb Rush',
    category: 'mines',
    icon: '🧨',
    blurb: 'Tile-clearing round where revealed tiles narrow the remaining board.',
    mechanics: [
      'The board hides a fixed number of bombs for the whole round.',
      'Revealed tiles are removed from the pool of unknown tiles.',
      'Cash-out is available after every safe reveal.',
    ],
    focus: [
      'Count the revealed tiles and the declared bomb count.',
      'Give the exact survival odds for the next reveal.',
      'Describe the cash-out option available on screen.',
    ],
    risks: [
      'Odds worsen with every reveal because the bomb count stays the same.',
      'No strategy can locate a bomb before it is revealed.',
    ],
    tags: ['mines', 'bombs', 'tiles'],
    probability: 'mines',
  },
  {
    id: 'crash-x',
    name: 'Crash X',
    category: 'crash',
    icon: '📈',
    blurb: 'Rising multiplier that ends at an unknown crash point.',
    mechanics: [
      'The multiplier climbs until the round ends.',
      'Cashing out locks the multiplier shown at that moment.',
      'The crash point is generated per round and is independent of history.',
    ],
    focus: [
      'Read the current multiplier and any auto cash-out setting.',
      'Frame the decision as risk exposure, not prediction.',
      'Point out that past rounds do not change the next crash point.',
    ],
    risks: [
      'Long red streaks do not make a crash more or less likely next round.',
      'Auto cash-out is the only consistent way to cap exposure.',
    ],
    tags: ['crash', 'multiplier'],
    probability: 'crash',
  },
  {
    id: 'spaceman',
    name: 'Spaceman',
    category: 'crash',
    icon: '🚀',
    blurb: 'Ascent multiplier with a single cash-out decision per round.',
    mechanics: [
      'A multiplier rises while the round is active.',
      'The player may cash out at any time before the round ends.',
      'Round endings are random and cannot be read from the animation.',
    ],
    focus: [
      'Describe the visible multiplier and the cash-out control.',
      'Explain the trade-off between waiting and losing the stake.',
      'Be explicit that the end point is unknowable in advance.',
    ],
    risks: [
      'The visual ascent implies no hidden pattern or safe threshold.',
      'Holding for a round target is a risk choice, not a prediction.',
    ],
    tags: ['crash', 'multiplier', 'spaceman'],
    probability: 'crash',
  },
  {
    id: 'match-three',
    name: 'Match Three',
    category: 'puzzle',
    icon: '🍬',
    blurb: 'Tile-matching board where each swap changes the available combinations.',
    mechanics: [
      'Swapping two adjacent tiles forms lines of three or more.',
      'Matched tiles clear and the board settles with new tiles.',
      'Objectives are usually a score, a collection target or a limited move count.',
    ],
    focus: [
      'Identify the objective and remaining moves on screen.',
      'Name the highest-value move and why it is highest-value.',
      'Mention any special tiles that can be created or combined.',
    ],
    risks: [
      'Moves spent without creating special tiles reduce later options.',
      'Random refills can invalidate a plan made several moves ahead.',
    ],
    tags: ['puzzle', 'match', 'board'],
    probability: null,
  },
  {
    id: 'word-grid',
    name: 'Word Grid',
    category: 'puzzle',
    icon: '🔤',
    blurb: 'Letter grid where valid words are found by connecting adjacent letters.',
    mechanics: [
      'Words are formed from letters that touch on the grid.',
      'Each letter tile is usually usable once per word.',
      'Longer words score more and often reveal bonus letters.',
    ],
    focus: [
      'Read the letters currently visible on the grid.',
      'Suggest the longest valid words that use the available letters.',
      'Point out letters that unlock bonus or special tiles.',
    ],
    risks: [
      'Short words may block better combinations later in timed rounds.',
      'Guessing letters without a target word wastes the board layout.',
    ],
    tags: ['puzzle', 'word', 'letters'],
    probability: null,
  },
  {
    id: 'aviator',
    name: 'Aviator',
    category: 'aviator',
    icon: '✈️',
    blurb: 'Plane multiplier that can crash at any moment; cash out before it flies away.',
    mechanics: [
      'A multiplier rises continuously from 1.00x until the round crashes.',
      'Cash-out locks the current multiplier; waiting longer risks losing the stake.',
      'Round outcomes are generated by the operator and are not predictable from past rounds.',
    ],
    focus: [
      'Read the visible multiplier, timer and any listed previous round results.',
      'Describe the cash-out trade-off currently on screen.',
      'Explain that each round is independent and the next crash point cannot be known.',
    ],
    risks: [
      'Chasing a crash after a long red streak is a fallacy — rounds are independent.',
      'Auto cash-out limits are the only reliable control over risk.',
    ],
    tags: ['crash', 'multiplier', 'aviator', 'spribe'],
    probability: 'crash',
    captureHints: ['multiplier value', 'round timer', 'history strip', 'cash out and bet buttons'],
  },
  {
    id: 'chicken-road',
    name: 'Chicken Road',
    category: 'chicken-road',
    icon: '🐔',
    blurb: 'Step forward lane by lane; each lane hides a hazard and raises the payout.',
    mechanics: [
      'The player advances through lanes; a wrong lane ends the run.',
      'Each successful lane multiplies the payout and increases the danger of the next.',
      'Hazard placement is decided by the operator, not by visible patterns.',
    ],
    focus: [
      'Identify the current lane, the lanes already cleared and the next step.',
      'Explain the increasing risk per lane and the cash-out option.',
      'Never claim to know which lane is safe.',
    ],
    risks: [
      'Deep runs have low survival probability even when the payout looks large.',
      'Cashing out early is the only way to guarantee keeping a profit.',
    ],
    tags: ['chicken', 'lanes', 'risk', 'inout'],
    probability: null,
    captureHints: ['lane grid', 'current lane marker', 'cash out button', 'next multiplier'],
  },
  {
    id: 'mines',
    name: 'Mines',
    category: 'mines',
    icon: '💣',
    blurb: 'Reveal safe tiles on a grid seeded with hidden mines.',
    mechanics: [
      'A grid of tiles hides a fixed number of mines chosen before the round.',
      'Each safe reveal increases the multiplier; a mine ends the round.',
      'Mine positions are hidden and cannot be inferred from revealed tiles.',
    ],
    focus: [
      'Read the grid size, the number of mines and the tiles already revealed.',
      'Use exact probability for the next pick from the visible mine count.',
      'State clearly that no tile is known to be safe.',
    ],
    risks: [
      'Probability of a safe pick falls as safe tiles are consumed.',
      'A high multiplier is compensation for risk, not evidence of a safe tile.',
    ],
    tags: ['mines', 'grid', 'bomb', 'stake'],
    probability: 'mines',
    captureHints: ['grid size', 'mine count selector', 'revealed tiles', 'current multiplier'],
  },
  {
    id: 'bomb-defuse',
    name: 'Bomb Defuse',
    category: 'mines',
    icon: '🧨',
    blurb: 'Cut or pick under hidden hazards with a rising payout ladder.',
    mechanics: [
      'A set of choices hides a limited number of hazards.',
      'Each safe choice advances the payout ladder.',
      'Remaining hazards are unknown to the player.',
    ],
    focus: [
      'Count visible safe and unsafe picks already resolved.',
      'Compute the next-pick probability from the remaining hazard count.',
      'Explain the cash-out ladder position.',
    ],
    risks: ['Late stages carry very low survival odds.'],
    tags: ['bomb', 'defuse', 'hazard'],
    probability: 'mines',
    captureHints: ['remaining picks', 'payout ladder', 'hazard count'],
  },
  {
    id: 'crash',
    name: 'Crash',
    category: 'crash',
    icon: '📈',
    blurb: 'Classic crash multiplier with a live curve and history.',
    mechanics: [
      'The multiplier rises until the round busts.',
      'Players cash out before the bust to keep the stake multiplied.',
      'Round results are independent.',
    ],
    focus: [
      'Read the current multiplier and any visible history.',
      'Summarise recent results only as history, never as a forecast.',
      'Explain bankroll-safe cash-out targets.',
    ],
    risks: ['Past results do not change the next round distribution.'],
    tags: ['crash', 'multiplier', 'bcgame'],
    probability: 'crash',
    captureHints: ['multiplier', 'curve', 'history', 'bet controls'],
  },
  {
    id: 'jetx',
    name: 'JetX',
    category: 'crash',
    icon: '🚀',
    blurb: 'Rocket multiplier that can eject at any time.',
    mechanics: [
      'A multiplier climbs while the rocket flies.',
      'Ejecting locks the multiplier; the rocket can leave at any moment.',
      'Outcomes are operator-generated.',
    ],
    focus: [
      'Read the live multiplier and auto-eject settings.',
      'Explain the risk of waiting past the target multiplier.',
      'Never predict the ejection point.',
    ],
    risks: ['Manual timing is unreliable; auto-eject caps variance.'],
    tags: ['crash', 'rocket', 'jetx'],
    probability: 'crash',
    captureHints: ['multiplier', 'auto eject field', 'history'],
  },
  {
    id: 'limbo',
    name: 'Limbo',
    category: 'other',
    icon: '🎯',
    blurb: 'Pick a target multiplier and hope the drawn result exceeds it.',
    mechanics: [
      'The player sets a target multiplier.',
      'A result is drawn; the bet wins when the result is at or above the target.',
      'Win probability falls as the target rises.',
    ],
    focus: [
      'Read the target multiplier and the stated win chance.',
      'Explain the inverse relationship between target and probability.',
      'Describe expected value without promising profit.',
    ],
    risks: ['High targets fail most of the time.'],
    tags: ['limbo', 'target', 'probability'],
    probability: null,
    captureHints: ['target multiplier', 'win chance', 'result'],
  },
  {
    id: 'plinko',
    name: 'Plinko',
    category: 'other',
    icon: '🎰',
    blurb: 'Ball drops through pegs into multiplier slots.',
    mechanics: [
      'Balls fall through a peg board into payout slots.',
      'Slot multipliers are fixed and displayed on screen.',
      'Rows and risk level change the distribution.',
    ],
    focus: [
      'Read the risk level, row count and slot multipliers.',
      'Explain that the centre slots are most likely and edges pay most.',
      'Describe variance rather than predicting a drop.',
    ],
    risks: ['Edge slots are rare despite large multipliers.'],
    tags: ['plinko', 'drops', 'variance'],
    probability: null,
    captureHints: ['risk selector', 'rows', 'slot multipliers'],
  },
  {
    id: 'dice',
    name: 'Dice',
    category: 'other',
    icon: '🎲',
    blurb: 'Roll over or under a threshold with adjustable payout.',
    mechanics: [
      'The player chooses a roll target and win direction.',
      'The payout multiplier scales inversely with win chance.',
      'Rolls are independent.',
    ],
    focus: [
      'Read the threshold, direction and displayed win chance.',
      'Explain how changing the threshold moves probability and payout.',
      'Keep recommendations about stake sizing, not prediction.',
    ],
    risks: ['Long losing streaks are normal at low win chance.'],
    tags: ['dice', 'roll', 'threshold'],
    probability: null,
    captureHints: ['threshold slider', 'win chance', 'multiplier'],
  },
  {
    id: 'tower',
    name: 'Tower',
    category: 'mines',
    icon: '🏗️',
    blurb: 'Climb floors by picking the safe tile on each level.',
    mechanics: [
      'Each floor presents several tiles with one or more hazards.',
      'A safe pick unlocks the next floor and a higher multiplier.',
      'Hazard placement is hidden.',
    ],
    focus: [
      'Read the current floor, tiles per floor and hazard count.',
      'Compute the per-floor safe probability.',
      'Explain the cumulative survival odds of climbing further.',
    ],
    risks: ['Cumulative survival falls quickly across floors.'],
    tags: ['tower', 'floors', 'mines'],
    probability: 'mines',
    captureHints: ['floor number', 'tiles per floor', 'multiplier ladder'],
  },
  {
    id: 'block-blast',
    name: 'Block Blast',
    category: 'puzzle',
    icon: '🧱',
    blurb: 'Place block shapes on a grid to clear lines.',
    mechanics: [
      'Three shapes are offered at a time.',
      'Filling a full row or column clears it.',
      'The board ends when no offered shape fits.',
    ],
    focus: [
      'Read the board occupancy and the three offered shapes.',
      'Identify placements that clear lines or preserve space.',
      'Recommend the next move and explain the resulting board.',
    ],
    risks: ['Fragmented boards cause an early game over.'],
    tags: ['blocks', 'grid', 'puzzle'],
    probability: null,
    captureHints: ['board grid', 'offered shapes', 'score'],
  },
  {
    id: 'game-2048',
    name: '2048',
    category: 'puzzle',
    icon: '🔢',
    blurb: 'Slide tiles to merge matching numbers.',
    mechanics: [
      'Every move slides all tiles in one direction.',
      'Equal tiles merge and double.',
      'A new tile appears after each move.',
    ],
    focus: [
      'Read the tile layout and free cells.',
      'Recommend a direction that keeps the largest tile cornered.',
      'Explain the merge that the move enables.',
    ],
    risks: ['Unplanned moves can fill the board.'],
    tags: ['2048', 'numbers', 'slide'],
    probability: null,
    captureHints: ['tile values', 'grid size', 'score'],
  },
  {
    id: 'sudoku',
    name: 'Sudoku',
    category: 'puzzle',
    icon: '🧩',
    blurb: 'Fill a 9×9 grid so every row, column and box holds 1–9.',
    mechanics: [
      'Each row, column and 3×3 box contains digits 1–9 exactly once.',
      'Given digits are fixed.',
      'Only logically deducible moves should be recommended.',
    ],
    focus: [
      'Read the visible digits and empty cells.',
      'Find cells with a single legal candidate.',
      'Recommend the next logical move with the reason.',
    ],
    risks: ['Guessing can create contradictions.'],
    tags: ['sudoku', 'logic', 'grid'],
    probability: null,
    captureHints: ['given digits', 'empty cells', 'selected cell'],
  },
  {
    id: 'chess',
    name: 'Chess',
    category: 'strategy',
    icon: '♟️',
    blurb: 'Turn-based tactical board game.',
    mechanics: [
      'Each piece moves in a fixed pattern.',
      'Check, checkmate and stalemate end conditions apply.',
      'Material and position determine advantage.',
    ],
    focus: [
      'Read the piece placement and whose turn it is.',
      'Identify legal candidate moves for the side to move.',
      'Recommend a move with the tactical idea behind it.',
    ],
    risks: ['Loose pieces and exposed kings lose material.'],
    tags: ['chess', 'tactics', 'board'],
    probability: null,
    captureHints: ['board position', 'turn indicator', 'last move'],
  },
  {
    id: 'checkers',
    name: 'Checkers',
    category: 'strategy',
    icon: '⚫',
    blurb: 'Diagonal capture board game.',
    mechanics: [
      'Pieces move diagonally and capture by jumping.',
      'Reaching the far row crowns a king.',
      'Forced captures are usually mandatory.',
    ],
    focus: [
      'Read the board and whose turn it is.',
      'List available jumps and safe moves.',
      'Recommend a move and explain the follow-up threat.',
    ],
    risks: ['Unprotected pieces can be captured in chains.'],
    tags: ['checkers', 'draughts', 'board'],
    probability: null,
    captureHints: ['board', 'turn', 'available jumps'],
  },
  {
    id: 'pool',
    name: '8 Ball Pool',
    category: 'strategy',
    icon: '🎱',
    blurb: 'Aim and pocket balls in sequence.',
    mechanics: [
      'Players pocket their group before the eight ball.',
      'Cue ball position after the shot matters as much as the pot.',
      'Fouls hand over the table.',
    ],
    focus: [
      'Read ball positions and the cue ball.',
      'Identify a pot with a safe cue-ball path.',
      'Recommend the shot line and the follow-up position.',
    ],
    risks: ['Low-percentage pots hand over the table.'],
    tags: ['pool', 'billiards', 'aim'],
    probability: null,
    captureHints: ['table layout', 'cue ball', 'aim guide'],
  },
  {
    id: 'generic',
    name: 'Other Game',
    category: 'other',
    icon: '🎮',
    blurb: 'Any supported game NEXUS can read from the screen.',
    mechanics: [
      'NEXUS reads whatever interface is visible in the capture.',
      'Unknown interfaces are described rather than guessed at.',
    ],
    focus: [
      'Identify the visible interface, objects and buttons.',
      'Explain what the screen state means.',
      'Offer next-step guidance based only on visible information.',
    ],
    risks: ['Unknown rules limit how specific guidance can be.'],
    tags: ['generic', 'other', 'any'],
    probability: null,
    captureHints: ['interface title', 'buttons', 'score or state readouts'],
  },
];

const BY_ID = new Map(GAMES.map((game) => [game.id, game]));
const CATEGORY_LABEL = new Map(CATEGORIES.map((category) => [category.id, category.label]));

export function getGame(id) {
  return BY_ID.get(String(id || '').trim()) || null;
}

export function categoryLabel(id) {
  return CATEGORY_LABEL.get(id) || 'Other Supported';
}

export function listGames({ q = '', category = 'all' } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  return GAMES.filter((game) => {
    if (category && category !== 'all' && game.category !== category) return false;
    if (!needle) return true;
    const haystack = [game.name, game.blurb, game.id, categoryLabel(game.category), ...(game.tags || [])]
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  }).map((game) => ({
    id: game.id,
    name: game.name,
    category: game.category,
    categoryLabel: categoryLabel(game.category),
    icon: game.icon,
    blurb: game.blurb,
    probability: game.probability,
    tags: game.tags,
  }));
}

/**
 * Exact survival odds for grid games. Pure arithmetic on the visible board
 * state: no randomness, no guessing where the hazards are.
 */
export function minesOdds({ tiles = 25, mines = 3, picks = 1, revealed = 0 } = {}) {
  const total = Math.max(2, Math.min(100, Number(tiles) || 25));
  const hazardCount = Math.max(1, Math.min(total - 1, Number(mines) || 3));
  const already = Math.max(0, Math.min(total - hazardCount - 1, Number(revealed) || 0));
  const steps = Math.max(1, Math.min(total - hazardCount - already, Number(picks) || 1));

  const safeTiles = total - hazardCount - already;
  const remainingTiles = total - already;
  const ladder = [];
  let survival = 1;

  for (let step = 1; step <= steps; step += 1) {
    const safeLeft = safeTiles - (step - 1);
    const tilesLeft = remainingTiles - (step - 1);
    if (safeLeft <= 0 || tilesLeft <= 0) break;
    const safeChance = safeLeft / tilesLeft;
    survival *= safeChance;
    ladder.push({
      pick: already + step,
      safeChance: Number(safeChance.toFixed(4)),
      survival: Number(survival.toFixed(4)),
      fairMultiplier: Number((1 / survival).toFixed(2)),
    });
  }

  return {
    gridTiles: total,
    mines: hazardCount,
    revealedSafe: already,
    remainingSafe: safeTiles,
    remainingTiles,
    safeOdds: Number((safeTiles / remainingTiles).toFixed(6)),
    mineOdds: Number((hazardCount / remainingTiles).toFixed(6)),
    nextSafeChance: ladder.length ? ladder[0].safeChance : 0,
    ladder,
    note: 'Fair multipliers exclude the operator house edge; the payout shown in the game will be lower.',
  };
}
