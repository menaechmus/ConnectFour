// A Wi-Fi game between two phones, without the page: who sits where, what
// each phone is sent, and the messages between the host and the other. The
// host keeps the real match (game.js), and the page runs every move through
// it; this file only checks who sent what, and passes it on. The links come
// from net.js, or from its linkPair() in the tests. The same as Backgammon's,
// apart from the moves.
//
// Messages are objects { t, ... }:
//   guest to host   hello { name, token, version }, drop { column },
//                   next { game }, bye
//   host to guest   lobby { seat, host, players }, state { seat, host, game, away },
//                   refused { message }, denied { why, version },
//                   closed { why }
// `host` is the seat of the host's phone. Nothing is hidden, so the game a
// guest is sent is all it needs to carry the game on should the host's
// phone be lost (restoreGame).

export const MAX_PLAYERS = 2;
export const NAME_LENGTH = 12;
const QUIET_MS = 8000; // a link that has heard nothing for this long has most likely gone

// A name as typed: single spaces, trimmed, no longer than the menu allows.
export const cleanName = text => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, NAME_LENGTH);

// "Alex" a second time becomes "Alex 2", so that every score, message and
// statistic names one person.
function uniqueName(name, taken) {
  const used = new Set(taken.map(other => other.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  for (let n = 2; ; n++) {
    const candidate = `${name.slice(0, NAME_LENGTH - String(n).length - 1)} ${n}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

// A guest's move rebuilt from only what it should hold, or null. The rules
// (game.js) then decide whether it is allowed. `next` carries the game the
// phone was looking at, so that both phones pressing Next game at once start
// only one.
export function cleanMove(message) {
  const { t, column, game } = message ?? {};
  if (t === 'drop') return Number.isInteger(column) && column >= 0 && column <= 6 ? { t, column } : null;
  if (t === 'next') return Number.isInteger(game) && game >= 1 ? { t, game } : null;
  return null;
}

// What `seat` is sent of the match: all of it, as nothing is hidden, except
// the host's notes on the seats.
export function seatView(match) {
  const view = JSON.parse(JSON.stringify(match));
  delete view.net;
  return view;
}

// A guest's copy of the match is all of it but the host's notes, so there
// is nothing more to back up, and restoring it is a copy. (The word game
// and Cribbage hide things, and back them up.)
export const backupOf = () => null;
export const restoreGame = view => JSON.parse(JSON.stringify(view));

// Whether a state from the host is one this phone has already. It is sent
// again when the other phone joins, comes back or drops out.
export const sameState = (match, next) => Boolean(match) && JSON.stringify(match) === JSON.stringify(next);

// Why the host turned this phone away, in words.
export function deniedText({ why, version }, ours) {
  if (why === 'version') return `This phone has version ${ours} of the game and the host's has ${version}. Reload the page on the older one, then join again.`;
  if (why === 'full') return 'That game already has two players.';
  if (why === 'started') return 'That game has already started.';
  return 'Type your name first.';
}

// ---- The host -------------------------------------------------------------

// The host's own seat is marked `me`: at first the first seat, and the other
// phone sits second. `seats` are a saved game's, as `saved()` gave them, when
// the game is reopened, or carried on from the guest's phone: the other
// person then counts as away until their phone comes back. A game saved
// before the mark existed was hosted from its first seat.
//
// onmove(seat, move) hears each guest's move (cleaned, see cleanMove); the
// page runs it, then calls share() or refuse(). onchange({ seat, joined })
// hears of anyone joining, coming back or dropping out.
export function createHost({ name, version, seats = null, quietMs = QUIET_MS, onmove, onchange = () => {} }) {
  let started = Boolean(seats);
  let ended = false;
  const mine = seats ? Math.max(0, seats.findIndex(seat => seat.me)) : 0;
  let list = (seats ?? [{ name, token: null }]).map((seat, i) => ({
    name: cleanName(seat.name) || 'Host',
    token: seat.token ?? null,
    link: null,
    ...(i === mine ? { me: true } : {}),
  }));

  const here = seat => Boolean(seat.me || seat.link);
  // A person's seat, which a returning phone may take back.
  const theirs = seat => !seat.me;
  const seatOf = link => list.findIndex(seat => seat.link === link);
  const self = () => list.findIndex(seat => seat.me);
  // A link that has heard nothing for a while has most likely gone, though
  // it has not timed out yet: its phone may be back on a new one.
  const quiet = link => Date.now() - (link.heard ?? 0) > quietMs;

  function sendLobby() {
    const players = host.players();
    list.forEach((seat, i) => seat.link?.send({ t: 'lobby', seat: i, host: self(), players }));
  }

  // The guest hangs up once it has read why; this is in case it does not.
  function deny(link, why) {
    link.send({ t: 'denied', why, version });
    setTimeout(() => link.close(), 3000);
  }

  // A returning player is known by the token its tab keeps, or else, once
  // the game has started, by its name on a seat whose phone has gone, or
  // whose link has gone quiet.
  function hello(link, message) {
    const name = cleanName(message.name);
    const token = typeof message.token === 'string' ? message.token.slice(0, 40) : '';
    if (message.version !== version) return deny(link, 'version');
    if (!name || !token) return deny(link, 'name');
    let seat = list.findIndex(other => theirs(other) && other.token === token);
    if (seat < 0 && started) {
      seat = list.findIndex(other => theirs(other) && (!other.link || quiet(other.link)) && other.name.toLowerCase() === name.toLowerCase());
    }
    if (seat < 0) {
      if (started) return deny(link, 'started');
      if (list.length >= MAX_PLAYERS) return deny(link, 'full');
      list.push({ name: uniqueName(name, list.map(other => other.name)), token, link: null });
      seat = list.length - 1;
    }
    const old = list[seat].link;
    Object.assign(list[seat], { link, token });
    if (old && old !== link) {
      old.onclose = null;
      old.close();
    }
    link.onmessage = next => heard(link, next);
    if (!started) sendLobby();
    onchange({ seat, joined: true });
  }

  function heard(link, message) {
    const seat = seatOf(link);
    if (seat < 0 || ended) return;
    if (message.t === 'bye') {
      link.close();
      return;
    }
    const move = started ? cleanMove(message) : null;
    if (move) onmove(seat, move);
  }

  // In the lobby a player who drops out loses the seat; in a game it is kept
  // for them.
  function dropped(link) {
    const seat = seatOf(link);
    if (seat < 0) return;
    list[seat].link = null;
    if (!started) {
      list.splice(seat, 1);
      sendLobby();
    }
    onchange({ seat, joined: false });
  }

  const host = {
    get started() {
      return started;
    },
    // The host's own seat.
    get seat() {
      return self();
    },
    // A link from net.js. The guest says hello first. Once the game has
    // ended, nobody new is let in.
    attach(link) {
      if (ended) {
        link.close();
        return;
      }
      link.onmessage = message => {
        if (message.t === 'hello' && !ended) hello(link, message);
      };
      link.onclose = () => dropped(link);
    },
    players: () => list.map(seat => ({ name: seat.name, here: here(seat) })),
    away: () => list.map(seat => !here(seat)),
    // Back to the lobby, for another match: whoever has gone loses their
    // seat, and someone new may join again.
    reopen() {
      list = list.filter(here);
      started = false;
      sendLobby();
    },
    // Starts the match with the two in the lobby, as newMatch() takes them.
    begin() {
      list = list.filter(here);
      started = true;
      return list.map(({ name }) => ({ name }));
    },
    // For the saved match, so that it can be reopened: names and tokens, and
    // the host's own seat.
    saved: () => list.map(({ name, token, me }) => ({ name, token, ...(me ? { me } : {}) })),
    // The match, who is there, and whose phone hosts it, to each guest.
    share(match) {
      const away = host.away();
      const seat = self();
      list.forEach((each, i) => each.link?.send({ t: 'state', seat: i, host: seat, game: seatView(match), away }));
    },
    refuse(seat, message) {
      list[seat]?.link?.send({ t: 'refused', message });
    },
    // Ends the Wi-Fi game for everyone.
    close(why = 'ended') {
      ended = true;
      for (const seat of list) {
        const { link } = seat;
        if (!link) continue;
        seat.link = null;
        link.onclose = null;
        link.send({ t: 'closed', why });
        setTimeout(() => link.close(), 500);
      }
    },
  };
  return host;
}

// ---- A guest ----------------------------------------------------------------

// connect() gives a link to the host: net.js joinRoom, or a test's. join()
// resolves when the host first answers (with the lobby or the match), or
// rejects with an error whose message can be shown. After that a lost link
// is dialled again every `retryMs`, until it is back or the host says no.
//
// A phone coming back to a game it was in `persist`s: join() keeps dialling
// until the host answers, however long it is away, and a seat still held by
// the phone's old link (which the host has not given up on yet) is asked
// for again in a moment. Only another version, a full game, a missing name
// or the host ending the game stop it.
//
// onmessage(message) hears lobby, state, refused, denied and closed, and
// onlink(up) hears the link go and come back.
export function createGuest({ name, token, version, connect, persist = false, onmessage = () => {}, onlink = () => {}, retryMs = 3000 }) {
  let link = null;
  let up = false;
  let stopped = false;
  let dialling = false;
  let retry = 0;
  let waiting = null; // join()'s promise, until the host first answers

  const answered = (error = null) => {
    if (!waiting) return;
    const { resolve, reject } = waiting;
    waiting = null;
    if (error) {
      guest.stop();
      reject(error);
    } else resolve();
  };

  const again = () => {
    clearTimeout(retry);
    if (!stopped) retry = setTimeout(dial, retryMs);
  };

  function hear(message) {
    if (message.t === 'lobby' || message.t === 'state') {
      if (!up) {
        up = true;
        onlink(true);
      }
      answered();
    } else if (message.t === 'denied' && persist && message.why === 'started') {
      link?.close(); // and dial again
      return;
    } else if (message.t === 'denied' || message.t === 'closed') {
      const first = Boolean(waiting);
      answered(message.t === 'denied' ? new Error(deniedText(message, version)) : Object.assign(new Error('The host ended the game.'), { closed: true }));
      guest.stop();
      if (first) return;
    }
    onmessage(message);
  }

  async function dial() {
    clearTimeout(retry);
    if (stopped || dialling) return;
    dialling = true;
    let next;
    try {
      next = await connect();
    } catch (error) {
      dialling = false;
      if (waiting && !persist) answered(error);
      else again();
      return;
    }
    dialling = false;
    if (stopped) {
      next.close();
      return;
    }
    link = next;
    link.onmessage = hear;
    link.onclose = () => {
      if (link !== next) return;
      link = null;
      if (up) {
        up = false;
        onlink(false);
      }
      if (waiting && !persist) answered(new Error('Lost touch with the host. Try again.'));
      else again();
    };
    link.send({ t: 'hello', name, token, version });
  }

  const guest = {
    get connected() {
      return up;
    },
    join() {
      return new Promise((resolve, reject) => {
        waiting = { resolve, reject };
        dial();
      });
    },
    // Dials now, rather than when the next try was due: the page is back.
    nudge() {
      if (!stopped && !link && !dialling) dial();
    },
    // False when there is no link to send it on.
    send(message) {
      if (!up || !link) return false;
      link.send(message);
      return true;
    },
    // No more dialling, and the link hung up.
    stop() {
      stopped = true;
      clearTimeout(retry);
      const old = link;
      link = null;
      up = false;
      if (old) {
        old.onclose = null;
        old.close();
      }
    },
    leave() {
      link?.send({ t: 'bye' });
      guest.stop();
    },
  };
  return guest;
}
