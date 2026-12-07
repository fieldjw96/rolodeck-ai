# API and security

## The Profiles API

Profiles reach the browser only through these route handlers, never by querying Postgres from
a client. All of them require a session and answer `401` without one.

| Endpoint                      | What it does                                                     |
| ----------------------------- | ---------------------------------------------------------------- |
| `GET /api/profiles`           | One page of the Deck, newest first                               |
| `POST /api/profiles/:id/keep` | Records a Keep, which drops the Profile from later pages         |
| `POST /api/profiles/:id/pass` | Records a Pass, which does the same without deleting the Profile |
| `GET /api/news`               | News about Kept Profiles, grouped by company, newest first       |
| `GET /api/events`             | The Diary: startup Events, marked by the reader's own Keeps      |

`GET /api/profiles` takes `?limit=` (1 to 50, default 20) and `?cursor=`, and answers with the
Profiles plus a `next_cursor`, which is `null` on the last page. The cursor is opaque: hand back
the one the previous page issued. Anything else, including a limit outside its range, gets a
`422` naming the field it objected to.

`GET /api/news` takes nothing, and answers with `companies`: each Kept Profile that has News at
or above the display threshold, its articles newest first, each carrying its `confidence`.

`GET /api/events` takes `?include=past`, and without it answers with every upcoming Event,
soonest first; with it, past Events (newest-ending first) come before the same upcoming list.
Each Event carries `relevance` (`confirmed`, `possible`, `loose` or `none`) and
`matched_companies`, naming which of the reader's Kept companies it relates to and by what
evidence (`attendance`, `title`, `venue`, `link`, `slug` or `sector`) — see `lib/diary/relevance.ts`.
The response also carries `kept_count`: the reader's number of Kept companies, independent of
how many Events matched anything, which is what lets the Diary page tell "Kept nothing" apart
from "Kept something that matched nothing".

All of them share one budget of 60 requests a minute per account. Spend it and they answer
`429` with a `Retry-After` in seconds until the oldest request in the window ages out.

## Security

Every response through the Proxy carries a `Content-Security-Policy` (nonce-based, so no
inline script runs unless Next put it there), plus `X-Content-Type-Options: nosniff`,
`X-Frame-Options: DENY` and `Referrer-Policy: strict-origin-when-cross-origin`. They are set in
`lib/http/security-headers.ts` and applied by the gate. See `docs/adr/0006`, which also explains
why the rate limit is where it is and what it does not cover.

CI runs two audits on every pull request. `npm audit --omit=dev --audit-level=high` blocks a
merge and covers everything that ships; a second, non-blocking step audits the whole tree
including dev tooling and marks the job rather than failing it. See `docs/adr/0022` for why they
are split and what that gives up. CI also runs `npm run check:bundle-secrets` after the build,
which greps the client output for the names and values of anything that must stay on the server.
Run that one yourself after `npm run build`.
