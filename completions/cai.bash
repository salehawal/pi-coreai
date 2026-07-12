#!/usr/bin/env bash
# Pi CoreAI — bash completion for `cai` CLI
#
# Install:
#   source completions/cai.bash
#   or
#   eval "$(cai completion)"
#   or copy to ~/.local/share/bash-completion/completions/cai

_cai_completions()
{
    local cur prev words cword

    # Use _init_completion if available, otherwise fall back to manual parsing
    if declare -F _init_completion &>/dev/null; then
        _init_completion -s || return
    else
        COMPREPLY=()
        cur="${COMP_WORDS[COMP_CWORD]}"
        prev="${COMP_WORDS[COMP_CWORD-1]}"
        words=("${COMP_WORDS[@]}")
        cword=$COMP_CWORD
    fi

    # ── All top-level commands (including aliases) ──
    local commands="status st goal projects project activities activity sessions session connect model models agents agent a university uni u task compact c approve deny spawn-requests requests pending start stop restart logs log config init completion help"

    # ── Per-command options ──
    local status_opts="--once"
    local goal_opts="--dirname"
    local sessions_opts="--project --id --open"
    local university_opts="--run"
    local compact_opts="--dry-run --older-than"
    local logs_opts="--follow -f"
    local config_sub="set"
    local config_keys="piModel lastTestedModel maxRetriesPerMinute maxActiveSessions pmProjectLimit workspaceDir budgetCapTokens budgetCapCost approvalPolicy reviewStrictness testStrictness retryCapPerTask aseelReferenceUrl"
    local task_sub="submit approve done"
    local connect_opts=""
    local model_opts=""

    # ── Position 1: complete top-level command ──
    if [[ $cword -eq 1 ]]; then
        COMPREPLY=($(compgen -W "${commands}" -- "${cur}"))
        return
    fi

    # ── Position 2+: complete sub-commands / flags ──
    local cmd="${words[1]}"
    case "${cmd}" in
        status|st)
            COMPREPLY=($(compgen -W "${status_opts}" -- "${cur}"))
            ;;
        goal)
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
                COMPREPLY=($(compgen -W "${config_sub}" -- "${cur}"))
            elif [[ $cword -eq 3 && "${words[2]}" == "set" ]]; then
                COMPREPLY=($(compgen -W "${config_keys}" -- "${cur}"))
            fi
            ;;
        task)
            if [[ $cword -eq 2 ]]; then
                COMPREPLY=($(compgen -W "${task_sub}" -- "${cur}"))
            fi
            ;;
        approve|deny)
            # Try to complete with spawn request IDs if daemon is running
            if command -v cai &>/dev/null && [[ -S ~/.pi/extensions/pi-coreai/daemon.sock ]]; then
                local requests
                requests=$(cai spawn-requests 2>/dev/null | grep -oP 'sr-[a-z0-9-]+' | head -5)
                if [[ -n "$requests" ]]; then
                    COMPREPLY=($(compgen -W "${requests}" -- "${cur}"))
                fi
            fi
            ;;
        connect|model|models|projects|project|activities|activity|agents|agent|a|spawn-requests|requests|pending|start|stop|restart|init|completion|help)
            # These commands have no further completions
            COMPREPLY=()
            ;;
        *)
            COMPREPLY=()
            ;;
    esac
}

# Register the completion function for bash
if [[ -n "$BASH_VERSION" ]]; then
    complete -F _cai_completions cai
fi
