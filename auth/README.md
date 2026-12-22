# Accounts and sign-in (Rauthy)

Self-hosted [Rauthy](https://github.com/sebadob/rauthy) 0.37.2 at https://login.birdhaus.store, storing users and clients in the `auth` database of the S3-backed Postgres. It runs as the general-purpose workload `birdhaus-auth` in the `birdhaus` Network. Design: [`docs/design/accounts.md`](../docs/design/accounts.md).

## Deploy

Prerequisites: `datumctl` on PATH, the Postgres workload is running, and the `birdhaus-ses` SMTP Secret exists. Run from the repo root.

1. **Add the database.** Put a random password under the key `auth` in the Secret `birdhaus-db-db` (recreate the Secret with all existing keys plus the new one), then redeploy Postgres so its entrypoint creates the database and role:

   ```sh
   ./postgres/deploy.hs --project <project> --workload birdhaus-pg --pull-secret <ghcr-secret>
   ```

   The restart is graceful (WAL switches and drains), so no committed write is lost; the restore takes seconds.

2. **Store the SES SMTP settings** in their own Secret. Rauthy copies them into `birdhaus-auth` on first run. `birdhaus.store` is verified in the `drewr` account (DKIM is `SUCCESS`) and SES production access is enabled, so it can deliver to customers.

   SES SMTP needs an IAM user allowed only `ses:SendEmail` and `ses:SendRawEmail` on the domain identity, plus an access key. `scripts/ses-smtp.hs` creates the user, an SES-only policy, the key, the derived SMTP password and the `birdhaus-ses` Secret; it needs an IAM admin (the `drewr` user cannot create IAM users):

   ```sh
   AWS_PROFILE=<admin-profile> ./scripts/ses-smtp.hs --project <project>
   ```

   The SMTP password is the SigV4-style derivation from the access key (not the key itself), so the secret key is never stored or printed. Pass `--rotate` to replace an existing key and Secret. Verify the credentials with any SMTP client before deploying Rauthy; new keys can take several minutes to work with SES.

   birdhaus-watch already sends through the same SES identity, from `alerts@birdhaus.store`.

3. **Deploy the workload** (the Secret `birdhaus-auth` is created on first run):

   ```sh
   ./auth/deploy.hs --project <project> --admin-email <operator email>
   ```

   It prints the admin bootstrap password command, the Google callback URL and the store callback URL. Re-running keeps the existing Secret; delete it and re-run to regenerate the encryption keys and admin password (which invalidates encrypted client secrets, so prefer the admin UI).

4. **Admin and MFA.** Read the bootstrap password, sign in at `https://login.birdhaus.store/admin`, change it, and enable the admin MFA requirement in the security settings. Confirm MFA is enforced, then retire `BOOTSTRAP_ADMIN_PASSWORD_PLAIN` (see Open hardening).

5. **Google.** In Google Cloud Console create an OAuth consent screen (External) and a Web application client:

   - Authorized redirect URI: `https://login.birdhaus.store/auth/v1/providers/callback`

   Publish the consent screen (External, In production) before customers use it; while it is in Testing, only added test users can sign in. Then in Rauthy's **Providers** page add a Google provider with the client ID and secret. The provider's **name** is what the login button says, so keep it `Google`. Client branding is separate (see Branding).

6. **The store client.** In Rauthy's **Clients** page create `birdhaus-store`:

   - Redirect URI: `https://birdhaus.store/api/auth/callback` (add `http://localhost:4242/api/auth/callback` for local development)
   - PKCE S256, scopes `openid email profile`

   Put the client ID and secret into the store's Secret `birdhaus-store-auth` (`scripts/store-auth-secret.hs`).

## The store's /login page

Customers sign in on the store's own `/login` page (docs/design/login-page.md) and never see Rauthy's pages:

- **Google** goes through Rauthy with `idp_hint`, using the provider named `Google`, so Rauthy's page passes straight on to Google and back.
- **Email** is passwordless and run by the store: it emails a 6-digit code itself and creates, finds and verifies accounts through Rauthy's admin API. Accounts created that way have no password or passkey; customers log in with a new code each time.

The store needs an API key for that. Admin UI → **API Keys** → new key with **Users: read, create, update**, one per store, then:

```
read -rs RAUTHY_API_KEY && export RAUTHY_API_KEY
./scripts/store-rauthy-key.hs --project <project>                                   # prod: birdhaus-store-rauthy
./scripts/store-rauthy-key.hs --project <project> --name birdhaus-store-dev-rauthy  # dev
```

Redeploy the store; `run.hs` mounts the key Secret and `birdhaus-ses` when they exist, and email sign-in stays hidden until both are there.

## Branding

The store's login page uses the `birdhaus-store` client; Rauthy's own admin and user-account pages use the default `rauthy` client.

1. Admin UI → **Clients** → **Birdhaus Storefront** → **Branding**.
2. Upload `public/mark-login.png` as the logo. It is a 4:1 canvas with the house mark centred; Rauthy caps client logos at 4× height and left-aligns a logo that hugs its image, so the wide canvas is what puts the mark in the middle of the card. `public/logo-login.png` is the wordmark variant, but the text is small at the 84px display height.
3. Set the theme to the store's palette: background `#ffffff`, background-high `#f1f1f1`, text `#111111`, action `#111111`, button text `#ffffff`, error `#aa1111`, border radius `0px`. Set the dark theme to the same values; the store has no dark mode, and the logo padding is white.
4. Repeat the logo and theme on the **`rauthy`** client if the admin and account pages should match.

The logo and theme live in the `auth` database (`client_logos`, and binary `themes` rows — use the UI, not SQL). A Postgres restore brings them back; a fresh auth database starts unbranded.

## Open hardening (2026-10-31)

- **Proxy trust:** `TRUSTED_PROXIES` is still the permissive `0.0.0.0/0 ::/0`; narrow it to the Datum edge range.
- **Admin:** enforce MFA and remove the plaintext bootstrap password from the Secret.
- **Google:** publish the consent screen (In production); Testing blocks everyone except test users.
- **Private address:** `birdhaus-auth` uses `reclaimPolicy: Delete`, so a replacement can change its address. `auth.datum.internal` (`dns/private.yaml`) is a CNAME to Compute's name for the instance, `birdhaus-auth-default-us-east-1-0.instances.datum.internal`, which Compute keeps current. Update the CNAME only if the instance name changes (a new workload name or location).
- **SMTP rotation:** rotate the SES SMTP key with `scripts/ses-smtp.hs --rotate`; the `drewr` user has no IAM, so an admin must run it.
- **Verification:** the passkey round-trip, magic-link email, guest-order linking, Umami events, auth-down path and restart-from-Postgres are not yet exercised; see `docs/design/accounts.md`.

## Configuration notes

- Rauthy requires `HQL_SECRET_RAFT`, `HQL_SECRET_API` and `HQL_NODE_ID` even with `HIQLITE=false`; `auth/deploy.hs` generates the first two. Losing `ENC_KEYS` or the cluster secrets means encrypted client/provider secrets can no longer be read.
- The listen port is `LISTEN_PORT_HTTP` (not `PORT_HTTP`), and `LISTEN_ADDRESS=::` is required on the IPv6-only Network. `RP_ORIGIN` must include `:443`; Rauthy rejects it otherwise.
- `ML_LT_PWD_FIRST=100y` is set on the workload, not in the Secret. Rauthy deletes any account with no password, passkey or provider once its first-password link expires (3 days by default), which is every email customer.
- SES on port 587 needs `SMTP_TLS_MODE=starttls`. The default mode is an insecure local relay on port 1025.

## Operate

- **Logs:** `datumctl compute logs birdhaus-auth`. Startup logs the public URL and any config error; a wrong `PUB_URL`, proxy or encryption key panics at boot.
- **Health:** `GET https://login.birdhaus.store/auth/v1/health` (and `/auth/v1/ping`). The watcher probes it through `ops/watch/checks.json`.
- **Restart:** `datumctl compute restart birdhaus-auth`. It is stateless: users, clients and providers are in Postgres, so it comes back without losing anything.
- **Backups:** the `auth` database is covered by the Postgres base backups and WAL. A restore drill of `birdhaus-pg` also restores accounts; verify by signing in afterwards.
- **Upgrade:** change `rauthyImage` in `auth/deploy.hs` to the new digest and re-run. Rauthy runs its own migrations on start.
- **Encryption keys:** `ENC_KEYS` / `ENC_KEY_ACTIVE` in `birdhaus-auth` encrypt client secrets, upstream provider secrets and cookies in the database. Do not change or lose them without following Rauthy's key-rotation procedure; losing them means re-creating clients and providers.
- **Lost passkey:** a passkey-only user who loses every device needs an admin-assisted reset in the Admin UI. Users who chose a password can reset it by email.
- **Proxy trust:** TLS terminates at the Datum edge, so `PROXY_MODE=true` and `TRUSTED_PROXIES` must include the edge's source range. The deployed value is still the permissive `0.0.0.0/0 ::/0`; narrow it after checking the peer addresses in the instance logs, or Rauthy will accept spoofed client IPs. `SESSION_VALIDATE_IP` is on, so a wrong range shows up as sessions with the proxy's IP in the Admin UI.

- **The public hostname hairpins:** from inside the `birdhaus` Network, `https://login.birdhaus.store` times out through the edge. The store's server-side OIDC calls therefore use `OIDC_INTERNAL_URL=http://auth.datum.internal:8080`, a name in the `birdhaus` Network's private zone (`dns/private.yaml`) that only resolves inside the Network. The browser still uses the public issuer. If that name stops resolving, sign-in fails while the site keeps selling.

## Limits

- **Email login is passkey-first**, not a per-login magic link: Rauthy's magic link activates the account and sets the first passkey or password. Users without a passkey can keep a password.
- **No SSO into Umami.** Umami self-hosted does not support OIDC; its admin login stays local. The store sends `umami.identify` with the Rauthy user ID instead.
- **No HA.** One instance, restored from Postgres if it is replaced. Login is unavailable while it restarts; checkout keeps working.
- **Phase 2:** Microsoft (Entra) and Login with Amazon as generic OIDC providers in Rauthy's Providers page, once the Google flow is verified.
