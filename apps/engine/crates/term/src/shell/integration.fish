# Run after the user's configuration, through --init-command.
set -g _elevenex_token $ELEVENEX_TERMINAL_TOKEN
set -l _elevenex_cwd $ELEVENEX_TERMINAL_CWD
set -e ELEVENEX_TERMINAL_TOKEN
set -e ELEVENEX_TERMINAL_CWD
builtin cd -- "$_elevenex_cwd"
if test "$ELEVENEX_TERMINAL_SHELL_INTEGRATION" = 0
    builtin printf '\e]133;X;%s\a' $_elevenex_token
else
    function _elevenex_escape
        if test (string length -- "$argv[1]") -gt $argv[2]
            return
        end
        string replace -a '\\' '\\\\' -- "$argv[1]" | string replace -a ';' '\\x3b' | string replace -a \t '\\x09' | string join '\\x0a'
    end
    function _elevenex_start --on-event fish_preexec
        set -g _elevenex_running 1
        builtin printf '\e]133;E;%s;%s\a\e]133;C;%s\a' $_elevenex_token (_elevenex_escape "$argv[1]" 4096 | string collect --allow-empty) $_elevenex_token
    end
    function _elevenex_done --on-event fish_postexec
        set -l result $status
        set -e _elevenex_running
        builtin printf '\e]133;D;%s;%s\a' $_elevenex_token $result
        return $result
    end
    function _elevenex_cancel --on-event fish_cancel
        if set -q _elevenex_running
            set -e _elevenex_running
            builtin printf '\e]133;D;%s;130\a' $_elevenex_token
        end
    end
    function _elevenex_prompt --on-event fish_prompt
        set -l result $status
        builtin printf '\e]133;P;%s;%s\a' $_elevenex_token (_elevenex_escape "$PWD" 8192 | string collect --allow-empty)
        return $result
    end
    # The event comes before the prompt is drawn. The mark belongs behind it.
    if functions --copy fish_prompt _elevenex_user_prompt
        function fish_prompt
            _elevenex_user_prompt
            set -l result $status
            builtin printf '\e]133;B;%s\a' $_elevenex_token
            return $result
        end
    end
end
