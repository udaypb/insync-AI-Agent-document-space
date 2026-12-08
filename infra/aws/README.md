# AWS deployment

`deploy.sh` orchestrates web builds, artifact uploads, CDK updates and service
bootstrap. Broad upgrades are temporarily locked: the existing sync process
holds canonical rooms whose complete export has not been verified. The preflight
rejects an existing service or data stack before any build or AWS mutation. Direct
`bootstrap.sh` also rejects existing service state or metadata before changing
configuration or restarting containers. Discovery errors fail closed.

This lock is not a capture validator. A nonempty canonical S3 prefix, historical
audit snapshots or an operator confirmation cannot establish complete recovery.
There is no override switch. The next sync/infrastructure task is to implement
and verify the capture and cutover procedure in
[the restart runbook](../../docs/runbooks/sync-restart-recovery.md), then replace
the temporary lock with a reviewed migration gate. Keep the old sync process
online until then. Raw CDK service/data/network changes bypass the orchestration
preflight and are unsupported while this prerequisite is unresolved.

A frontend-only deployment remains available when web changes are ready:

```sh
pnpm --filter @insync/web build
cd infra/aws
npx cdk deploy InsyncWebStack --exclusively --require-approval never
```

This command does not roll out API, sync, MCP or worker changes. Use the
production build environment described in `deploy.sh` for the web build.

For local infrastructure checks, run `npm run build` and `npm test -- --runInBand`
from this directory. Neither command deploys resources.

Run the deployment safety regressions from the repository root:

```sh
node --test scripts/deployment-preflight.test.mjs
bash -n infra/aws/deploy.sh infra/aws/bootstrap.sh
```
