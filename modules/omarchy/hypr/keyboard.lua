-- Managed by ~/.dotfiles modules/omarchy (CapsLock is the summon leader; Compose moves to Right Alt).
-- The session is Dvorak on every machine. Omarchy's default input.lua would take the layout from
-- /etc/vconsole.conf, which modules/system sets to US on a virtual machine for its hypervisor
-- console and disk-unlock prompt. Moonlight and real keyboards send key positions, so they need this.
hl.config({
  input = {
    kb_layout = "us",
    kb_variant = "dvorak",
    kb_options = "caps:none,compose:ralt,shift:both_capslock_cancel",
  },
})
