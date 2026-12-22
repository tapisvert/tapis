// Actions the engine handles itself; the game never sees them.
// Start a game with whoever is seated, the first one or the next one.
export const START_ACTION = 'tapis.start';
// Give up the caller's own seat, before a game or after it.
export const LEAVE_ACTION = 'tapis.leave';
// Open the seat (args: its number) of a player whose clients are all gone, so
// somebody can take it over mid-game. The old token works until then.
export const OPEN_ACTION = 'tapis.open';
