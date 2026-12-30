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
  # `| sh -e`, -u or -C would end the script halfway or keep it from writing its own files.
  set +euC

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
  # $1 the version the registry offers, $2 the oldest version with opum setup.
  text_registry_old() {
    opum_say "npm's registry offers Opum Core $1, and this script needs $2 or newer." \
      'If you use a registry of your own, it may not have the new version yet.'
  }
  # $1 the tool, $2 the version here, $3 the command that updates it.
  text_other_tool() {
    opum_say "Opum Core $2 is here already, installed with $1. Update it with the same tool:" \
      "  $3" 'Then run:' '  opum setup'
  }
  # $1 the command that repairs Core with Bun.
  text_bun_repair() {
    opum_say "Opum Core is installed, but it doesn't start. Repairing with Bun also installs your other global Bun packages again. Changes you made inside them are lost." \
      'To repair it, run this command, and then this script again:' \
      "  $1"
  }
  # $1 the path of the other program.
  text_bun_foreign() {
    opum_say 'Another program named opum is already there:' \
      "  $1" \
      "Opum Core can't be installed beside it with Bun."
  }
  # $1 the path of the other program.
  text_npm_foreign() {
    opum_say 'Another program named opum is already there:' \
      "  $1" \
      'npm would remove it, so nothing was changed.' \
      'Move or rename it, then run this again.'
  }
  text_failed() {
    opum_say "$1 could not install Opum Core. The message above says why." \
      'To try again, run the same command.'
  }
  text_failed_silently() {
    opum_say "$1 could not install Opum Core." 'To try again, run the same command.'
  }
  text_interrupted() {
    opum_say 'The install was stopped. If Opum Core does not start, run the same command again.'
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
  # $1 the command, $2 the command that installs Core again.
  text_no_answer() {
    opum_say 'The command of Opum Core does not answer:' "  $1" 'Install Core again with:' "  $2" \
      'Then run this script again.'
  }
  # $1 what HOME holds.
  text_bad_home() {
    opum_say "HOME must be the full path of your home folder. It is \"$1\"."
  }
  text_other_folder() {
    opum_say 'Run the command again from another folder, for example your home folder.'
  }
  text_gone_folder() {
    opum_say 'The folder you are in no longer exists.'
    text_other_folder
  }
  # $1 npm or Bun, $2 what it answered.
  text_unusable() {
    opum_say "$1 gave an answer this script can't use: \"$2\". Nothing was changed. Check your npm settings, for example the file .npmrc in your home folder."
  }
  text_windows_npm() {
    opum_say 'The npm found here belongs to Windows. Install Node.js inside Linux, then run the same command again. Nothing was changed.'
  }
  text_missing_list() {
    opum_say "opum: $1 needs a list. Run opum setup --help."
  }
  text_unknown_option() {
    opum_say "opum: unknown option \"$1\". Run opum setup --help."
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
    # npm told to say nothing has left no message to point at.
    if [ "$opum_tool" = npm ] && [ "$(cd / && "$opum_bin" config get loglevel </dev/null 2>/dev/null)" = silent ]; then
      text_failed_silently "$opum_name" >&2
    else
      text_failed "$opum_name" >&2
    fi
    exit 1
  }
  # True for a full version such as 1.0.3.
  # Ends the run where npm on WSL is Windows' own: its answers name Windows folders.
  opum_check_windows_npm() {
    if [ "$opum_tool" = npm ] && [ -n "${WSL_DISTRO_NAME-}${WSL_INTEROP-}" ]; then
      case $opum_bin in
        /mnt/*)
          text_windows_npm >&2
          exit 1
          ;;
      esac
    fi
  }
  # Ends the run for an answer the script can't use; shown cut and without control characters.
  opum_unusable() {
    opum_check_windows_npm
    text_unusable "$opum_name" "$(cd / && opum_answer=$1 "$opum_node" -e 'process.stdout.write(process.env.opum_answer.replace(/[\u0000-\u001f\u007f-\u009f]/g,"").slice(0,80))')" >&2
    exit 1
  }
  # Runs a command in the folder $2 with no input, so that it can't read the rest of a piped
  # script; what it says goes to the files answer and errors in $opum_dir. A second process
  # ends it after $1 seconds, since not every system has `timeout`. That process looks once
  # a second and leaves as soon as the command is gone, so no long sleep stays behind.
  opum_within() {
    opum_seconds=$1
    opum_folder=$2
    shift 2
    (cd "$opum_folder" && exec "$@" </dev/null >"$opum_dir/answer" 2>"$opum_dir/errors") &
    opum_pid=$!
    (
      opum_waited=0
      while [ "$opum_waited" -lt "$opum_seconds" ] && kill -0 "$opum_pid"; do
        sleep 1
        opum_waited=$((opum_waited + 1))
      done
      if [ "$opum_waited" -ge "$opum_seconds" ]; then
        # Held still first, so that what it started, such as Node.js behind a launcher,
        # can still be found and ended with it.
        kill -STOP "$opum_pid"
        if command -v pkill; then pkill -9 -P "$opum_pid"; fi
        kill -9 "$opum_pid"
      fi
    ) </dev/null >/dev/null 2>&1 &
    # (Without the redirection, bash says on the screen that the ended process was ended.)
    wait "$opum_pid" 2>/dev/null
  }
  # One question for the newest version.
  opum_view() {
    if [ "$opum_tool" = npm ]; then
      # One quick retry, about 15 seconds in all.
      (cd / && "$opum_bin" view @opum-ai/core version --fetch-retries=1 --fetch-retry-mintimeout=500 \
        --fetch-retry-maxtimeout=500 --fetch-timeout=7000 </dev/null >"$opum_dir/answer" 2>"$opum_dir/errors")
      return
    fi
    # Bun asks a registry only from a folder with a package.json, and has no option for a
    # time limit.
    opum_within 14 "$opum_dir" "$opum_bin" pm view @opum-ai/core version
  }
  # The lines of a file, by the shell alone.
  opum_read() {
    if [ ! -f "$1" ]; then return; fi
    opum_lines=0
    while [ "$opum_lines" -lt 200 ] && { IFS= read -r opum_line || [ -n "$opum_line" ]; }; do
      printf '%s\n' "$opum_line"
      opum_lines=$((opum_lines + 1))
    done <"$1"
  }
  # Sets opum_answer to the version the command $1 answers, or to nothing: no such command,
  # a failure, no answer within 15 seconds or no version.
  opum_ask_version() {
    opum_answer=''
    if [ ! -x "$1" ]; then return; fi
    opum_dir=$(mktemp -d "${TMPDIR:-/tmp}/opum.XXXXXX") || return
    if opum_within 15 / "$1" --version; then opum_answer=$(opum_read "$opum_dir/answer"); fi
    rm -f "$opum_dir/answer" "$opum_dir/errors" && rmdir "$opum_dir" 2>/dev/null
    opum_full_version "$opum_answer" || opum_answer=''
  }
  # Sets opum_help to what `setup --help` of the command $1 says. False when it gave no
  # answer within 15 seconds; a command without setup answers, with an error.
  opum_ask_help() {
    opum_help=''
    opum_dir=$(mktemp -d "${TMPDIR:-/tmp}/opum.XXXXXX") || return 1
    opum_within 15 / "$1" setup --help
    opum_code=$?
    opum_help=$(opum_read "$opum_dir/answer")
    rm -f "$opum_dir/answer" "$opum_dir/errors" && rmdir "$opum_dir" 2>/dev/null
    [ "$opum_code" -le 128 ]
  }
  # True when `setup --help` of the command $1 ends with 0, within 15 seconds:
  # setup starts, its files load, and nothing changes. Healthy means this too.
  opum_ask_setup() {
    if [ ! -x "$1" ]; then return 1; fi
    opum_dir=$(mktemp -d "${TMPDIR:-/tmp}/opum.XXXXXX") || return 1
    opum_within 15 / "$1" setup --help
    opum_code=$?
    rm -f "$opum_dir/answer" "$opum_dir/errors" && rmdir "$opum_dir" 2>/dev/null
    [ "$opum_code" -eq 0 ]
  }
  # The command that installs Core again with the tool that owns it.
  opum_owner_command() {
    case $opum_owner in
      pnpm) opum_command="pnpm add -g @opum-ai/core@$opum_want" ;;
      yarn) opum_command="yarn global add @opum-ai/core@$opum_want" ;;
      volta) opum_command="volta install @opum-ai/core@$opum_want" ;;
      bun) opum_command="bun add -g --force @opum-ai/core@$opum_want" ;;
    esac
  }
  # Ends the run for another tool's opum that doesn't answer.
  opum_silent_owner() {
    opum_lookup
    opum_owner_command
    opum_stop text_no_answer "$opum_other" "$opum_command"
  }
  # Sets opum_command_file to the opum of npm's or Bun's global folder.
  opum_find_command() {
    if [ "$opum_tool" = bun ]; then
      opum_command_file=$(cd / && "$opum_bin" pm bin -g </dev/null 2>/dev/null)
    else
      opum_command_file=$(cd / && "$opum_bin" prefix -g </dev/null) && opum_command_file=$opum_command_file/bin
    fi
    if opum_absolute "$opum_command_file"; then
      opum_command_file=$opum_command_file/opum
    else
      opum_command_file=''
    fi
  }
  # The newest version of Core, with one quick retry.
  opum_lookup() {
    if [ -n "$opum_want" ]; then return; fi
    opum_dir=$(mktemp -d "${TMPDIR:-/tmp}/opum.XXXXXX") || opum_stop text_failed "$opum_name"
    printf '{}\n' >"$opum_dir/package.json" || opum_stop text_failed "$opum_name"
    opum_view
    opum_code=$?
    # npm retries by itself. Bun is asked once more when it failed by itself, which is quick.
    if [ "$opum_tool" = bun ] && [ "$opum_code" -ne 0 ] && [ "$opum_code" -le 128 ]; then
      opum_view
      opum_code=$?
    fi
    # The folder can be cleared away while the question runs.
    [ -f "$opum_dir/answer" ] || opum_stop text_failed_silently "$opum_name"
    opum_want=$(opum_read "$opum_dir/answer")
    opum_errors=$(opum_read "$opum_dir/errors")
    rm -f "$opum_dir/package.json" "$opum_dir/answer" "$opum_dir/errors" && rmdir "$opum_dir" 2>/dev/null
    if [ -n "$opum_errors" ]; then opum_say "$opum_errors" >&2; fi
    if [ "$opum_code" -ne 0 ]; then
      if [ -n "$opum_errors" ]; then opum_stop text_failed "$opum_name"; fi
      opum_stop text_failed_silently "$opum_name"
    fi
    opum_full_version "$opum_want" || opum_unusable "$opum_want"
  }
  # Bun's global packages, by Bun's own order.
  opum_bun_root() {
    if [ -n "${BUN_INSTALL_GLOBAL_DIR-}" ]; then
      opum_root=$BUN_INSTALL_GLOBAL_DIR/node_modules
    elif [ -n "${BUN_INSTALL-}" ]; then
      opum_root=$BUN_INSTALL/install/global/node_modules
    else
      opum_root=${XDG_CACHE_HOME:-$HOME}/.bun/install/global/node_modules
    fi
  }
  # Without a person, only --yes and --dry-run go on.
  opum_need_terminal() {
    if [ -z "$opum_tty$opum_yes$opum_dry" ]; then opum_stop text_no_terminal; fi
  }
  # Digits are listed one by one: a range such as 0-9 follows the locale.
  opum_full_version() {
    case $1 in
      *[!0123456789.]* | .* | *. | *..* | *.*.*.*) return 1 ;;
      *.*.*) return 0 ;;
      *) return 1 ;;
    esac
  }
  # True when the version $1 is older than $2, number by number. Both are full versions.
  opum_version_less() {
    opum_less_one=$1
    opum_less_two=$2
    opum_less_a=${opum_less_one%%.*}
    opum_less_b=${opum_less_two%%.*}
    if [ "$opum_less_a" -lt "$opum_less_b" ]; then return 0; fi
    if [ "$opum_less_a" -gt "$opum_less_b" ]; then return 1; fi
    opum_less_one=${opum_less_one#*.}
    opum_less_two=${opum_less_two#*.}
    opum_less_a=${opum_less_one%%.*}
    opum_less_b=${opum_less_two%%.*}
    if [ "$opum_less_a" -lt "$opum_less_b" ]; then return 0; fi
    if [ "$opum_less_a" -gt "$opum_less_b" ]; then return 1; fi
    opum_less_a=${opum_less_one#*.}
    opum_less_b=${opum_less_two#*.}
    [ "$opum_less_a" -lt "$opum_less_b" ]
  }
  # True when npm can create files in $1, or in the folder that will hold it.
  # Sets opum_dir to $1, or to the nearest folder above it that can be seen to exist.
  opum_nearest() {
    opum_dir=$1
    while [ ! -e "$opum_dir" ]; do
      case $opum_dir in
        */?*) opum_dir=${opum_dir%/*} ;;
        *) opum_dir=/ ;;
      esac
      if [ -z "$opum_dir" ]; then opum_dir=/; fi
    done
  }
  # True when $1, or where it would be made, can be written to.
  opum_writable() {
    opum_nearest "$1"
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
    if [ -d "$opum_dir" ]; then opum_dir=$(cd "$opum_dir" 2>/dev/null && pwd -P); fi
    printf '%s' "${opum_dir%/}$opum_tail"
  }
  # True when $1 is the folder $2 or lies inside it. -ef compares folders, not their
  # spelling, so another letter case on macOS changes nothing.
  opum_inside() {
    if [ -z "$2" ]; then return 0; fi
    opum_above=$1
    while [ -n "$opum_above" ]; do
      # shellcheck disable=SC3013
      if [ "$opum_above" -ef "$2" ]; then return 0; fi
      case $opum_above in
        */*) opum_above=${opum_above%/*} ;;
        *) break ;;
      esac
    done
    # shellcheck disable=SC3013
    [ / -ef "$2" ]
  }
  # The path $1 with its . and .. parts taken out, the way the shell alone can.
  opum_fold() {
    opum_fold_in=$1
    opum_fold_out=''
    while [ -n "$opum_fold_in" ]; do
      case $opum_fold_in in
        */*) opum_fold_piece=${opum_fold_in%%/*}; opum_fold_in=${opum_fold_in#*/} ;;
        *) opum_fold_piece=$opum_fold_in; opum_fold_in='' ;;
      esac
      case $opum_fold_piece in
        '' | .) ;;
        ..) opum_fold_out=${opum_fold_out%/*} ;;
        *) opum_fold_out=$opum_fold_out/$opum_fold_piece ;;
      esac
    done
    printf '%s' "${opum_fold_out:-/}"
  }
  # True when the command at $1 is there and is not this npm's own: a link whose text
  # leads into Core's package folder. A link into Core counts even where its file is gone.
  opum_npm_foreign() {
    if [ ! -L "$1" ] && [ ! -e "$1" ]; then return 1; fi
    if [ ! -L "$1" ]; then return 0; fi
    if command -v readlink >/dev/null 2>&1; then
      opum_link=$(readlink "$1" 2>/dev/null) || opum_link=''
    else
      opum_listing=$(ls -ld "$1" 2>/dev/null) || opum_listing=''
      case $opum_listing in
        *" $1 -> "*) opum_link=${opum_listing##*" $1 -> "} ;;
        *) opum_link='' ;;
      esac
    fi
    case $opum_link in
      '' | *"$opum_newline"*) return 0 ;;
    esac
    case $opum_link in
      /*) opum_target=$opum_link ;;
      *) opum_target=$(opum_real "${1%/*}")/$opum_link ;;
    esac
    opum_target=$(opum_fold "$(opum_real "$opum_target")")
    opum_package=$(opum_fold "$(opum_real "$opum_root/@opum-ai/core")")
    case $opum_target in
      "$opum_package"/*) return 1 ;;
      *) return 0 ;;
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
  # What was typed, without control characters and cut at 40, by the shell alone.
  opum_clean() {
    opum_rest=$1
    opum_shown=''
    while [ -n "$opum_rest" ] && [ "${#opum_shown}" -lt 40 ]; do
      opum_char=${opum_rest%"${opum_rest#?}"}
      opum_next=${opum_rest#?}
      # Every round has to take something away.
      [ "$opum_next" != "$opum_rest" ] || break
      opum_rest=$opum_next
      case $opum_char in
        [[:cntrl:]]) ;;
        *) opum_shown=$opum_shown$opum_char ;;
      esac
    done
    printf '%s' "$opum_shown"
  }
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
  opum_wet=1
  opum_skip=''
  for opum_arg in "$@"; do
    if [ -n "$opum_skip" ]; then
      case $opum_arg in
        '' | --*)
          text_missing_list "$opum_skip" >&2
          exit 2
          ;;
      esac
      opum_skip=''
      continue
    fi
    case $opum_arg in
      --yes) opum_yes=1 ;;
      --dry-run)
        opum_dry=1
        opum_wet=''
        ;;
      --no-agents) ;;
      --products | --skills | --agents) opum_skip=$opum_arg ;;
      --help)
        text_help
        exit 0
        ;;
      *)
        text_unknown_option "$(opum_clean "$opum_arg")" >&2
        exit 2
        ;;
    esac
  done
  if [ -n "$opum_skip" ]; then
    text_missing_list "$opum_skip" >&2
    exit 2
  fi

  # The project folder, by the rule of Core's src/launcher/start-program.ts: none in home,
  # above it or in /; else the nearest folder with .git below home, else this folder.
  # A folder that has been deleted can give an empty, an old or a relative name, and so can
  # one below a folder this user may not search. Only a deleted one is refused: the folder
  # nearest to it that still exists can then be searched. Without a full name, none is used,
  # and Node.js, further down, says which of the two it is.
  opum_start=$(pwd -P 2>/dev/null)
  opum_absolute "$opum_start" || opum_start=${PWD-}
  opum_absolute "$opum_start" || opum_start=''
  if [ -n "$opum_start" ] && [ ! -d "$opum_start" ]; then
    opum_nearest "$opum_start"
    if [ -x "$opum_dir" ]; then opum_stop text_gone_folder; fi
  fi
  opum_home=$(opum_real "${HOME:-/}")
  # Empty stands for /, which a user without an account has, as in a container.
  [ -z "$opum_home" ] || opum_absolute "$opum_home" || opum_stop text_bad_home "$HOME"
  opum_project=''
  if [ "$opum_start" != / ] && ! opum_inside "$opum_home" "$opum_start"; then
    opum_project=$opum_start
    opum_up=$opum_start
    while [ -n "$opum_up" ]; do
      if [ -e "$opum_up/.git" ]; then
        opum_inside "$opum_home" "$opum_up" || opum_project=$opum_up
        break
      fi
      case $opum_up in
        */*) opum_up=${opum_up%/*} ;;
        *) break ;;
      esac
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
        # shellcheck disable=SC3013
        if [ "$opum_at" -ef "$opum_start" ]; then opum_out=1; fi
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

  # The order: OPUM_VERSION, the system, Git, Node.js, npm or Bun, the owner of opum, the
  # project folder, the version lookup, the terminal and the write check, which both need
  # to know what will be installed. The processor is asked of Node.js, so it follows it.
  opum_want=${OPUM_VERSION-}
  if [ -n "$opum_want" ]; then
    if [ "${#opum_want}" -gt 20 ] || ! opum_full_version "$opum_want"; then opum_stop text_bad_version "$opum_want"; fi
    case .$opum_want in
      *.0[0123456789]*) opum_stop text_bad_version "$opum_want" ;;
    esac
    opum_minor=${opum_want#*.}
    opum_patch=${opum_minor#*.}
    opum_minor=${opum_minor%%.*}
    if [ "${opum_want%%.*}" -lt 1 ] ||
      { [ "${opum_want%%.*}" -eq 1 ] && [ "$opum_minor" -eq 0 ] && [ "$opum_patch" -lt 3 ]; }; then
      opum_stop text_bad_version "$opum_want"
    fi
  fi

  # Started in a system folder, such as /usr, the system's own tools are left out too.
  if ! command -v uname >/dev/null && [ -n "$(opum_left_out uname)" ]; then opum_stop text_other_folder; fi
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

  if [ "$opum_distro" = alpine ]; then opum_stop text_alpine; fi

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

  # Node.js: what it is built for first, then its version. It runs in the root folder.
  opum_node=$(command -v node)
  opum_facts=''
  if [ -n "$opum_node" ]; then
    opum_facts=$(cd / && "$opum_node" -p 'var p=process,r=p.report&&p.report.getReport();[p.versions.node,p.arch,r?(r.header.glibcVersionRuntime?"glibc":"musl"):"unknown"].join(" ")' </dev/null)
  fi
  opum_has=${opum_facts%% *}
  if [ -n "$opum_facts" ]; then
    opum_arch=${opum_facts#* }
    opum_arch=${opum_arch%% *}
    case $opum_arch in
      x64 | arm64) ;;
      *) opum_stop text_processor "$opum_arch" ;;
    esac
    if [ "$opum_os" = Linux ] && [ "${opum_facts##* }" = musl ]; then opum_stop text_alpine; fi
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

  # Started without a name for the folder: Node.js is told whether it is gone.
  if [ -z "$opum_start" ]; then
    "$opum_node" -e 'try{process.cwd()}catch(e){if(e.code==="ENOENT")process.exit(3)}' </dev/null 2>/dev/null
    if [ "$?" -eq 3 ]; then opum_stop text_gone_folder; fi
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

  # npm's or Bun's global folder. npm's own Core is no other tool's.
  opum_code=0
  opum_root=''
  if [ "$opum_tool" = npm ]; then
    opum_asked='npm root -g'
    opum_root=$(cd / && "$opum_bin" root -g </dev/null)
    opum_code=$?
  else
    opum_bun_root
  fi

  # Who owns the opum that PATH finds first, unless it is in npm's global folder.
  opum_other=$(command -v opum)
  opum_owner=''
  if [ -n "$opum_other" ]; then
    opum_owner=$(cd / && opum_npm_root=$opum_root "$opum_node" -e 'var fs=require("fs"),e=process.env,a=process.argv[1],r=a,n=e.opum_npm_root,t="";try{r=fs.realpathSync(a);if(fs.statSync(r).size<8192)t=fs.readFileSync(r,"utf8")}catch(x){}
try{n=fs.realpathSync(n)}catch(x){}
var under=d=>Boolean(d)&&(a.startsWith(d+"/")||r.startsWith(d+"/"));
var inside=d=>{try{return r.startsWith(fs.realpathSync(d)+"/")}catch(x){return false}};
var bunBin=under((e.BUN_INSTALL||(e.XDG_CACHE_HOME||e.HOME)+"/.bun")+"/bin")||under(e.BUN_INSTALL_GLOBAL_DIR)||r.includes("/.bun/install/global/");
var bunPkg=(e.BUN_INSTALL_GLOBAL_DIR?e.BUN_INSTALL_GLOBAL_DIR+"/node_modules":(e.BUN_INSTALL||(e.XDG_CACHE_HOME||e.HOME)+"/.bun")+"/install/global/node_modules")+"/@opum-ai/core";
process.stdout.write(n&&r.startsWith(n+"/")?""
:under(e.VOLTA_HOME||e.HOME+"/.volta")||/\/volta-shim$/.test(r)||r.includes("/tools/image/packages/")?"volta"
:under(e.PNPM_HOME)||under(e.HOME+"/Library/pnpm")||under(e.HOME+"/.local/share/pnpm")||/\/\.pnpm\/|\/store\/v\d+\/links\//.test(r+" "+t)?"pnpm"
:under(e.HOME+"/.yarn/bin")||/\/(\.config\/yarn|\.yarn|yarn\/data)\/global\//.test(r)?"yarn"
:bunBin&&inside(bunPkg)?"bun":"")' "$opum_other" </dev/null)
  fi
  # What Bun installed, Bun replaces, so that there is never a second copy.
  if [ "$opum_owner" = bun ]; then
    if [ "$opum_tool" = npm ] && command -v bun >/dev/null; then
      opum_tool=bun
      opum_name=Bun
      opum_bin=$(command -v bun)
      opum_code=0
      opum_bun_root
    fi
    if [ "$opum_tool" = bun ]; then opum_owner=''; fi
  fi
  # An opum in Bun's command folder that is not a link to this Core's entry
  # file is another program: Bun is not chosen because of it, it is never
  # started, and where the script would install with Bun, it stops.
  if [ "$opum_tool" = bun ]; then
    opum_bun_foreign=''
    for opum_bun_candidate in "${BUN_INSTALL:-${XDG_CACHE_HOME:-$HOME}/.bun}/bin" "${BUN_INSTALL_GLOBAL_DIR-}"; do
      [ -n "$opum_bun_candidate" ] || continue
      # shellcheck disable=SC3013
      if [ -e "$opum_bun_candidate/opum" ] && ! [ "$opum_bun_candidate/opum" -ef "$opum_root/@opum-ai/core/bin/opum.cjs" ]; then
        opum_bun_foreign=$opum_bun_candidate/opum
        break
      fi
    done
    if [ -n "$opum_bun_foreign" ]; then opum_stop text_bun_foreign "$opum_bun_foreign"; fi
  fi

  if [ -n "$opum_owner" ]; then
    # Another tool's Core runs setup itself, if it has the command.
    opum_ask_version "$opum_other"
    opum_have=$opum_answer
    if [ -z "$opum_have" ]; then opum_silent_owner; fi
    opum_ask_help "$opum_other" || opum_silent_owner
    case $opum_help in
      'Usage: opum setup'*)
        opum_need_terminal
        opum_say "Opum Core $opum_have is already installed."
        ;;
      *)
        opum_lookup
        opum_owner_command
        if [ "$opum_owner" = bun ]; then opum_command="bun add -g @opum-ai/core@$opum_want"; fi
        opum_stop text_other_tool "$opum_owner" "$opum_have" "$opum_command"
        ;;
    esac
    set -- "$opum_other" setup "$@"
  else
    if [ "$opum_code" -ne 0 ]; then
      opum_check_windows_npm
      opum_stop text_no_folder npm "$opum_asked"
    fi
    opum_absolute "$opum_root" || opum_unusable "$opum_root"
    if [ -n "$opum_project" ] && opum_inside "$(opum_real "$opum_root")" "$opum_project"; then
      opum_stop text_inside_project "$opum_name's" "$opum_root"
    fi
    # Core is there when its package and entry file are and its command answers. Healthy
    # means that setup starts too, so its files load. A stopped install can leave that
    # half done, and the same install brings it back.
    opum_entry=$opum_root/@opum-ai/core/bin/opum.cjs
    opum_have=''
    opum_force=''
    opum_command_file=''
    # npm removes whatever stands at its command path below; stop before it does.
    if [ "$opum_tool" = npm ]; then
      opum_prefix=$(cd / && "$opum_bin" prefix -g </dev/null) || { opum_check_windows_npm; opum_stop text_no_folder npm 'npm prefix -g'; }
      opum_absolute "$opum_prefix" || opum_unusable "$opum_prefix"
      opum_command_file=$opum_prefix/bin/opum
      if opum_npm_foreign "$opum_command_file"; then
        text_npm_foreign "$opum_command_file" >&2
        exit 1
      fi
    fi
    if [ -f "$opum_root/@opum-ai/core/package.json" ]; then
      if [ -f "$opum_entry" ]; then
        opum_find_command
        opum_ask_version "$opum_command_file"
        # Core has setup since 1.0.3; an older one is healthy when it says its version.
        if [ -n "$opum_answer" ] && { opum_version_less "$opum_answer" 1.0.3 || opum_ask_setup "$opum_command_file"; }; then
          opum_have=$opum_answer
        fi
      fi
      # Bun only brings a missing file back when told to.
      if [ -z "$opum_have" ] && [ "$opum_tool" = bun ]; then opum_force=1; fi
    fi
    # A dry run without Core prints only what the script would run.
    if [ -n "$opum_have$opum_wet" ]; then
      opum_say "Using $opum_name $(cd / && "$opum_bin" --version </dev/null) at $opum_bin" \
        "Its global folder is $opum_root"
    fi
    opum_lookup
    # The registry's answer below the oldest Core with setup only stands when the
    # installed, healthy Core has setup itself: there is nothing to start otherwise.
    if opum_version_less "$opum_want" 1.0.3 && { [ -z "$opum_have" ] || opum_version_less "$opum_have" 1.0.3; }; then
      opum_stop text_registry_old "$opum_want" 1.0.3
    fi
    # An installed, healthy Core that is at least the wanted one stays, as the same does.
    opum_keep=''
    if [ -n "$opum_have" ] && ! opum_version_less "$opum_have" "$opum_want"; then opum_keep=1; fi
    # Core is there but doesn't start: a repair with Bun also installs every
    # other global Bun package again. The person runs the command.
    if [ -z "$opum_keep" ] && [ "$opum_tool" = bun ] && [ -n "$opum_force" ]; then
      opum_stop text_bun_repair "bun add -g --force --ignore-scripts @opum-ai/core@$opum_want"
    fi
    if [ -z "$opum_keep" ] && [ "$opum_tool" = npm ]; then
      opum_prefix=$(cd / && "$opum_bin" prefix -g </dev/null) || opum_stop text_no_folder npm 'npm prefix -g'
      opum_absolute "$opum_prefix" || opum_unusable "$opum_prefix"
      if ! opum_writable "$opum_root" || ! opum_writable "$opum_prefix/bin"; then
        opum_stop text_not_writable "$opum_root"
      fi
    fi
    opum_add=install
    opum_flags=''
    if [ "$opum_tool" = npm ]; then opum_flags='--no-force '; fi
    if [ "$opum_tool" = bun ]; then opum_add=add; fi
    if [ -n "$opum_keep" ] || [ -z "$opum_dry" ]; then opum_need_terminal; fi
    if [ -n "$opum_keep" ]; then
      opum_say "Opum Core $opum_have is already installed."
    elif [ -n "$opum_dry" ]; then
      text_dry_run "$opum_tool $opum_add -g $opum_flags--ignore-scripts @opum-ai/core@$opum_want"
      exit 0
    else
      if [ -n "$opum_have" ]; then
        opum_say "Replacing Opum Core $opum_have with $opum_want ..."
      else
        opum_say "Installing Opum Core $opum_want ..."
      fi
      # Ctrl-C reaches npm by itself; the script waits for it and then says what helps.
      opum_stopped=''
      opum_code=0
      trap 'opum_stopped=1' INT
      # npm gives up after two minutes of silence and one retry, and then undoes its work.
      if [ "$opum_tool" = npm ]; then
        # npm never installs with force, whatever its settings say: a foreign command
        # in the folder stays byte for byte.
        (cd / && npm_config_force=false "$opum_bin" install -g --no-force --ignore-scripts --fetch-timeout=120000 --fetch-retries=1 "@opum-ai/core@$opum_want" </dev/null) || opum_code=$?
      else
        (cd / && "$opum_bin" add -g --ignore-scripts "@opum-ai/core@$opum_want" </dev/null) || opum_code=$?
      fi
      trap - INT
      if [ -n "$opum_stopped" ]; then
        text_interrupted >&2
        exit 130
      fi
      if [ "$opum_code" -ne 0 ]; then opum_fail; fi
    fi
    # npm or Bun reporting success is not enough: the command has to answer, and setup
    # has to start. Volta keeps what npm installs elsewhere, in its own folder.
    if [ -n "$opum_keep" ]; then
      set -- "$opum_node" "$opum_entry" setup "$@"
    else
      opum_find_command
      opum_ask_version "$opum_command_file"
      if [ "$opum_answer" = "$opum_want" ] && [ -f "$opum_entry" ] && opum_ask_setup "$opum_command_file"; then
        set -- "$opum_node" "$opum_entry" setup "$@"
      else
        opum_volta=${VOLTA_HOME:-${HOME-}/.volta}/bin/opum
        opum_ask_version "$opum_volta"
        if [ "$opum_answer" = "$opum_want" ]; then
          set -- "$opum_volta" setup "$@"
        else
          if [ "$opum_tool" = bun ]; then opum_force=1; fi
          opum_again="$opum_tool $opum_add -g $opum_flags${opum_force:+--force }--ignore-scripts @opum-ai/core@$opum_want"
          if [ ! -f "$opum_entry" ]; then
            text_missing "$opum_entry" "$opum_again" >&2
          elif [ -n "$opum_command_file" ] && [ ! -e "$opum_command_file" ]; then
            text_missing "$opum_command_file" "$opum_again" >&2
          else
            text_no_answer "${opum_command_file:-opum}" "$opum_again" >&2
          fi
          exit 1
        fi
      fi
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
