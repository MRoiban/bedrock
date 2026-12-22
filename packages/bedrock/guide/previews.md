# Previews

Part of the [author guide](../AGENTS.md).

```sh
bedrock deploy --preview
```

runs the code in the current directory as `<name>--preview`, next to the live
pebble, on a fresh copy of its live data. Use it to see a migration or a redesign
work on real data first. Nothing you do there changes the live pebble.

- Each preview deploy starts again from the current live data. Changes made in the preview are lost.
- Migrations run on the copy under the [live migration rules](database.md#schema-and-migrations),
  so one that would be refused in production is refused here.
- Only creators signed in with a browser can open it, whatever `access` says.
  Public routes, pebble tokens and OAuth are closed.
- Jobs do not run on a schedule; `bedrock jobs run <name>--preview <job>` still works.
- Secrets are not copied, so connections to other pebbles and outside services are
  missing. If the pebble cannot start without one, set a test value first:
  `bedrock secrets set <name>--preview NAME`.
- **Services do run**, on copied data. If one acts on the outside world with
  credentials or queues kept in the database, skip it when `process.env.BEDROCK_PREVIEW === "1"`.
- Buckets are included. Directories from `backup.directories` are not.
- Previews are not backed up and never raise alerts.

Remove it with `bedrock rm <name>--preview --yes`; deleting the pebble removes its
preview too. The pebble must be deployed already, and its name can have at most 23 characters.
