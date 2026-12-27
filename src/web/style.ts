// The shell's stylesheet. Games add their own rules and may use the custom
// properties.
export const STYLE = `
:root {
  --felt: #17452f; --felt-deep: #123524; --felt-line: #2b6446;
  --card: #fbf6e9; --ink: #1d2420; --muted: #5d6a61;
  --chalk: #f1efe4; --chalk-dim: #b9cbbf;
  --gold: #f2c14e; --red: #d64545; --blue: #3b6fb5;
  color-scheme: dark;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { height: 100%; margin: 0; }
body {
  background: var(--felt-deep) radial-gradient(circle at 50% 35%, var(--felt), var(--felt-deep) 75%) fixed;
  color: var(--chalk);
  font: 17px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  touch-action: manipulation; -webkit-tap-highlight-color: transparent;
  overscroll-behavior: none;
}
button, .button {
  font: inherit; font-weight: 600; color: var(--ink); background: var(--gold);
  border: 0; border-radius: 12px; padding: 12px 20px; min-height: 48px; cursor: pointer;
  text-decoration: none; display: inline-flex; align-items: center; justify-content: center;
}
button.quiet { background: transparent; color: var(--chalk); box-shadow: inset 0 0 0 1.5px var(--felt-line); }
button:disabled { opacity: .45; cursor: default; }
button:focus-visible, a:focus-visible, input:focus-visible { outline: 3px solid var(--chalk); outline-offset: 2px; }
input {
  font: inherit; color: var(--ink); background: var(--card); border: 0; border-radius: 12px;
  padding: 12px 16px; min-height: 48px; width: 100%;
}
h1, h2, p { margin: 0; }
h1 { font-size: 1.5rem; } h2 { font-size: 1.2rem; }
#app { height: 100%; height: 100dvh; display: flex; flex-direction: column;
  padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left); }
.index { max-width: 420px; margin: 12vh auto; padding: 0 20px; display: grid; gap: 16px; }

.bar { display: flex; align-items: center; gap: 8px; padding: 8px 12px; flex: none; }
.bar .title { font-weight: 700; margin-right: auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.bar button { min-height: 44px; padding: 8px 14px; }
.seats { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 12px 8px; flex: none; margin: 0; list-style: none; }
.seat { display: flex; align-items: center; gap: 6px; padding: 4px 12px; border-radius: 99px; background: #0003; max-width: 100%; font-size: .95rem; }
.seat .name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.seat.active { background: var(--chalk); color: var(--ink); font-weight: 700; }
.seat.away .name { opacity: .6; }
.seat .note { font-size: .8rem; opacity: .8; font-weight: 400; white-space: nowrap; }
.seat button { min-height: 40px; padding: 2px 12px; margin: 0 -8px 0 4px; border-radius: 8px; font-size: .85rem; }
.stage { flex: 1; min-height: 0; position: relative; display: flex; flex-direction: column; }
.stage > .game { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; }

.stage { overflow: auto; }
.loading { margin: auto; padding: 20px; text-align: center; font-size: 1.2rem; }
.lobby { margin: auto; width: 100%; max-width: 420px; padding: 20px; display: grid; gap: 14px; text-align: center; }
.lobby .muted { color: var(--chalk-dim); }
.invite { display: grid; gap: 10px; justify-items: center; }
.invite img { width: min(62vmin, 380px); height: auto; border-radius: 16px; background: #fff; display: block; }
.invite .url { font-weight: 600; overflow-wrap: anywhere; }
.result { flex: none; padding: 12px; display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: center; background: #0004; }
.result strong { font-size: 1.15rem; }
.strip { flex: none; background: var(--red); color: #fff; padding: 6px 12px; text-align: center; font-weight: 600; }
.strip a { color: inherit; font-weight: 700; }
.option { display: grid; gap: 8px; } .options:empty { display: none; }
.option button { display: grid; justify-content: start; justify-items: start; text-align: left; gap: 0; padding: 8px 14px; line-height: 1.25; } .option small { font-weight: 400; opacity: .85; }
.screen-table .option { font-size: 1.5rem; gap: 0; } .screen-table .option strong { font-size: 1.1rem; color: var(--chalk-dim); } .screen-table .option small { display: block; font-size: 1.1rem; }
.claims { display: grid; gap: 8px; }
.door { position: fixed; z-index: 15; left: 50%; top: calc(60px + env(safe-area-inset-top)); transform: translateX(-50%); width: min(420px, calc(100vw - 24px)); }
.door > div { display: grid; gap: 10px; background: var(--felt); border: 2px solid var(--gold); border-radius: 14px; padding: 12px 14px; box-shadow: 0 6px 24px #0008; }
.door .row { display: flex; gap: 8px; } .door button { flex: 1; min-height: 44px; }
.awake { position: fixed; inset: 0; width: 100%; height: 100%; object-fit: cover; opacity: .01; z-index: -1; pointer-events: none; }
.toast { position: fixed; left: 50%; bottom: calc(20px + env(safe-area-inset-bottom)); transform: translateX(-50%); z-index: 20;
  background: var(--card); color: var(--ink); padding: 12px 18px; border-radius: 12px; box-shadow: 0 6px 24px #0008; max-width: calc(100vw - 32px); }
dialog { border: 0; border-radius: 18px; background: var(--felt); color: var(--chalk); width: min(420px, calc(100vw - 32px)); padding: 20px; max-height: calc(100dvh - 24px); overflow: auto; }
dialog::backdrop { background: #000a; }
dialog .menu { display: grid; gap: 12px; }
.help { display: grid; gap: 10px; } .help ul, .help ol { margin: 0; padding-left: 1.2em; }

/* People stand around the big screen, so everything on it grows with it: a rem
   is 22px on 1920 by 1080. Nobody means to zoom it, with that many hands on it. */
.on-table { font-size: clamp(15px, min(1.15vw, 2.05vh), 72px); touch-action: pan-x pan-y; }
.screen-table { font-size: 1.1rem; touch-action: pan-x pan-y; }
.screen-table button, .screen-table .button { border-radius: .7em; padding: .6em 1.1em; min-height: 2.6em; }
.screen-table .bar { padding: .5rem .8rem; } .screen-table .seats { padding: 0 .8rem .5rem; }
.screen-table .seat { font-size: 1.15rem; padding: .3rem .9rem; }
.screen-table .result { padding: .8rem; } .screen-table .result strong { font-size: 1.5rem; }
.screen-table .lobby { max-width: 90vw; } .screen-table .lobby h1 { font-size: 2.2rem; } .screen-table .invite .url { font-size: 1.6rem; }
.screen-table .invite img { width: min(48vh, 70vw); }
.screen-table .menu .invite img { width: min(36vh, 60vw); }
.screen-table dialog { width: min(26rem, calc(100vw - 32px)); } .screen-table .door { width: min(26rem, calc(100vw - 24px)); }
/* A game that draws its own players gets the height of the bar as well. */
.screen-table .own-seats { position: relative; } .screen-table .own-seats > .bar { position: absolute; right: 0; top: 0; z-index: 6; } .screen-table .own-seats .bar .title { display: none; }
@media (orientation: portrait) {
  .screen-player .own-seats { position: relative; } .screen-player .own-seats > .bar { position: absolute; right: env(safe-area-inset-right); top: env(safe-area-inset-top); z-index: 6; padding: 4px 10px; }
  .screen-player .own-seats .bar .title { display: none; }
}
/* A phone on its side: height is scarce, so names and buttons go beside the
   game. A game that draws its own players gets the whole screen. */
@media (max-height: 500px) and (orientation: landscape) {
  .screen-player #app { display: grid; grid-template: auto auto 1fr auto / 1fr minmax(170px, 26%); }
  .strip { grid-area: 1 / 1 / 2 / 3; } .bar { grid-area: 2 / 2; flex-wrap: wrap; } .seats { grid-area: 3 / 2; align-content: start; padding: 0 12px 0 0; }
  .stage { grid-area: 2 / 1 / 5 / 2; } .result { grid-area: 4 / 2; background: none; flex-direction: column; }
  .own-seats > .bar { position: absolute; right: env(safe-area-inset-right); top: env(safe-area-inset-top); z-index: 5; } .own-seats .bar .title { display: none; }
  .own-seats .stage { grid-area: 2 / 1 / 4 / 3; } .own-seats .result { grid-column: 1 / 3; flex-direction: row; background: #0004; }
  .lobby { padding: 10px 20px; gap: 8px; } .invite img { width: 44vh; }
  dialog { width: min(640px, calc(100vw - 32px)); padding: 12px 16px; }
  dialog .menu:not(.page) { grid-template-columns: 1fr 1fr; } dialog .menu:not(.page) h2 { grid-column: 1 / 3; }
}
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: .01ms !important; transition-duration: .01ms !important; } }
`;
