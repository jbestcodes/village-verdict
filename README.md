# Village Verdict

A social deduction word game that runs inside a Reddit post, built on [Devvit](https://developers.reddit.com/).

## How a round works

1. Players join the lobby on the post. The round starts as soon as 5 have joined, and up to 12 can play.
2. Everyone gets the same secret word except one player, who gets a similar one (Coffee and Tea, say). Nobody is told whether theirs is the odd one out.
3. The app posts a comment for the round, and players have 3 minutes to reply to it describing their word without saying it.
4. Each player then votes for whoever they think had the different word. Voting lasts up to a minute and ends early once everyone has voted.
5. If the vote lands on the odd one out, the villagers win. A wrong guess or a tie gives the win to the odd one out.
6. Both words are shown to everyone who played, and a new lobby opens on the same post. Players can hit Play Again or go back and watch.

Player counts and phase lengths are set in [`src/shared/gameConfig.ts`](src/shared/gameConfig.ts). Word pairs are in [`src/server/promptService.ts`](src/server/promptService.ts).

## Project layout

- `src/client` holds the Phaser game shown in the post (`game.html`) and the feed preview (`splash.html`).
- `src/server` holds the Hono and tRPC backend. [`lobby.ts`](src/server/lobby.ts) has all the game rules and the Redis storage.
- `src/shared` holds the types and config shared by client and server.

There are no timers running on the server. Each request checks whether the current phase has run out and, if it has, moves the game on. Phase changes, joins and votes are written with Redis `HSETNX`, so players acting at the same moment can't overwrite each other or push a phase forward twice.

## Development

You need Node 22 or later and a Reddit account connected to [Reddit for Developers](https://developers.reddit.com/).

| Command | What it does |
| --- | --- |
| `npm run login` | Log the Devvit CLI into Reddit |
| `npm run dev` | Playtest live on the dev subreddit set in `devvit.json` |
| `npm test` | Run the game-logic tests |
| `npm run type-check` | Type-check client, server and shared code |
| `npm run lint` | Lint the source |
| `npm run build` | Build client and server |
| `npm run deploy` | Type-check, lint and upload a new version |
| `npm run launch` | Deploy and publish the app for review |

Testing a full round needs 5 different Reddit accounts in the playtest post.

## Credits

Started from the Devvit Phaser template. Thanks to the Phaser team for [their Vite template](https://github.com/phaserjs/template-vite-ts).
