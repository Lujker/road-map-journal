# Atlas presets

Choose a starting point for the owner.

| Preset | Use | First task to ask Atlas |
| --- | --- | --- |
| `assistant.json` | Help on request, no project required | Summarize my priorities and suggest a next step. |
| `employee.json` | Check agreed recurring duties on a project | Review the project's approved routines and report what is due. |
| `coordinator.json` | Coordinate authorized project work | Review the project status and surface decisions for the owner. |

From the repository on Linux or WSL with Node 24+, launch the guide with the selected preset.

```sh
./atlas --guide --preset examples/observe/presets/assistant.json
```

Replace the filename to choose another role. The guide shows the preset and
lets you change initiative and hours before previewing the changes. It asks for
local project and goal details. Confirm only after checking the preview. Employee
and coordinator with `authorized` need an existing RMJ board. Coordinator also
needs a configured conductor service. Setup prepares files but does not enable
schedules or approve work. The sample hours use the local time zone. Adjust them
to the owner's schedule. Quiet hours affect Atlas Control notices only.

The JSON files are editable. Keep `version`, `role`, `level` and optional
`workHours` and `quietHours` in the supported format. Alternatively override
behavior in the guide, or export the installed behavior with
`./atlas --export-preset > my-preset.json`. Presets and exports omit goals,
project paths, credentials and permissions. Review the file before sharing.
See [behavior and portable presets](../README.md#behavior-and-portable-presets)
for levels, hour syntax and activation details.
