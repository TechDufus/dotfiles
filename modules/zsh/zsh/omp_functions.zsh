# Shortcuts for OMP named profiles. Profiles are machine-local (~/.omp/profiles/<name>),
# so each shortcut refuses to run where its profile was never set up instead of
# letting omp create an empty one.

# Qwen on moriarty's OpenAI-compatible server.
omp-qwen() {
  if [[ ! -f "$HOME/.omp/profiles/qwen/agent/models.yml" ]]; then
    print -ru2 "omp-qwen: no qwen profile on this machine (~/.omp/profiles/qwen/agent/models.yml)"
    return 1
  fi
  # Give the local chat and judge roles precedence over project settings.
  command omp --profile=qwen --config "$HOME/.omp/profiles/qwen/agent/config.yml" "$@"
}
