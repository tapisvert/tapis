# What a co-operative deck builder needs from tapis

A work-up for the last rung of the ladder in [design.md](design.md): one to five
people against the game, each with a hand and a deck on their own phone, and a
tablet in the middle with everything that is common. It lists what such a game
asks of the engine, what answers it, and what is still missing. The
pieces marked done are used by
[lamplight](https://github.com/tapisvert/lamplight), a small game made up for
the purpose, except for the pictures, and are covered by its tests or by the
engine's.

## Done

**Cards that nobody at the table has seen.** Enemies lie face down on the board
and move while they do. `ctx.hide(values)` commits each value under a new id
and returns the ids. The state and the scenes hold the ids alone, and a face
reaches a page only by `ctx.show(id, seat)` or `ctx.reveal(id)`. A reducer that
puts its whole state into the global scene by mistake still gives nothing
away. The page looks faces up in `view.revealed`, where each one has been
checked against its commitment.

**Losing track of a card.** A player looks at the top of a deck, then the deck
is shuffled. `ctx.shuffle(ids)` gives every card a new id, so having seen one
does not help to follow it.

**One card setting off another.** Revealing a card can make three things
happen, and the second of them can reveal another card. Reducers cannot wait,
so [`flow`](../src/flow.ts) keeps what is still to happen as data in the
state: a stack of effects, each handled by a function that changes the state,
puts more effects on top with `first()`, or asks somebody with `ask()`.

**Questions to one player or to all.** "Each player discards a card" goes to
every phone at once. No answer has any effect, or can be seen, before the last
one is in. The global scene says who is being waited for, and the options stay
on the phone of the player who was asked. A deadline can answer for somebody
who does not (`flow.giveUp`).

**Helping in somebody else's turn.** A card goes from one private hand into
another player's turn, and only those two see it before it is played.
`flow.invite()` puts such an offer in front of the other player and holds
nothing up. It can be taken in the middle of a question, because its effect
goes on top of the stack, and it is withdrawn when the turn ends.

**Winning and losing together.** `outcome` may name several winners. An empty
list without `draw` means that everybody lost to the game. A player with a goal
of their own fits too: the goal is a hidden card shown to one seat, and the
list of winners says who reached theirs.

**A long evening.** A game of two hours must survive the computer. The host
writes the table to a file after every change, and goes on with it when it is
started again. The time the host was down does not count against any deadline,
and the phones come back by themselves with the seat tokens they hold.

**Pictures.** The host serves images, fonts and sounds from the folder of the
game's page module, so a game with pictures on its cards needs nothing else.

**Size.** 700 hidden cards with five players and a tablet: 83 ms to set up,
70 KB to each page when it opens, 8 ms for an action, 78 ms to shuffle all 700
(on one core of a 2.1 GHz Xeon E5-4669 v3).

## Missing

**Effects that change other effects.** "Prevent one damage", "if you would
draw, look at two instead". With `flow` a game can do this by hand: the effect
that deals damage first asks whoever may react. A game with many such cards
wants a place where cards register for the kinds of effect they change. It is
better built with a real set of cards on the table than guessed at now.

**The order of simultaneous triggers.** Two cards trigger at once and the
player whose turn it is decides which goes first. It works as an ordinary
question. A helper that asks only when the order matters would save taps.

**Taking back a slip of the finger.** The event log makes it possible to go
back one step when that step opened no card. Nothing offers it yet.

**A player who is out.** The seat stays and the reducer skips it, as in
[holdem](https://github.com/tapisvert/holdem). A player who changes sides
needs no more from the engine, but the page has to change with them:
`mount()` runs once per game and reads the role from the local scene.

**Packages.** A game made for one owner's own cards cannot go into a public
repository. It can be started from a private folder today. Handing it to the
other devices at the table for one session, and to nobody afterwards, is part
of the package design in [design.md](design.md) and not built.
