# Server-configurable keyboard shortcuts

The administrator starts the viewer with `sh run.sh --config viewer.json [PDF]`.
The JSON document contains a `keybindings` object mapping action names to
arrays of key chords. An absent action keeps its defaults. An empty array
disables its shortcuts. Explicit chords take precedence over inherited
shortcuts. Duplicate explicit chords or JSON keys and invalid configuration
prevent startup with an actionable diagnostic.

Astra reviewed this design before implementation. Preserve the current
default bindings, exact modifier matching, input and divider focus rules,
modal dismissal, and early Help, mode, and reload behavior. The same-origin
startup metadata carries validated overrides only. Static hosting retains
defaults. Display effective shortcuts in Help and remove hardcoded shortcut
hints elsewhere. On discovery errors, keep application shortcuts inactive
and show a retry hint in Help.

- [x] Verify and implement the startup option, validation, and metadata in
  `run.sh` and `server.py`. Exercise paths and invalid configuration through
  the launcher. Keep the configuration file outside the HTTP asset allowlist.
- [x] Verify and implement binding resolution and keyboard dispatch, then
  render effective bindings in Help. Check inheritance, disabling, explicit
  precedence, protected controls, and compatibility with the current defaults.
- [x] Document configuration and test serially within the tablet's memory
  limits. Keep browser acceptance checks on GitHub Actions.

The `PDF interaction browsers` workflow exercises the default shortcuts and
a configured viewer in Chrome and Firefox after publication.
