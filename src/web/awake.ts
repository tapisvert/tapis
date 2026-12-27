import { el } from './dom.ts';

// Keeps the screen on while people play. A phone that goes dark in the middle of
// a game locks itself, and its owner has to unlock it for every turn.
//
// Browsers have a call for this, but not on plain http, which is what a table on
// a local network is. There a playing video does it. Measured in Chrome 159 on
// Android: a silent one counts only while it covers the page, however faint it
// is. A tiny one, or one moved off the screen, let the phone go dark on time.
//
// ffmpeg -f lavfi -i color=c=black:s=16x16:r=2:d=4 -an, as VP8 and as H.264.
const FILMS = {
  webm: 'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAJcEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggEiTbuMU6uEHFO7a1OsggJG7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiECvQAAAAAAAFlSua9euAQAAAAAAAE7XgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhB3NZQDgkLCBELqBEJqBAlWwhFW5gQFV7oEA7AEAAAAAAAACAAASVMNn0HNzzWPAi2PFiAAAAAAAAAABZ8iYRaOHRU5DT0RFUkSHi0xhdmMgbGlidnB4Z8ihRaOIRFVSQVRJT05Eh5MwMDowMDowNC4wMDAwMDAwMDAAH0O2dUDJ54EAo6OBAACAEAIAnQEqEAAQAABHCIWFiIWEiAICAAwNYAD+/6tQgKOVgQH0ALEBAAEQEAAYABhYL/QACAAAo5WBA+gAsQEAARAQABgAGFgv9AAIAACjlYEF3ACxAQABEBAAGAAYWC/0AAgAAKOVgQfQALEBAAEQEAAYABhYL/QACAAAo5WBCcQAsQEAARAQABgAGFgv9AAIAACjlYELuACxAQABEBAAGAAYWC/0AAgAAKOVgQ2sALEBAAEQEBRgAGFgv9AAIAAAHFO7a5G7j7OBALeK94EB8YIBd/CBAw==',
  mp4: 'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAANCbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAD6AAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAm10cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAD6AAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAA+gAAAAAAABAAAAAAHlbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAABAAAABAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABkG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAVBzdGJsAAAAuHN0c2QAAAAAAAAAAQAAAKhhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABFExhdmM2My4xLjEwMiBsaWJ4MjY0AAAAAAAAAAAAAAAAGP//AAAALmF2Y0MBQsAK/+EAFmdCwArZHsBEAAADAAQAAAMAEDxImSABAAVoy4PLIAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAAACmAAAAAAAAABhzdHRzAAAAAAAAAAEAAAAIAAAgAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAIAAAAAQAAADRzdHN6AAAAAAAAAAAAAAAIAAAAEgAAAAoAAAAKAAAACQAAAAkAAAAJAAAACQAAAAkAAAAUc3RjbwAAAAAAAAABAAADcgAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZmNjMuMS4xMDIAAAAIZnJlZQAAAFttZGF0AAAADmWIhAV///8PRQABQt+AAAAABkGaOAr6gAAAAAZBmlQCvqAAAAAFQZpgFfUAAAAFQZqAFPUAAAAFQZqgFPUAAAAFQZrAFPUAAAAFQZrgEvU=',
};

const FORGET_MS = 20 * 60_000; // then somebody has left the phone lying about

export class Awake {
  #film: HTMLVideoElement | null = null;
  #lock: WakeLockSentinel | null = null;
  #on = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor() {
    document.addEventListener('visibilitychange', () => this.#hold());
    // Some browsers let a video start only from a tap.
    document.addEventListener('pointerup', () => this.stir());
  }

  // Something has happened, so somebody is probably there.
  stir(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#on = false;
      void this.#lock?.release();
      this.#film?.pause();
    }, FORGET_MS);
    this.#on = true;
    this.#hold();
  }

  // The browser drops the lock, and may stop the video, when the page is hidden.
  #hold(): void {
    if (!this.#on || document.visibilityState !== 'visible') return;
    if (navigator.wakeLock) {
      if (this.#lock && !this.#lock.released) return;
      navigator.wakeLock.request('screen').then((l) => (this.#lock = l), () => {});
      return;
    }
    if (!this.#film) {
      this.#film = el('video', { class: 'awake', loop: true, playsinline: true, disableremoteplayback: true, 'aria-hidden': 'true' }, ...Object.entries(FILMS).map(([type, data]) => el('source', { src: `data:video/${type};base64,${data}` })));
      this.#film.muted = true; // the attribute alone does not count
      document.body.append(this.#film);
    }
    if (this.#film.paused) this.#film.play().catch(() => {});
  }
}
