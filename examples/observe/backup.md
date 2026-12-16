# Atlas backup and migration

The portable backup contains only the validated role, behavior level and hours. It does not contain project paths, machine names, connections, keys, launcher backups or personal profile text. Store it privately. It is not encrypted. Use matching Atlas versions on both machines.

Create a private directory and export the installed behavior (the destination must not exist).

```sh
mkdir -m 700 ~/atlas-backup
./atlas backup export ~/atlas-backup/atlas.json
```

Record the printed SHA-256 separately and transfer the file and digest securely. On the destination, create a private directory and preview the import with the recorded digest.

```sh
mkdir -m 700 ~/atlas-restore
./atlas backup import ~/atlas-backup/atlas.json SHA256 ~/atlas-restore/preset.json
./atlas backup import ~/atlas-backup/atlas.json SHA256 ~/atlas-restore/preset.json --apply
./atlas --guide --preset ~/atlas-restore/preset.json
```

Alternatively preview `./atlas --preset ~/atlas-restore/preset.json --root /path/to/project`, then add `--apply` after reviewing. Select the destination's project roots, host and machine explicitly. Restore does not activate schedules or connections. Existing Atlas installations and preset files are not replaced. A digest mismatch or unsupported backup version is refused. Use the digest belonging to the chosen backup.

Optional personal workspace files are separate and remain local unless you deliberately transfer them. The existing `examples/observe/profile.mjs` supports `export WORKSPACE NEW_ARCHIVE` and `import ARCHIVE NEW_DIRECTORY SHA256`. It requires private directories, excludes other files and rejects detected secrets. Its JSON is unencrypted, and its secret detection is not exhaustive. Review the files before exporting. It does not restore Atlas's generated `profile.md` goal. Enter a new goal during setup.
