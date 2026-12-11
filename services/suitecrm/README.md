# ClawPilot SuiteCRM service

This service packages the official SuiteCRM 8.10.2 release for Railway. It uses a dedicated MariaDB service and a persistent volume mounted at `/var/lib/suitecrm`. The image does not upgrade an existing volume; use the [upgrade runbook](../../docs/operations/suitecrm.md#upgrade-rule).

The image runs Apache, the SuiteCRM scheduler, and the Symfony Messenger worker. Startup installs an empty database once, generates OAuth signing keys, upserts the ClawPilot client-credentials record, and idempotently installs the searchable `Global ID` field used by ClawPilot. When Product-image credentials are supplied, the same boot creates or repairs the separate forward media and reverse reader principals, assigns their exact deny-by-default ACLs, upserts the reader's dedicated OAuth client, and verifies every postcondition before Apache starts. An existing persisted application is never upgraded implicitly.

Required runtime variables:

- `SUITECRM_DB_HOST`, `SUITECRM_DB_PORT`, `SUITECRM_DB_NAME`
- `SUITECRM_DB_USER`, `SUITECRM_DB_PASSWORD`
- `SUITECRM_PUBLIC_URL`
- `SUITECRM_ADMIN_USER`, `SUITECRM_ADMIN_PASSWORD`
- `SUITECRM_CLIENT_ID`, `SUITECRM_CLIENT_SECRET`

Conditional Product-image bootstrap variables:

- `SUITECRM_MEDIA_USERNAME`, `SUITECRM_MEDIA_PASSWORD` as one complete forward group
- `SUITECRM_PRODUCT_IMAGE_READ_CLIENT_ID`, `SUITECRM_PRODUCT_IMAGE_READ_CLIENT_SECRET`, `SUITECRM_PRODUCT_IMAGE_READ_USERNAME`, `SUITECRM_PRODUCT_IMAGE_READ_PASSWORD` as one complete reverse group

Each group may be provisioned independently before its ClawPilot feature flag is enabled. If any value in a group is present, the group must be complete. User passwords require at least 16 characters; the read client ID must be a UUID and its secret requires at least 32 characters. The image rejects reused administrator, general API, forward, or reverse credentials; it also refuses to adopt a pre-existing user, role, or OAuth client that is not already marked as ClawPilot-managed. It never logs credential values.

The ClawPilot service reaches SuiteCRM over Railway's private network and exposes only the environment's canonical `https://crm.eigenracing.com` or `https://dev.crm.eigenracing.com` browser origin. Credentials stay in Railway variables. MariaDB and the SuiteCRM volume must be backed up and restored as one checkpoint.

## Email search presentation

Boot installs owned `custom/modules/Home/Search.php` and `UnifiedSearch.php` entry overrides plus `custom/include/ClawPilot/EmailSearch.php` and its result template. The native Basic/Elastic engines retain their search, permissions, filters and pagination; request-local subclasses only change result presentation. Email results show the original subject, From, Global ID and dates. The subject opens the SuiteCRM 8 email detail route, not the metadata-only edit form. Other modules retain the native result template. Native Email list/Studio metadata is not rewritten.

The installer preflights all destinations, refuses unmanaged overrides or symlinked destinations/parents, and converges only its own marked files. Review existing custom Home actions before deployment. Capture their original presence/bytes alongside the deployment's recovery checkpoint: an image rollback does not remove already installed volume-backed overrides.

Run `npm run test:suitecrm-email-search` from the repository root for isolated PHP 8.3 / Smarty 4.5.6 rendering and installer tests (Docker required). CI runs this gate independently of the application tests. Validate the native signed-in DEV search and detail link before promoting to PROD; a successful build is not that validation.

New Gmail intake retains exact top-level From/To/CC/BCC evidence for native Email projection. Unavailable historical headers remain unavailable; flattened delivery recipients are not used to invent To/CC/BCC. Historical repair requires a separately reviewed exact-message header reread, not email resend or duplicate import.

## Shared Email database compatibility

The ordinary BPO shared-login worker uses the explicit
`suitecrm-8.10.2-shared-mariadb-11.4-v1` transaction profile. Its reviewed database
patches are **11.4.13 and 11.4.14**, not an unrestricted `11.4.x` range. Legacy
enrollment, permission and historical repair profiles remain 11.4.13-only. All
identity, relationship, policy, transaction and deadline checks remain active.

Do not configure production MariaDB with a floating `mariadb:11.4` image. Pin the
tested exact patch and image digest in Railway; recheck `SELECT VERSION()` and
the deployment image digest before reopening CRM writers. A database patch
change must pass the real shared Email/OAuth/retry matrix before release.

On December 11, read-only investigation found 61 terminal BPO Email jobs after
a November 28 MariaDB redeploy moved the floating tag to 11.4.14. The former
11.4.13-only worker rejected that server before saving Email records. All 61
payloads passed local validation; active native UUID/Global ID lookups found no
copies and the six linked Contacts retained their expected Accounts. This is
diagnostic evidence, not a recovery-completion claim.

The shared route logs only `CLAWPILOT_SHARED_EMAIL_HELD=<categorical hold code>`;
it never logs email content, credentials, SQL, exception messages or diagnostic
payloads. The public error stays generic. Deploying a fix does not revive dead
jobs: review exact identities and current rows before granting the same queued
job one further attempt. Never delete/re-ingest messages or mix in a historical
recovery batch to clear the failed counter.

See the [SuiteCRM Railway runbook](../../docs/operations/suitecrm.md) for topology, variables, first install, Global ID backfill, upgrades, and rollback.

SuiteCRM is licensed under AGPL-3.0 with additional notices. The image downloads the unmodified official release and verifies its published SHA-256 digest during the build.
