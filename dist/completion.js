"use strict";
// Shell completion scripts for the CLI. `npm-script-lens completion <shell>`
// prints a sourceable script for bash / zsh / fish.
Object.defineProperty(exports, "__esModule", { value: true });
exports.FLAGS = exports.COMMANDS = void 0;
exports.completionScript = completionScript;
const COMMANDS = ['audit', 'allow', 'review', 'diff', 'sync', 'sources', 'cooldown', 'publish', 'hooks', 'trust', 'approve', 'manifest', 'doctor', 'init', 'mcp', 'completion'];
exports.COMMANDS = COMMANDS;
const FLAGS = [
    '--path', '--json', '--manager', '--policy', '--write', '--check', '--html', '--sarif',
    '--no-trust', '--no-cache', '--offline', '--deep', '--fail-on-high', '--ci-check', '--sync-check',
    '--diff', '--since', '--output-allowscripts', '--input', '--auto-fix', '--force', '--out', '--help',
    '--fail-on', '--deps', '--require-gate', '--fail-on-downgrade', '--exclude', '--ignore-after',
    '--fail-on-runtime-bootstrap', '--cooldown', '--cooldown-allow', '--cooldown-config',
    '--runtime', '--fail-on-runtime-payload', '--pnpm-permissions',
];
exports.FLAGS = FLAGS;
const bash = () => `# npm-script-lens bash completion. Add to ~/.bashrc:
#   source <(npm-script-lens completion bash)
_npm_script_lens() {
  local cur cmds flags
  cur="\${COMP_WORDS[COMP_CWORD]}"
  cmds="${COMMANDS.join(' ')}"
  flags="${FLAGS.join(' ')}"
  if [ "\$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( \$(compgen -W "\$cmds --help --version" -- "\$cur") )
  else
    COMPREPLY=( \$(compgen -W "\$flags" -- "\$cur") )
  fi
}
complete -F _npm_script_lens npm-script-lens
`;
const zsh = () => `#compdef npm-script-lens
# npm-script-lens zsh completion. Add to your fpath, or:
#   source <(npm-script-lens completion zsh)
_npm_script_lens() {
  local -a cmds flags
  cmds=(${COMMANDS.map((c) => `'${c}'`).join(' ')})
  flags=(${FLAGS.map((f) => `'${f}'`).join(' ')})
  if (( CURRENT == 2 )); then
    compadd -- $cmds --help --version
  else
    compadd -- $flags
  fi
}
compdef _npm_script_lens npm-script-lens
`;
const fish = () => `# npm-script-lens fish completion. Save to:
#   ~/.config/fish/completions/npm-script-lens.fish
complete -c npm-script-lens -f
complete -c npm-script-lens -n __fish_use_subcommand -a "${COMMANDS.join(' ')}"
${FLAGS.filter((f) => f.startsWith('--')).map((f) => `complete -c npm-script-lens -l ${f.slice(2)}`).join('\n')}
`;
const SCRIPTS = { bash, zsh, fish };
function completionScript(shell) {
    const fn = SCRIPTS[shell];
    if (!fn)
        throw new Error(`unsupported shell '${shell}' (expected: ${Object.keys(SCRIPTS).join(', ')})`);
    return fn();
}
