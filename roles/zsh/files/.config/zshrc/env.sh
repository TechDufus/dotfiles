# Homebrew
eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv)"

# fzf
export FZF_BASE=/home/linuxbrew/.linuxbrew/bin/fzf

# Golang
export GOPATH=$HOME/go
export PATH=$PATH:$GOROOT/bin:$GOPATH/bin
export PATH=$PATH:/usr/local/go/bin

# nvm - Node Version Manager
export NVM_DIR="$([ -z "${XDG_CONFIG_HOME-}" ] && printf %s "${HOME}/.nvm" || printf %s "${XDG_CONFIG_HOME}/nvm")"
[ -s "$NVM_DIR/bash_completion" ] && \. "$NVM_DIR/bash_completion" # This loads nvm bash_completion
[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh" # This loads nvm


# Snap
export PATH=$PATH:/snap/bin

# Ansible
export VAULT_SECRET="$HOME/.ansible-vault/vault.secret"


# Ruby
export PATH=`gem environment gemdir`/bin:$PATH

# GPG Signing
export GPG_TTY=$(tty)



export AUTOENV_ENABLE_LEAVE=yes
export AUTOENV_VIEWER=cat
