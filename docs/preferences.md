# Preferences

Preferences belong to the person using OpsCapsule rather than to any
engagement, so they live outside every workspace and are never written to a
manifest. They are stored in `preferences.json` beside the application's other
private state.

Select **Settings** in the top navigation. **General** controls appearance,
**Credentials** creates and lists reusable identities, **Extensions** manages bundled
extensions, and **Git identity** controls author inheritance for new capsules when the extension is enabled.
The native application menu also opens Settings.

In **Settings → Credentials**, choose **Add credential**, name the identity,
and select a host AWS profile or an existing agent provider login. You can
save a definition before creating a workspace. In **Workspace Studio →
Credentials**, choose **Use a reusable credential** to add the reference to
that workspace. Save the workspace to authenticate and assign the identity.
Each credential has one expandable row with a workspace count. Expand it
to see the reusable definition, workspace copies and their inference or
target assignments. Use **Edit** beside a reusable definition to change its name, source, or
model for future workspace selections. Changing the source gives it a new
broker identity. **Delete → Confirm delete** removes the saved definition
from Settings. Existing workspace copies and sign-ins stay with their
original identities. In the expanded row, each workspace copy
has its own **Edit** and **Delete** actions. The delete confirmation lists
any inference or target assignments it clears in that workspace. Select the
workspace name to open its credentials in Workspace Studio.

| Platform | Location |
| --- | --- |
| macOS | OpsCapsule → Settings…, or ⌘, |
| Linux and Windows | File → Settings, or Ctrl+, |

A damaged or outdated preferences file falls back to the defaults rather than
failing. A theme reverting is an acceptable outcome; refusing to start a
capsule is not.

## Appearance

| Setting | Behaviour |
| --- | --- |
| Match the system | Follows the operating system, and changes with it while the window is open |
| Light | Always light |
| Dark | Always dark |

Following the system is the default, because an application that ignores the
system appearance is the one that looks broken at night. The choice is also
applied to Electron's `nativeTheme`, so the title bar and system dialogs stay
in step with the window, and the window's initial background matches the
resolved theme so launching does not flash the wrong colour.

This applies to OpsCapsule itself. The terminal panes keep a dark palette in
both themes: their colours are an xterm theme whose ANSI values assume a dark
background, and inverting them would make output from programs inside the
capsule harder to read rather than easier.

## Themes

Every colour in the interface is a CSS custom property, defined once per theme
in `src/renderer/src/styles.css`, and organised into ramps:

| Ramp | Purpose |
| --- | --- |
| `--surface-1` … `--surface-12` | Backgrounds and text, darkest to lightest |
| `--accent-1` … `--accent-6` | The cyan the product is built around |
| `--success-*`, `--warning-*`, `--danger-*`, `--info-*` | Status |
| `--scrim-*`, `--tint-*` | Translucent overlays |

The interface previously held 197 distinct colours across 215 usages, most
differing by less than the eye can see. That made a light theme impossible to
write and a custom one impossible to maintain, so they were consolidated into
46 tokens.

Consolidation kept the most-used colour of each group as the representative, so
the colours covering the most screen did not move at all. Half the remaining
usages shift by around two units of CIELAB distance and nine in ten by under
seven, which is between imperceptible and barely visible.

The light values were derived by inverting lightness while keeping hue, then
damping saturated accents and clamping the extremes. That is a starting point
rather than a finished design, and each token is one line to adjust.

A custom theme is a block of the same token names with different values.

A test asserts that no colour appears outside a theme block, that both themes
define the same tokens, and that each declares a `color-scheme` so native
controls follow. A token defined in only one theme would silently inherit the
other's value and produce an unreadable patch.

User-defined themes are not implemented. The token layer is what makes them
possible: a custom theme is a set of values for the same names.

## Git

On a fresh install, open **Settings → Extensions → Git identity** and select
**Allow and enable**. Choose **Configure** to change **Inherit host Git identity
by default**, which starts on. Upgrading an existing installation carries
forward its application preference and workspace overrides for the original
bundled extension.

The main process asks
host Git for the effective `user.name` and `user.email`, including identities
selected by `includeIf` rules for configured repositories, and writes only
those values into a private per-session configuration.

Each workspace may follow this application preference, force inheritance on,
or turn it off. Disabling the extension in Settings stops identity inheritance
for every new capsule, including workspaces that force it on. The workspace choice is manifest-safe; the resolved name and
email remain host-local and are never written to `workspace.yaml`.

Credential helpers, hooks, SSH commands, signing configuration, arbitrary
includes, and other Git settings are not imported. SSH authentication uses the optional [SSH agent extension](extensions.md#ssh-agent-on-macos).
Commit signing is a separate capability. Platform system Git
configuration is disabled inside capsules for the same reason; on macOS the
selected direct Xcode/Command Line Tools Git binary is used so Apple's launcher
does not need to write outside the capsule-private temporary directory.
