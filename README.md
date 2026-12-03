# SlotCouncil

[Open the live reservation desk](https://slotcouncil.onrender.com/). The free web service can take about a minute to wake after inactivity.

![Verified browser walkthrough](docs/walkthrough.png)

A community venue reservation desk with an isolated demo workspace for each visitor. It confirms compatible requests, puts conflicting requests on a waitlist and promotes the oldest compatible request when a reservation is cancelled.

## Run the demo

```sh
docker compose up -d --build --wait
```

Open [SlotCouncil](http://127.0.0.1:8762), start a demo, and request the same room and time for two fictional names. The first is confirmed and the second is waiting. Cancel the first reservation and the second is promoted. Open a private browser window for a separate, empty workspace.

## Reservation integrity

PostgreSQL enforces a GiST exclusion constraint on confirmed room ranges within each workspace. Ranges are half-open so adjacent bookings can coexist. A workspace row lock serializes reservation admission and waitlist promotion, and a unique request key returns the existing booking on retry. The operations desk and reservation form share one private demo workspace. The app uses temporary anonymous sessions for fictional data.

## Verification

`npm ci && npm test` runs real HTTP requests against a PostgreSQL database, including four concurrent submissions, a replay, reuse of a key with changed data, overlap isolation, consecutive time slots and promotion.

## Hosted deployment

The Render blueprint provisions a free Docker web service and uses an existing PostgreSQL database. Supply `DATABASE_URL` in Render's secret settings for a dedicated database that supports `btree_gist`. The app verifies the database's TLS certificate and hostname. For a Supabase session pooler URL, it uses the public Supabase Root 2021 CA from [Supabase Database Settings](https://supabase.com/docs/guides/platform/ssl-enforcement#a-note-about-postgres-ssl-modes). Render provides the HTTPS origin in `RENDER_EXTERNAL_URL` and routes health checks to `/health`.

On the deployed site, start a workspace, submit overlapping requests for fictional names, then cancel the confirmed request to promote the next one. Hosted sessions use a Secure, HttpOnly cookie and reject mutations from a different origin. The app caps active workspaces at 200 and removes expired workspaces when a new one starts. Keep deployment credentials in the hosting dashboard.

Run `node verify-hosted.mjs https://your-service.onrender.com` to verify the deployed session, waitlist and promotion through its public HTTPS origin.
