# Younoo

A multiplayer 2D card game with UNO-style rules. Play in the browser with friends (2-8 players) and/or bots.

## Run it

Requires Node.js 18+.

    npm install
    npm start

Open http://localhost:3000, enter a name and choose **Create a room**. Friends join with the 4-letter code
or the invite link. Same Wi-Fi works with http://YOUR-LAN-IP:3000. To play over the internet, host it on
any Node host (Render, Railway, Fly.io...) or tunnel the port with ngrok or cloudflared.

If you update the files, stop the old server (Ctrl+C) before running `npm start` again, then refresh the page.

## Rules

- Match the top card by color or by number/symbol. Wild cards go on anything.
- Skip: the next player loses their turn. Reverse: flips direction (acts as skip with 2 players).
- Wild +4: the next player draws 4 and is skipped.
- No playable card? Click the draw pile. If the drawn card is playable you may play it or keep it.
- With 2 cards left, press **Last card!** before you play. If you drop to one card without calling it,
  anyone can press **Catch them!** before the next move and you draw 2.
- When you empty your hand you finish and watch the rest. Play continues until one player is left,
  then the final ranking is shown. The host starts rematches. Leavers are replaced by bots.

### Room setting: +2 on +2 (host only, lobby or between rounds)

- **Off (default):** a +2 makes the next player draw 2 and lose their turn.
- **On:** a +2 can be answered with another +2 of any color. The penalty grows (+2, +4, +6...) until
  someone cannot, or will not, answer. They draw the whole pile and lose their turn.

### Room setting: starting cards (host only, lobby or between rounds)

Everyone is dealt 7 to 12 cards (default 7). Use the - and + buttons.

## Sound

Everything is synthesized in the browser, so there are no audio files. A chill lo-fi loop plays quietly
in the background, with sound effects for button clicks, card hovering, dealing, drawing, playing cards,
your turn and the final ranking. The two buttons at the top right switch the music and the effects on or
off separately, and your choice is remembered. Browsers only allow sound after your first click or key
press, so the music starts then.

## Files

- server.js - authoritative game server (HTTP + WebSocket via `ws`)
- public/index.html - the whole client (HTML/CSS/JS, no build step). Fonts load from Google Fonts,
  so the first load needs internet.
