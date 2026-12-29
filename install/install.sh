#!/bin/sh
# Installs Opum Core and starts "opum setup", on macOS, Linux and WSL:
#   curl -fsSL https://opum.ai/install.sh | sh
# Everything, the call too, stands in one { ... } group: a script that arrives only
# in part is a syntax error and runs nothing. Put nothing after its "}". It never uses administrator rights, never
# edits a shell's profile and removes nothing.

# The texts are called by name through opum_stop, which ShellCheck can't follow.
# (SC2317 is the same finding in ShellCheck 0.9.)
# shellcheck disable=SC2317,SC2329
{
opum_install() {
  # --- texts ---
  opum_say() {
    printf '%s\n' "$@"
  }
  # Ends the run: the named text, then the line that says nothing was changed.
  opum_stop() {
    "$@" >&2
    printf '\nNothing was changed.\n' >&2
    exit 1
  }
  text_git_bash() {
    opum_say 'This is Git Bash on Windows. Open PowerShell and run:' \
      '  irm https://opum.ai/install.ps1 | iex'
  }
  text_system() {
    opum_say "Opum runs on macOS, Linux and Windows. This system is $1."
  }
  text_processor() {
    opum_say "Opum runs on x64 and arm64 processors. This Node.js is built for $1."
  }
  text_alpine() {
    opum_say "Opum doesn't run on Alpine Linux yet. It needs a Linux with glibc, such as Debian, Ubuntu or Fedora."
  }
  text_sudo() {
    opum_say 'Please run this command again without sudo.' \
      'Opum installs into your own folders and needs no administrator rights.'
  }
  text_own_folder() {
    opum_say '  mkdir -p ~/.npm-global' \
      '  npm config set prefix ~/.npm-global' \
      "  export PATH=\"\$HOME/.npm-global/bin:\$PATH\"" \
      "Add the last line to your shell's profile too, so that it stays."
  }
  text_new_terminal() {
    opum_say 'Then open a new terminal and run the Opum command again.'
  }
  # $1 the old version or nothing; $2 the system's command or nothing;
  # $3 the major version of a system package that is too old, or nothing.
  text_node() {
    if [ -n "$1" ]; then
      opum_say "Opum needs Node.js 22 or newer. This computer has $1."
    else
      opum_say 'Opum needs Node.js 22 or newer, and this computer has no Node.js.'
    fi
    if [ "$2" = 'brew install node' ]; then
      opum_say 'Install it with:' "  $2"
      text_new_terminal
    elif [ -n "$2" ]; then
      opum_say 'Install it with npm:' "  $2" 'Then give npm a folder of your own, so that it never needs sudo:'
      text_own_folder
      opum_say 'Then run the Opum command again.'
    else
      if [ -n "$3" ]; then opum_say "The package of your system is Node.js $3, which is too old."; fi
      opum_say 'Get it from https://nodejs.org/en/download'
      text_new_terminal
    fi
  }
  text_git() {
    opum_say 'Opum needs Git, and this computer has no Git.'
    if [ -n "$1" ]; then
      opum_say 'Install it with:' "  $1"
    else
      opum_say 'Get it from https://git-scm.com/downloads'
    fi
    text_new_terminal
  }
  text_no_npm() {
    opum_say 'Opum needs npm, and this computer has no npm.' \
      'It normally comes with Node.js. Get both from https://nodejs.org/en/download'
  }
  text_not_writable() {
    opum_say "npm can't write to its global folder:" "  $1" 'Give npm a folder of your own:'
    text_own_folder
    opum_say 'Or install Node.js with a version manager such as nvm or fnm.' \
      'Then run the Opum command again.'
  }
  text_no_terminal() {
    opum_say 'There is no terminal here to ask questions. To install Opum without questions, run:' \
      '  curl -fsSL https://opum.ai/install.sh | sh -s -- --yes' \
      'This installs Core, Tasks and Context, and Tracker if Bun is there.'
  }
  text_bad_version() {
    opum_say "OPUM_VERSION must be a full version from 1.0.3 on, such as 1.0.3. It is \"$1\"."
  }
  # $1 the tool, $2 the version here, $3 the command that updates it.
  text_other_tool() {
    opum_say "Opum Core $2 is here already, installed with $1. Update it with the same tool:" \
      "  $3" 'Then run:' '  opum setup'
  }
  text_failed() {
    opum_say "$1 could not install Opum Core. The message above says why." \
      'To try again, run the same command.'
  }
  text_dry_run() {
    opum_say 'Nothing is changed. The script would run:' "  $1" '  opum setup' \
      'After Core is installed, opum setup --dry-run shows the rest.'
  }
  # $1 "npm's" or "Bun's", $2 the global folder.
  text_inside_project() {
    opum_say "$1 global folder lies inside the project folder you are in:" "  $2" \
      'Run the command again from another folder, for example your home folder.'
  }
  text_hidden() {
    opum_say "$1 is only found inside the folder you are in:" "  $2" \
      'Run the command again from another folder, for example your home folder.'
  }
  # $1 npm or Bun, $2 the command that shows why.
  text_no_folder() {
    opum_say "$1 did not name its global folder." "Run $2 to see why, then run the Opum command again."
  }
  # $1 the file, $2 the command that installs Core again.
  text_missing() {
    opum_say 'This file of Opum Core is missing:' "  $1" 'Install Core again with:' "  $2" \
      'Then run the Opum command again.'
  }
  text_bun_not_writable() {
    opum_say "Bun can't write to its global folder:" "  $1" 'Give Bun a folder of your own:' \
      "  export BUN_INSTALL=\"\$HOME/.bun-global\"" \
      "  export PATH=\"\$HOME/.bun-global/bin:\$PATH\"" \
      "Add both lines to your shell's profile too, so that they stay." \
      'Then run the Opum command again.'
  }
  text_unknown_option() {
    opum_say "opum: unknown option $1. Run opum setup --help."
  }
  text_help() {
    opum_say 'Usage: opum setup [options]' \
      '' \
      "Installs Opum's products, and its plugins for Claude Code and Codex." \
      'It asks before it installs. You can run it again at any time.' \
      '' \
      'Options:' \
      "  --yes               Don't ask. Installs Tasks, Context, and Tracker if Bun is there" \
      '  --products <list>   tasks, context, tracker, or none' \
      '  --skills <list>     Names of skills, all, or none' \
      '  --agents <list>     claude, codex' \
      '  --no-agents         Leave the coding agents alone' \
      '  --dry-run           Show the steps, change nothing' \
      '  --help              Print this help' \
      '' \
      'Lists are separated by commas: --products tasks,context'
  }
  # --- end of texts ---

  # npm or Bun failed while installing: something may have changed.
  opum_fail() {
    text_failed "$opum_name" >&2
    exit 1
  }
  # True for a full version such as 1.0.3.
  # Digits are listed one by one: a range such as 0-9 follows the locale.
  opum_full_version() {
    case $1 in
      *[!0123456789.]* | .* | *. | *..* | *.*.*.*) return 1 ;;
      *.*.*) return 0 ;;
      *) return 1 ;;
    esac
  }
  # True when npm can create files in $1, or in the folder that will hold it.
  opum_writable() {
    opum_dir=$1
    while [ ! -e "$opum_dir" ]; do
      case $opum_dir in
        */?*) opum_dir=${opum_dir%/*} ;;
        *) opum_dir=/ ;;
      esac
      if [ -z "$opum_dir" ]; then opum_dir=/; fi
    done
    [ -w "$opum_dir" ]
  }

  # The real path of a folder, as far as it exists.
  opum_real() {
    opum_dir=$1
    opum_tail=''
    while [ ! -d "$opum_dir" ]; do
      case $opum_dir in
        */?*) ;;
        *) break ;;
      esac
      opum_tail=/${opum_dir##*/}$opum_tail
      opum_dir=${opum_dir%/*}
      if [ -z "$opum_dir" ]; then opum_dir=/; fi
    done
    if [ -d "$opum_dir" ]; then opum_dir=$(CDPATH='' cd "$opum_dir" 2>/dev/null && pwd -P); fi
    printf '%s' "${opum_dir%/}$opum_tail"
  }
  # True when $1 is the folder $2 or lies inside it.
  opum_inside() {
    case ${1%/}/ in
      "${2%/}"/*) return 0 ;;
      *) return 1 ;;
    esac
  }
  # True for one line that is a full path.
  opum_absolute() {
    case $1 in
      *"$opum_newline"*) return 1 ;;
      /*) return 0 ;;
      *) return 1 ;;
    esac
  }
  opum_newline='
'
  # The folder left out of PATH that holds the program $1, if any.
  opum_left_out() {
    opum_left=$opum_skipped:
    while [ -n "$opum_left" ]; do
      opum_one=${opum_left%%:*}
      opum_left=${opum_left#*:}
      if [ -n "$opum_one" ] && [ -f "$opum_one/$1" ] && [ -x "$opum_one/$1" ]; then
        printf '%s' "$opum_one"
        return
      fi
    done
  }

  opum_yes=''
  opum_dry=''
  opum_skip=''
  for opum_arg in "$@"; do
    if [ -n "$opum_skip" ]; then
      opum_skip=''
      continue
    fi
    case $opum_arg in
      --yes) opum_yes=1 ;;
      --dry-run) opum_dry=1 ;;
      --no-agents) ;;
      --products | --skills | --agents) opum_skip=1 ;;
      --help)
        text_help
        exit 0
        ;;
      *)
        text_unknown_option "$opum_arg" >&2
        exit 2
        ;;
    esac
  done

  # The project folder, by the rule of Core's src/launcher/start-program.ts: none in home,
  # above it or in /; else the nearest folder with .git below home, else this folder.
  opum_start=$(pwd -P)
  opum_home=$(opum_real "${HOME:-/}")
  opum_project=''
  if [ "$opum_start" != / ] && ! opum_inside "$opum_home" "$opum_start"; then
    opum_project=$opum_start
    opum_up=$opum_start
    while [ -n "$opum_up" ]; do
      if [ -e "$opum_up/.git" ]; then
        opum_inside "$opum_home" "$opum_up" || opum_project=$opum_up
        break
      fi
      opum_up=${opum_up%/*}
    done
  fi

  # PATH keeps its full paths outside the project: relative entries, those inside it and
  # the node_modules/.bin of this folder and of those above it are not used.
  opum_left=$PATH:
  opum_keep=''
  opum_skipped=''
  while [ -n "$opum_left" ]; do
    opum_one=${opum_left%%:*}
    opum_left=${opum_left#*:}
    opum_out=''
    case $opum_one in
      /*)
        opum_at=$(opum_real "$opum_one")
        if [ -n "$opum_project" ] && opum_inside "$opum_at" "$opum_project"; then opum_out=1; fi
        case $opum_at in
          */node_modules/.bin)
            if opum_inside "$opum_start" "${opum_at%/node_modules/.bin}"; then opum_out=1; fi
            ;;
        esac
        ;;
      *) opum_out=1 ;;
    esac
    if [ -n "$opum_out" ]; then
      opum_skipped=${opum_skipped:+$opum_skipped:}${opum_one:-.}
    else
      opum_keep=${opum_keep:+$opum_keep:}$opum_one
    fi
  done
  PATH=$opum_keep

  opum_os=$(uname -s)
  case $opum_os in
    Darwin | Linux) ;;
    MINGW* | MSYS* | CYGWIN*) opum_stop text_git_bash ;;
    *) opum_stop text_system "$opum_os" ;;
  esac
  if [ -n "${SUDO_USER-}" ] && [ "$SUDO_USER" != root ] && [ "$(id -u)" = 0 ]; then
    opum_stop text_sudo
  fi
  opum_distro=''
  opum_like=''
  opum_release=''
  if [ "$opum_os" = Linux ] && [ -r /etc/os-release ]; then
    # shellcheck source=/dev/null
    opum_distro=$(. /etc/os-release && printf '%s' "${ID-}")
    # shellcheck source=/dev/null
    opum_like=$(. /etc/os-release && printf '%s' "${ID_LIKE-}")
    # shellcheck source=/dev/null
    opum_release=$(. /etc/os-release && printf '%s' "${VERSION_ID-}")
  fi

  # Node.js: the system it is built for first, then its version.
  opum_node=$(command -v node)
  opum_facts=''
  if [ -n "$opum_node" ]; then
    opum_facts=$("$opum_node" -p 'var p=process,r=p.report&&p.report.getReport();[p.versions.node,p.arch,r&&r.header.glibcVersionRuntime?"glibc":"other"].join(" ")' </dev/null)
  fi
  opum_has=${opum_facts%% *}
  if [ -n "$opum_facts" ]; then
    opum_arch=${opum_facts#* }
    opum_arch=${opum_arch%% *}
    case $opum_arch in
      x64 | arm64) ;;
      *) opum_stop text_processor "$opum_arch" ;;
    esac
    if [ "$opum_os" = Linux ] && [ "${opum_facts##* }" != glibc ]; then opum_stop text_alpine; fi
  fi
  if [ -z "$opum_node" ]; then
    opum_where=$(opum_left_out node)
    if [ -n "$opum_where" ]; then opum_stop text_hidden 'Node.js' "$opum_where"; fi
  fi
  if [ -z "$opum_has" ] || [ "${opum_has%%.*}" -lt 22 ]; then
    opum_command=''
    opum_packaged=''
    if [ "$opum_os" = Darwin ]; then
      if command -v brew >/dev/null; then opum_command='brew install node'; fi
    elif command -v apt-cache >/dev/null; then
      # The package lists say which Node.js this system would install.
      opum_listed=$(apt-cache show --no-all-versions nodejs 2>/dev/null </dev/null)
      case $opum_listed in
        *'Version: '*)
          opum_major=${opum_listed#*Version: }
          opum_major=${opum_major%%[!0123456789:]*}
          opum_major=${opum_major#*:}
          if [ -n "$opum_major" ] && [ "$opum_major" -ge 22 ]; then
            opum_command='sudo apt install nodejs npm'
          else
            opum_packaged=$opum_major
          fi
          ;;
      esac
    else
      case $opum_distro in
        fedora) opum_command='sudo dnf install nodejs npm' ;;
        arch) opum_command='sudo pacman -S nodejs npm' ;;
        opensuse-tumbleweed) opum_command='sudo zypper install nodejs-default npm-default' ;;
        opensuse-leap)
          if [ "${opum_release%%.*}" -ge 16 ]; then
            opum_command='sudo zypper install nodejs-default npm-default'
          fi
          ;;
      esac
    fi
    opum_stop text_node "$opum_has" "$opum_command" "$opum_packaged"
  fi

  # Git. On macOS /usr/bin/git is there without the developer tools, and only opens a window.
  opum_git=$(command -v git)
  if [ "$opum_os" = Darwin ] && [ "$opum_git" = /usr/bin/git ] && ! xcode-select -p >/dev/null 2>&1; then
    opum_git=''
  fi
  if [ -z "$opum_git" ]; then
    opum_where=$(opum_left_out git)
    if [ -n "$opum_where" ]; then opum_stop text_hidden 'Git' "$opum_where"; fi
    opum_command=''
    if [ "$opum_os" = Darwin ]; then
      opum_command='xcode-select --install'
    else
      case " $opum_distro $opum_like " in
        *' debian '* | *' ubuntu '*) opum_command='sudo apt install git' ;;
        ' fedora '*) opum_command='sudo dnf install git' ;;
        ' arch '*) opum_command='sudo pacman -S git' ;;
        ' opensuse'*) opum_command='sudo zypper install git' ;;
      esac
    fi
    opum_stop text_git "$opum_command"
  fi

  # npm, or Bun when only Bun is there. The same file is used for every call.
  opum_tool=npm
  opum_name=npm
  opum_bin=$(command -v npm)
  if [ -z "$opum_bin" ]; then
    opum_tool=bun
    opum_name=Bun
    opum_bin=$(command -v bun)
  fi
  if [ -z "$opum_bin" ]; then
    opum_where=$(opum_left_out npm)
    if [ -n "$opum_where" ]; then opum_stop text_hidden 'npm' "$opum_where"; fi
    opum_stop text_no_npm
  fi

  opum_tty=''
  if [ -t 1 ] && (exec </dev/tty) 2>/dev/null; then opum_tty=1; fi
  if [ -z "$opum_tty$opum_yes$opum_dry" ]; then opum_stop text_no_terminal; fi

  opum_want=${OPUM_VERSION-}
  if [ -n "$opum_want" ]; then
    if [ "${#opum_want}" -gt 20 ] || ! opum_full_version "$opum_want"; then opum_stop text_bad_version "$opum_want"; fi
    opum_minor=${opum_want#*.}
    opum_patch=${opum_minor#*.}
    opum_minor=${opum_minor%%.*}
    if [ "${opum_want%%.*}" -lt 1 ] ||
      { [ "${opum_want%%.*}" -eq 1 ] && [ "$opum_minor" -eq 0 ] && [ "$opum_patch" -lt 3 ]; }; then
      opum_stop text_bad_version "$opum_want"
    fi
  fi

  # From here on, npm and Bun run in the root folder, so that no project's settings are read.
  if [ "$opum_tool" = npm ]; then
    opum_asked='npm root -g'
    opum_root=$(cd / && "$opum_bin" root -g </dev/null) || opum_stop text_no_folder npm "$opum_asked"
  elif [ -n "${BUN_INSTALL_GLOBAL_DIR-}" ]; then
    opum_asked='bun pm bin -g'

    opum_root=$BUN_INSTALL_GLOBAL_DIR/node_modules
  else
    opum_asked='bun pm bin -g'
    opum_root=${BUN_INSTALL:-$HOME/.bun}/install/global/node_modules
  fi
  opum_absolute "$opum_root" || opum_stop text_no_folder "$opum_name" "$opum_asked"
  if [ -n "$opum_project" ] && opum_inside "$(opum_real "$opum_root")" "$opum_project"; then
    opum_stop text_inside_project "$opum_name's" "$opum_root"
  fi
  if [ -z "$opum_want" ]; then
    if [ "$opum_tool" = npm ]; then
      opum_want=$(cd / && "$opum_bin" view @opum-ai/core version </dev/null) || opum_stop text_failed "$opum_name"
    else
      # Bun asks a registry only from a folder with a package.json: an empty one of our own.
      opum_dir=$(mktemp -d "${TMPDIR:-/tmp}/opum.XXXXXX") || opum_stop text_failed "$opum_name"
      printf '{}\n' >"$opum_dir/package.json" || opum_stop text_failed "$opum_name"
      opum_want=$(cd "$opum_dir" && "$opum_bin" pm view @opum-ai/core version </dev/null) ||
        opum_stop text_failed "$opum_name"
    fi
    opum_full_version "$opum_want" || opum_stop text_failed "$opum_name"
  fi
  # A Core without its command file is not there.
  opum_entry=$opum_root/@opum-ai/core/bin/opum.cjs
  opum_have=''
  if [ -f "$opum_root/@opum-ai/core/package.json" ] && [ -f "$opum_entry" ]; then
    opum_have=$("$opum_node" -p 'require(process.argv[1]).version' "$opum_root/@opum-ai/core/package.json" </dev/null)
  fi

  # A Core that pnpm, Yarn or Volta installed stays theirs.
  opum_other=$(command -v opum)
  opum_owner=''
  if [ -z "$opum_have" ] && [ -n "$opum_other" ]; then
    opum_owner=$("$opum_node" -e 'var fs=require("fs"),e=process.env,a=process.argv[1],r=a,t="";try{r=fs.realpathSync(a);if(fs.statSync(r).size<8192)t=fs.readFileSync(r,"utf8")}catch(x){}
var under=d=>Boolean(d)&&(a.startsWith(d+"/")||r.startsWith(d+"/"));
process.stdout.write(under(e.VOLTA_HOME||e.HOME+"/.volta")||/\/volta-shim$/.test(r)||r.includes("/tools/image/packages/")?"volta"
:under(e.PNPM_HOME)||under(e.HOME+"/Library/pnpm")||under(e.HOME+"/.local/share/pnpm")||/\/\.pnpm\/|\/store\/v\d+\/links\//.test(r+" "+t)?"pnpm"
:under(e.HOME+"/.yarn/bin")||/\/(\.config\/yarn|\.yarn|yarn\/data)\/global\//.test(r)?"yarn":"")' "$opum_other" </dev/null)
  fi

  if [ -n "$opum_owner" ]; then
    opum_have=$(cd / && "$opum_other" --version </dev/null)
    opum_help=$(cd / && "$opum_other" setup --help 2>/dev/null </dev/null)
    case $opum_help in
      'Usage: opum setup'*) opum_say "Opum Core $opum_have is already installed." ;;
      *)
        case $opum_owner in
          pnpm) opum_command="pnpm add -g @opum-ai/core@$opum_want" ;;
          yarn) opum_command="yarn global add @opum-ai/core@$opum_want" ;;
          volta) opum_command="volta install @opum-ai/core@$opum_want" ;;
        esac
        opum_stop text_other_tool "$opum_owner" "$opum_have" "$opum_command"
        ;;
    esac
    set -- "$opum_other" setup "$@"
  else
    if [ "$opum_have" != "$opum_want" ] && [ "$opum_tool" = npm ]; then
      opum_prefix=$(cd / && "$opum_bin" prefix -g </dev/null) || opum_stop text_no_folder npm 'npm prefix -g'
      opum_absolute "$opum_prefix" || opum_stop text_no_folder npm 'npm prefix -g'
      if ! opum_writable "$opum_root" || ! opum_writable "$opum_prefix/bin"; then
        opum_stop text_not_writable "$opum_root"
      fi
    elif [ "$opum_have" != "$opum_want" ] && ! opum_writable "$opum_root"; then
      opum_stop text_bun_not_writable "$opum_root"
    fi
    opum_add=install
    if [ "$opum_tool" = bun ]; then opum_add=add; fi
    if [ "$opum_have" != "$opum_want" ] && [ -n "$opum_dry" ]; then
      text_dry_run "$opum_tool $opum_add -g --ignore-scripts @opum-ai/core@$opum_want"
      exit 0
    fi
    opum_say "Using $opum_name $(cd / && "$opum_bin" --version </dev/null) at $opum_bin" \
      "Its global folder is $opum_root"
    if [ "$opum_have" = "$opum_want" ]; then
      opum_say "Opum Core $opum_want is already installed."
    else
      if [ -n "$opum_have" ]; then
        opum_say "Replacing Opum Core $opum_have with $opum_want ..."
      else
        opum_say "Installing Opum Core $opum_want ..."
      fi
      (cd / && "$opum_bin" "$opum_add" -g --ignore-scripts "@opum-ai/core@$opum_want" </dev/null) || opum_fail
    fi
    # Volta keeps what npm installs elsewhere. An opum of another version is not the one.
    if [ -f "$opum_entry" ]; then
      set -- "$opum_node" "$opum_entry" setup "$@"
    elif [ "$(cd / && opum --version 2>/dev/null </dev/null)" = "$opum_want" ]; then
      set -- opum setup "$@"
    else
      text_missing "$opum_entry" "$opum_tool $opum_add -g --ignore-scripts @opum-ai/core@$opum_want" >&2
      exit 1
    fi
  fi

  # Ctrl-C belongs to setup: the script waits for its last words and its exit code.
  trap ':' INT
  if [ -n "$opum_tty" ]; then
    "$@" </dev/tty
  else
    "$@" </dev/null
  fi
  exit "$?"
}

opum_install "$@"
}
