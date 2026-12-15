# Bingo 5x5 Live

Multiplayer Bingo (numbers 1-25). No account or login needed: players just open your link, enter a name, and join with the room code.

## Run on your computer
1. Install Node.js (https://nodejs.org), version 16 or newer.
2. In this folder run: `node server.js`
3. Open http://localhost:3000
4. Friends on the same Wi-Fi open the LAN address printed in the terminal (e.g. `http://YOUR-PC-IP:3000`).

## Put it online for free (anyone can play)
Render.com: New > Web Service > connect a GitHub repo containing this folder.
Build command: (leave empty)   Start command: `node server.js`
Railway, Fly.io or any Node host work the same way. The host sets `PORT` automatically.

Notes: rooms are stored in memory, so they reset if the server restarts, and free hosts may sleep when idle (first load takes ~30 s).

## How to play
Create a room, share the 4-letter code (or invite link), everyone fills their own 5x5 card with 1-25, taps "I'm ready", and the host starts. Take turns calling a number; first to complete 5 lines (rows, columns, diagonals) wins.
