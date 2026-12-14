# Check a Waystation store

Run `doctor` on the machine with the local store. Set `WAYSTATION_STORE` to
the absolute path of the initialized store:

```sh
WAYSTATION_STORE=/path/to/waystation/data waystation doctor
```

In a source checkout, use `node bin/waystation.mjs doctor` in place of
`waystation doctor`. Run the check while no other process is changing the
store or switching branches. Doctor does not take the write lock, replay
journals, repair files, stage changes, create commits, or contact a Git remote.

The report covers the transaction state, store metadata, worker roster,
project records, issue file reservations, canonical issue IDs after project
renames, and issued-ID continuity in the current checkout's Git history.
Continuity checks older commits as well as the tip: reverting a commit does
not free the IDs issued in it. Commits reachable only from other branches
are not checked.

- `PASS`: The check found no problem.
- `FAIL`: The check found invalid data or a contradiction. The report names
  the affected path or ID and suggests what to inspect or recover.
- `INCOMPLETE`: The check could not establish the result. A pending journal
  prevents checking a partially written store. A standalone store, a branch
  with no committed ledger, or a shallow checkout cannot establish continuity.
  For a shallow checkout, use a full checkout or obtain the missing history
  separately before rerunning the command.

The exit status is zero only if all checks pass. Otherwise it is nonzero.
Treat a rolled-back ledger as a recovery problem. Reconcile the live files
with the committed reservations rather than dropping or reusing IDs.
