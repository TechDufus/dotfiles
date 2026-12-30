# Use Moriarty's current model, not the last ID cached by OMP or a project.
omp-local() {
  emulate -L zsh
  local agent="$HOME/.omp/profiles/local/agent"
  if [[ ! -f "$agent/models.yml" || ! -f "$agent/config.yml" ]]; then
    print -ru2 "omp-local: local profile not installed; run dotfiles first"
    return 1
  fi

  # Standalone `omp search` reads PI_CONFIG_FILES, not the chat --config flag.
  local -x PI_CONFIG_FILES="$agent/config.yml" PI_SMOL_MODEL= PI_SLOW_MODEL= PI_PLAN_MODEL=
  case "$1" in
    search|config|models|--help|-h|--version|-v)
      command omp --profile=local "$@"
      return
      ;;
  esac

  # A failed refresh can return success with yesterday's catalog. Check the
  # live endpoint before asking OMP to refresh its own metadata and picker.
  local selection
  selection=$(command bun -e '
    const { baseUrl, discovery } = Bun.YAML.parse(await Bun.file(process.argv[1]).text()).providers.moriarty;
    const url = `${baseUrl}/models`;
    const response = await fetch(url, {signal: AbortSignal.timeout(discovery.timeoutMs), redirect: "error"}).catch(() => null);
    if (!response?.ok) {
      console.error(`omp-local: cannot reach ${url}${response ? ` (HTTP ${response.status})` : ""}`);
      process.exit(1);
    }
    const rows = (await response.json().catch(() => null))?.data;
    const id = Array.isArray(rows) && rows.length === 1 && rows[0]?.id;
    if (typeof id !== "string" || !/^[\w./:+-]+$/.test(id)) {
      console.error(`omp-local: expected one usable model at ${url}; got ${rows?.length ?? "an invalid response"}`);
      process.exit(1);
    }
    const model = `moriarty/${id}`;
    console.log(JSON.stringify({modelRoles: {default: model}, enabledModels: [model]}));
  ' "$agent/models.yml") || return 1

  command omp --profile=local models refresh --no-extensions --json </dev/null >/dev/null || return 1
  command omp --profile=local --config =(print -r -- "$selection") "$@"
}
