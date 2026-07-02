#!/usr/bin/env bash
# Pi CoreAI — bash completion for `cai` CLI
#
# Install:
#   source completions/cai.bash
#   or
#   eval "$(cai completion)"
#   or copy to /etc/bash_completion.d/cai

_cai_completions()
{
    local cur prev words cword
    _init_completion -s || return

    # List of all cai commands
    local commands="status goal projects activities sessions agents university compact task approve deny spawn-requests start stop restart logs config init help"

    # List of flags for each command
    local status_opts="--once -1"
    local goal_opts="--dirname -h --help"
    local sessions_opts="--project --id --open"
    local university_opts="--run"
    local compact_opts="--dry-run --older-than"
    local logs_opts="--follow -f"
    local config_opts="set"
    local config_keys="budgetCapTokens budgetCapCost approvalPolicy reviewStrictness testStrictness retryCapPerTask aseelReferenceUrl maxActiveSessions workspaceDir"
    local task_opts="submit"
    local approve_opts=""
    local deny_opts=""
    local help_opts=""

    # If no command yet, complete with command names
    if [[ $cword -eq 1 ]]; then
        COMPREPLY=($(compgen -W "${commands}" -- "${cur}"))
        return
    fi

    # Complete options based on the current command
    case "${words[1]}" in
        status|st)
            COMPREPLY=($(compgen -W "${status_opts}" -- "${cur}"))
            ;;
        goal)
            # No completion for goal text, but show hint
            COMPREPLY=($(compgen -W "${goal_opts}" -- "${cur}"))
            ;;
        sessions|session)
            COMPREPLY=($(compgen -W "${sessions_opts}" -- "${cur}"))
            ;;
        university|uni|u)
            COMPREPLY=($(compgen -W "${university_opts}" -- "${cur}"))
            ;;
        compact|c)
            COMPREPLY=($(compgen -W "${compact_opts}" -- "${cur}"))
            ;;
        logs|log)
            COMPREPLY=($(compgen -W "${logs_opts}" -- "${cur}"))
            ;;
        config)
            if [[ $cword -eq 2 ]]; then
                COMPREPLY=($(compgen -W "${config_opts}" -- "${cur}"))
            elif [[ $cword -eq 3 && "${words[2]}" == "set" ]]; then
                COMPREPLY=($(compgen -W "${config_keys}" -- "${cur}"))
            fi
            ;;
        approve|deny)
            # Complete with spawn request IDs if available
            if command -v cai &>/dev/null && [[ -S ~/.pi/extensions/pi-coreai/daemon.sock ]]; then
                local requests=$(cai spawn-requests 2>/dev/null | grep -oP 'sr-[a-z0-9-]+' | head -5)
                COMPREPLY=($(compgen -W "${requests}" -- "${cur}"))
            fi
            ;;
        task)
            if [[ $cword -eq 2 ]]; then
                COMPREPLY=($(compgen -W "${task_opts}" -- "${cur}"))
            fi
            ;;
        *)
            # For commands that don't need flag completion
            COMPREPLY=()
            ;;
    esac
}

# Register the completion function
if [[ -n "$BASH_VERSION" ]]; then
    complete -F _cai_completions cai
fi
