-- Summon registry (managed by ~/.dotfiles modules/omarchy).
-- Keys mirror modules/hammerspoon/config/apps.lua so macOS and Omarchy share muscle memory. Exception: t is
--   Tern here and T (Shift+t) is Ghostty; macOS uses t for Ghostty and T (Shift+t) for Tern.
-- key: logical key after the CapsLock leader; uppercase = SHIFT + letter. No key = macro-only target.
-- classes: exact window classes, case-insensitive (matched against class and initial_class).
--   Omarchy web apps (omarchy-launch-webapp) get "brave-<host>__<path with / as _>-Default".
-- exec: launch candidates; the first whose binary is on PATH wins (launched via uwsm-app).
-- workspace: home workspace; every new window of the app opens there (cells.lua window rule), however it was
--   launched. bring: summoning moves an existing window to the current workspace.
-- Cells per screen layout live in layouts.lua, keyed by name.
return {
  { name = "agenda", key = "a", classes = { "brave-notes.granola.ai__-Default" }, exec = { "omarchy-launch-webapp https://notes.granola.ai" } },
  { name = "browser", key = "b", classes = { "brave-browser", "chromium", "app.zen_browser.zen", "zen", "firefox" }, exec = { "omarchy-launch-browser" }, workspace = "1" },
  { name = "cursor", key = "c", classes = { "cursor" }, exec = { "cursor" } },
  { name = "signal", key = "C", classes = { "signal" }, exec = { "signal-desktop" }, workspace = "4" },
  { name = "discord", key = "d", classes = { "discord", "brave-discord.com__channels_@me-Default" }, exec = { "discord" }, workspace = "4" },
  { name = "outlook", key = "e", classes = { "brave-outlook.office.com__mail_-Default" }, exec = { "omarchy-launch-webapp https://outlook.office.com/mail/" } },
  { name = "files", key = "f", classes = { "org.gnome.nautilus" }, exec = { "nautilus --new-window" }, bring = true },
  { name = "grokbot", key = "G", classes = { "grok-bot" }, exec = { "grok-bot" } },
  { name = "teams", key = "m", classes = { "brave-teams.microsoft.com__v2_-Default" }, exec = { "omarchy-launch-webapp https://teams.microsoft.com/v2/" } },
  { name = "moonlight", key = "M", classes = { "com.moonlight_stream.Moonlight", "moonlight" }, exec = { "moonlight", "moonlight-qt" } },
  { name = "obsidian", key = "n", classes = { "md.obsidian.Obsidian", "obsidian" }, exec = { "obsidian" }, workspace = "3" },
  { name = "onepassword", key = "o", classes = { "com.onepassword.OnePassword", "1password" }, exec = { "1password" }, bring = true },
  { name = "spotify", key = "s", classes = { "spotify" }, exec = { "spotify-launcher", "spotify" }, workspace = "5" },
  { name = "tern", key = "t", classes = { "so.stencil.tern" }, exec = { "tern" }, workspace = "1" },
  { name = "terminal", key = "T", classes = { "com.mitchellh.ghostty", "ghostty", "foot" }, exec = { "ghostty", "xdg-terminal-exec" }, workspace = "1" },
  -- Macro target (CapsLock twice, then g): Raycast GIF search stand-in.
  { name = "gifs", classes = { "brave-giphy.com__-Default" }, exec = { "omarchy-launch-webapp https://giphy.com" } },
}
