// Actions the engine handles itself; the game never sees them.
// Start a game with whoever is seated, the first one or the next one. With args
// { phase, options } it is refused when the table is not as the caller saw it.
export const START_ACTION = 'tapis.start';
// From a finished game back to the lobby: everybody keeps their seat, and there
// is time for others to sit down and to choose what the next game is like.
export const LOBBY_ACTION = 'tapis.lobby';
// Choose one of the game's options (args: { id, value }), between games.
export const OPTION_ACTION = 'tapis.option';
// Give up the caller's own seat, before a game or after it.
export const LEAVE_ACTION = 'tapis.leave';
// Open the seat (args: { seat, name, phase } as the caller saw them, since seats
// close up between games, or just its number) of a player whose clients are all gone.
// During a game somebody can then take it over, and the old token works until
// they do. Outside a game the seat is dropped.
export const OPEN_ACTION = 'tapis.open';
// Answer somebody who says a seat is theirs (args: { seat, name, yes }). See
// Table.claim().
export const ADMIT_ACTION = 'tapis.admit';
// Drop the game and every seat but the caller's, once nobody else has been
// connected for CLEAR_AFTER_MS. Needs no seat: it is how a newcomer gets to use
// a table whose players went home.
export const CLEAR_ACTION = 'tapis.clear';
export const CLEAR_AFTER_MS = 60_000;
