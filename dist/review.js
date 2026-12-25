"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.isCovered = void 0;
exports.classifyDryRun = classifyDryRun;
exports.parseDryRun = parseDryRun;
exports.npmDryRunPending = npmDryRunPending;
exports.npmMajorVersion = npmMajorVersion;
exports.npmFullVersion = npmFullVersion;
// `review`: the missing half of npm v12's approval flow. npm's own pending
// list (`npm approve-scripts --allow-scripts-pending`, or `unreviewedScripts`
// in `npm install --dry-run --json`) shows script COMMANDS ("node
// install/check") but never the content of the files those commands run
// (github.com/orgs/community/discussions/198547). This module detects the
// pending set; cli.js renders the content plus the scan verdict.
const node_child_process_1 = require("node:child_process");
const npm_contract_1 = require("./npm-contract");
function classifyDryRun(text) {
    let i = text.indexOf('{');
    let sawJson = false;
    while (i !== -1) {
        let j;
        try {
            j = JSON.parse(text.slice(i));
        }
        catch {
            i = text.indexOf('{', i + 1);
            continue;
        }
        sawJson = true;
        if (j && typeof j === 'object' && !Array.isArray(j)) {
            const rec = j;
            if (Array.isArray(rec[npm_contract_1.UNREVIEWED_KEY])) {
                const pending = rec[npm_contract_1.UNREVIEWED_KEY]
                    .filter((u) => Boolean(u && typeof u === 'object' && u.name && u.version))
                    .map((u) => ({
                    name: u.name,
                    version: u.version,
                    scripts: u.scripts || {},
                }));
                return { kind: pending.length ? 'pending' : 'empty', pending };
            }
            if (npm_contract_1.UNREVIEWED_KEY in rec)
                return { kind: 'unrecognized', pending: null }; // key exists, wrong type
            if (rec.error)
                return { kind: 'error', pending: null };
            if (npm_contract_1.SUMMARY_KEYS.some((k) => typeof rec[k] === 'number'))
                return { kind: 'empty', pending: [] };
            return { kind: 'unrecognized', pending: null }; // valid JSON, unfamiliar
        }
        return { kind: 'unrecognized', pending: null };
    }
    return { kind: sawJson ? 'unrecognized' : 'error', pending: null };
}
// Back-compatible thin wrapper: the pending array for a recognized answer
// (possibly empty), null for error/unrecognized.
function parseDryRun(text) {
    const { kind, pending } = classifyDryRun(text);
    return kind === 'pending' || kind === 'empty' ? pending : null;
}
// Bare command name + shell:true is the only spawn form that resolves npm's
// .cmd shim on Windows. Never rejects: null on spawn failure.
function runCmd(cmd, cwd, timeoutMs) {
    return new Promise((resolve) => {
        let child;
        try {
            child = (0, node_child_process_1.spawn)(cmd, [], { cwd, shell: true, timeout: timeoutMs });
        }
        catch {
            return resolve(null);
        }
        let out = '';
        child.stdout.on('data', (d) => { out += d; });
        child.on('error', () => resolve(null));
        child.on('exit', (code) => resolve({ code, out }));
    });
}
// The local npm's full version ("11.16.1"), or null when it cannot be
// determined. NPM_SCRIPT_LENS_NPM overrides the command (tests, alternate
// npms). The allow-git/allow-remote support checks need minor precision
// (introduced in 11.10.0 / 11.15.0), which the major alone can't answer.
async function npmFullVersion(cwd) {
    const npmCmd = process.env.NPM_SCRIPT_LENS_NPM || 'npm';
    const ver = await runCmd(`${npmCmd} --version`, cwd, 30000);
    const m = ver && ver.out.match(/(\d+\.\d+\.\d+)/);
    return m ? m[1] : null;
}
// The local npm's major version, or null when it cannot be determined.
async function npmMajorVersion(cwd) {
    const full = await npmFullVersion(cwd);
    return full ? parseInt(full.split('.')[0], 10) : null;
}
// Ask the project's npm what is pending. Resolves:
//   { pending }             when npm is v12+ and the shape was recognized
//                           (pending may be empty, a definitive "nothing
//                           pending")
//   { unrecognized, npmMajor } when npm is v12+ but its output shape drifted
//                           from what we parse, the caller warns and falls
//                           back instead of silently trusting an empty answer
//   null                    when npm < 12 (dry-run skipped, its output would
//                           be meaningless) or spawn failure/timeout/error
async function npmDryRunPending(cwd, { timeoutMs = 180000 } = {}) {
    const major = await npmMajorVersion(cwd);
    if (major === null || major < npm_contract_1.MIN_ALLOWSCRIPTS_NPM)
        return null;
    const npmCmd = process.env.NPM_SCRIPT_LENS_NPM || 'npm';
    const res = await runCmd(`${npmCmd} ${npm_contract_1.DRY_RUN_ARGS.join(' ')}`, cwd, timeoutMs);
    if (!res)
        return null;
    const { kind, pending } = classifyDryRun(res.out);
    if (kind === 'pending' || kind === 'empty')
        return { pending };
    if (kind === 'unrecognized')
        return { unrecognized: true, npmMajor: major };
    return null;
}
// npm v12 counts either allowScripts key form as a decision, bare name or
// name@version, true or false (verified against npm 12.0.1).
const isCovered = (allow, name, version) => name in allow || `${name}@${version}` in allow;
exports.isCovered = isCovered;
