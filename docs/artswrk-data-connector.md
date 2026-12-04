# Artswrk Data connector for Claude

Lets Claude (claude.ai and the Claude apps) look up Artswrk production data and
make small changes that you approve one by one. The database password never
leaves the Artswrk server. Code: `server/connector/`.

## What Claude can do

| Tool | What it does |
| --- | --- |
| `describe_tables` | Lists tables and columns, and which columns are locked |
| `run_query` | One read-only SQL query. Capped at 500 rows; password, token and hash columns show as `[hidden]` |
| `lookup_artist_plan` | An artist's plan in Artswrk next to what they pay for in Stripe |
| `preview_plan_change` | Prepares a plan change (free, basic or pro) for one artist. Checks Stripe first |
| `preview_update` | Prepares an update to up to 50 rows, by ID, in users, jobs, bookings, premium_jobs or interested_artists |
| `apply_change` | Applies a prepared change, only after you approve the preview |
| `undo_change` | Prepares the reversal of an applied change |
| `list_changes` | The change log: who changed what, when, why, and its status |

## Guardrails

- **Nothing is written without a preview and your approval.** Previews expire after 30 minutes.
- **Plan changes follow Stripe:** a live PRO or Basic subscriber can't be downgraded here. If Stripe can't be reached, downgrades are blocked.
- **Locked columns:**
  - IDs, Bubble IDs, created and updated times, and anything holding a password, token or hash
  - on users: role, email, login and plan or Stripe fields (plans go through `preview_plan_change`)
- **No more than 50 rows per change** (`CONNECTOR_MAX_ROWS`). No inserts, deletes or schema changes. Bigger jobs go through a reviewed script.
- **Stale previews are refused:** if a row changed after the preview, nothing is applied.
- **Every change keeps each row's previous values,** so it can be undone. The log lives in the `connector_changes` table.
- **Read queries run inside a transaction that is always rolled back,** on top of the read-only check.

## Setup

1. Merge the PR and publish in Manus.
2. In Manus, add these environment variables (secrets) and publish again:
   - `CONNECTOR_ENABLED=true`
   - `CONNECTOR_ALLOWED_EMAILS=<your Artswrk admin login email>` (comma-separate to add people; empty means nobody)
   - Optional: `CONNECTOR_PUBLIC_URL=https://artswrk.com`, if the app sits behind a proxy that rewrites the host
3. In claude.ai, go to **Settings > Connectors > Add custom connector**. Name it `Artswrk Data`, with the URL `https://artswrk.com/mcp`.
4. Click **Connect**. Sign in to Artswrk if asked, then click **Allow**.

The connector's own tables (`connector_oauth_*`, `connector_changes`) are
created automatically the first time it runs.

## Turning it off

- **One person:** disconnect the connector in Claude's settings, or remove their email from `CONNECTOR_ALLOWED_EMAILS`.
- **Everyone, immediately:** set `CONNECTOR_ENABLED=false` and publish. The `/mcp` and OAuth routes then don't exist.

## Tests

- `server/connector/guards.test.ts` runs with the normal test suite.
- `server/connector/connector.integration.test.ts` runs the full flow (OAuth, queries, preview, apply and undo) against a disposable database:
  ```
  CONNECTOR_TEST_DATABASE_URL=mysql://user:pass@localhost:3306/scratch npx vitest run server/connector/
  ```
  It drops and recreates its tables, so **never** point it at production.
