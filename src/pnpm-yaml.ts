// Dependency-free pnpm-workspace.yaml parser and comment/EOL-preserving writer
// shared between the CLI (src/pm-contract.js) and the VS Code extension
// (editors/vscode/src/pnpm-yaml.js, verified byte-identical by parity.test.js).
import * as fs from 'node:fs';
import * as path from 'node:path';

interface YamlSpan {
  start: number;
  end: number;
}

interface YamlBlock {
  key: string;
  lines: string[];
}

interface YamlWriteResult {
  file: string;
  note: string;
  changed?: boolean;
}

interface YamlKeyValue {
  indent: string;
  tabIndent?: boolean;
  blank?: boolean;
  commentOnly?: boolean;
  seqItem?: boolean;
  malformed?: string;
  unsupported?: string;
  notMapping?: boolean;
  raw?: string;
  rawKey?: string;
  key?: string;
  rest?: string;
  comment?: string;
  colonPrefix?: string;
}

interface YamlMapping {
  indent: string;
  rawKey: string;
  key: string;
  rest: string;
  comment: string;
  colonPrefix: string;
}

interface FlowEntry {
  key: string;
  rawKey: string;
  rawValue: string;
}

interface YamlSectionSpan extends YamlSpan {
  headParsed: YamlMapping;
}

interface ParsedAllowBuildsText {
  entries: Record<string, boolean>;
  lineByName: Record<string, number>;
  span: YamlSpan | null;
  parts: string[];
}

type ReadAllowBuildsResult =
  | { file?: undefined; entries?: undefined; start?: undefined; end?: undefined; lines?: undefined }
  | { file: string; entries: Record<string, boolean>; start: number; end: number; lines: string[] };

interface PackagePropertiesResult {
  propIndent: string | null;
  build: boolean | undefined;
  buildOffset: number;
  buildPrefix: string;
  buildComment: string;
  hasOtherKeys: boolean;
}

interface YamlGapItem {
  kind: 'gap';
  lines: string[];
}

interface YamlFlowPkgEntry {
  kind: 'pkg';
  name: string;
  lines: string[];
  pkgIndent: string;
  line: number;
  buildLine: number;
  flowInline: true;
  flowEntries: FlowEntry[];
  colonPrefix: string;
  inlineComment: string;
  build: boolean | undefined;
  hasOtherKeys: boolean;
}

interface YamlBlockPkgEntry {
  kind: 'pkg';
  name: string;
  lines: string[];
  pkgIndent: string;
  propIndent: string | null;
  line: number;
  buildLine: number;
  flowInline: false;
  build: boolean | undefined;
  buildOffset: number;
  buildPrefix: string;
  buildComment: string;
  hasOtherKeys: boolean;
}

type YamlPkgEntry = YamlFlowPkgEntry | YamlBlockPkgEntry;
type YamlEntryItem = YamlGapItem | YamlPkgEntry;

interface GroupedTopKey {
  key: string;
  rest: string;
  start: number;
  end: number;
  line: number;
}

interface GroupedPermissionsInfo {
  baseIndentLen: number;
  unusedNode: GroupedTopKey | undefined;
  rulesNode: GroupedTopKey | undefined;
}

type YamlGroupedMeta =
  | { hasRules: true; rulesLine: number; isEmptyRulesFlow: boolean }
  | { hasRules: false; baseIndent: string };

interface ParsedPermissions {
  file: string;
  exists: boolean;
  hasPermissions: boolean;
  grouped: boolean;
  groupedMeta?: YamlGroupedMeta | null;
  isEmptyFlow?: boolean;
  span?: YamlSectionSpan;
  containerStart?: number;
  containerEnd?: number;
  entries: Map<string, YamlPkgEntry>;
  buildEntries: Record<string, boolean>;
  items: YamlEntryItem[];
  pkgIndent: string;
  propIndent: string;
  parts: string[];
  eol: string;
  text: string;
}

interface PnpmWorkspaceInspection {
  file: string;
  exists: boolean;
  hasPermissions: boolean;
  allowBuilds: Record<string, boolean>;
  allowBuildLines?: Record<string, number>;
  permissions: ParsedPermissions;
  effective: Record<string, boolean>;
  shadowed: string[];
}

interface PnpmDecisionItem {
  name: string;
  allow: boolean;
}

interface PnpmWriteOpts {
  file?: string;
  exists?: boolean;
  pnpmPermissions?: boolean;
  permissions?: boolean;
}

interface PnpmWriteResult {
  file: string;
  note?: string;
  targetKey?: 'permissions' | 'allowBuilds';
  changed?: boolean;
  cleanedAllowBuilds?: string[];
  prunedWithSkills?: string[];
}

interface PnpmEditDecisionsResult {
  text: string;
  targetKey: 'permissions' | 'allowBuilds';
  changed: boolean;
  cleanedAllowBuilds: string[];
  hasPermissions: boolean;
}

const yamlKey = (k: string): string => (/^[A-Za-z0-9._-]+$/.test(k) ? k : JSON.stringify(k));
const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const yamlParts = (text: string): string[] => (text.length > 0 ? text.split(/(?<=\n)/) : []);
const yamlBody = (part: string): string => part.replace(/\r?\n$/, '');
const eolOf = (part: string): string => (part.match(/\r?\n$/) || [''])[0];
const dominantEol = (text: string): string => (text.includes('\r\n') ? '\r\n' : '\n');

// [start, end) of `key`'s block: the key line, then every indented line under
// it. A blank line ends the block, matching how the allowBuilds reader has
// always drawn it.
function yamlBlockSpan(parts: string[], key: string): YamlSpan | null {
  const head = new RegExp(`^${esc(key)}\\s*:`);
  const start = parts.findIndex((p) => head.test(yamlBody(p)));
  if (start === -1) return null;
  let end = start + 1;
  while (end < parts.length && /^\s+\S/.test(yamlBody(parts[end]))) end++;
  return { start, end };
}

// Walk characters outside YAML single/double quotes (handling `''` and `\"`).
// `onChar(ch, i)` stops scanning when returning a truthy value; returns final quote state.
function walkYamlUnquoted(
  str: string,
  onChar: (ch: string, i: number) => boolean,
): { stopped: boolean; inSingle: boolean; inDouble: boolean } {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inSingle) {
      if (ch === "'") {
        if (str[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (onChar(ch, i)) return { stopped: true, inSingle, inDouble };
  }
  return { stopped: false, inSingle, inDouble };
}

// Scan outside single/double quotes for an inline `# comment` preceded by
// start-of-string or whitespace. Returns `{ value, comment }`.
function stripYamlComment(str: string): { value: string; comment: string } {
  let hit = -1;
  walkYamlUnquoted(str, (ch, i) => {
    if (ch === '#' && (i === 0 || str[i - 1] === ' ' || str[i - 1] === '\t')) { hit = i; return true; }
    return false;
  });
  if (hit === -1) return { value: str, comment: '' };
  let ws = hit;
  while (ws > 0 && (str[ws - 1] === ' ' || str[ws - 1] === '\t')) ws--;
  return { value: str.slice(0, ws), comment: str.slice(ws) };
}

// blocks: [{ key, lines }], lines[0] being the `key:` line itself. Returns the
// new text plus which keys were replaced and which had to be appended.
function mergeYamlBlocks(
  text: string,
  blocks: YamlBlock[],
): { text: string; appended: string[]; replaced: string[] } {
  const eol = dominantEol(text);
  const parts = yamlParts(text);
  const appended: string[] = [];
  const replaced: string[] = [];
  for (const { key, lines } of blocks) {
    const span = yamlBlockSpan(parts, key);
    // A one-line key replacing a one-line key keeps its trailing comment: that
    // comment may be the only record of why the value is what it is. A block
    // replacing a block has no single line to carry one.
    const kept = span && lines.length === 1 && span.end - span.start === 1
      ? stripYamlComment(yamlBody(parts[span.start])).comment
      : '';
    const body = [...lines];
    body[body.length - 1] += kept;
    const rendered = body.map((l) => l + eol);
    if (span) {
      // Keep the replaced block's last line EOL so a file without trailing
      // newline does not silently gain one.
      rendered[rendered.length - 1] = body[body.length - 1] + eolOf(parts[span.end - 1]);
      parts.splice(span.start, span.end - span.start, ...rendered);
      replaced.push(key);
    } else {
      if (parts.length > 0 && !eolOf(parts[parts.length - 1])) parts[parts.length - 1] += eol;
      parts.push(...rendered);
      appended.push(key);
    }
  }
  return { text: parts.join(''), appended, replaced };
}

// Merge blocks into <dir>/<name>, creating the file when it does not exist.
function writeYamlFile(dir: string, name: string, blocks: YamlBlock[]): YamlWriteResult {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, `${blocks.flatMap((b) => b.lines).join('\n')}\n`);
    return { file, note: `created ${name} with ${blocks.map((b) => b.key).join(' and ')}` };
  }
  const before = fs.readFileSync(file, 'utf8');
  const { text, appended, replaced } = mergeYamlBlocks(before, blocks);
  if (text !== before) fs.writeFileSync(file, text);
  const note = replaced.length > 0
    ? `merged into the existing ${replaced.join(' and ')} block in ${name}`
    : `appended ${appended.map((k) => `an ${k}`).join(' and ')} block to ${name}`;
  return { file, note, changed: text !== before };
}

// Parse one YAML line (without EOL) into indentation, unquoted/quoted key,
// inline value, and trailing comment. Handles `'@scope/pkg':`, `"pkg@1.2.3":`,
// `crate:name:`, and `#` inside quoted git URLs.
function splitYamlKeyValue(body: string): YamlKeyValue {
  let pos = 0;
  while (pos < body.length && body[pos] === ' ') pos++;
  if (pos < body.length && body[pos] === '\t') return { tabIndent: true, indent: body.slice(0, pos) };
  const indent = body.slice(0, pos);
  if (pos >= body.length) return { blank: true, indent };
  if (body[pos] === '#') return { commentOnly: true, indent };
  if (body[pos] === '-' && (pos + 1 === body.length || body[pos + 1] === ' ' || body[pos + 1] === '\t')) {
    return { seqItem: true, indent, rest: stripYamlComment(body.slice(pos + 1)).value.trim() };
  }
  let rawKey: string, key: string, afterKey: number;
  if (body[pos] === '"') {
    let end = pos + 1;
    while (end < body.length) {
      if (body[end] === '\\') { end += 2; continue; }
      if (body[end] === '"') break;
      end++;
    }
    if (end >= body.length) return { malformed: 'unterminated double-quoted key', indent };
    rawKey = body.slice(pos, end + 1);
    try { key = JSON.parse(rawKey) as string; } catch { return { malformed: 'invalid double-quoted key', indent }; }
    afterKey = end + 1;
  } else if (body[pos] === "'") {
    let end = pos + 1;
    while (end < body.length) {
      if (body[end] === "'") {
        if (body[end + 1] === "'") { end += 2; continue; }
        break;
      }
      end++;
    }
    if (end >= body.length) return { malformed: 'unterminated single-quoted key', indent };
    rawKey = body.slice(pos, end + 1);
    key = rawKey.slice(1, -1).replace(/''/g, "'");
    afterKey = end + 1;
  } else {
    if (body[pos] === '&' || body[pos] === '*' || body[pos] === '{' || body[pos] === '[' || body[pos] === '!') {
      return { unsupported: body.slice(pos).trim(), indent };
    }
    let end = pos;
    while (end < body.length) {
      if (body[end] === ':' && (end + 1 === body.length || body[end + 1] === ' ' || body[end + 1] === '\t')) break;
      end++;
    }
    if (end >= body.length) return { notMapping: true, indent, raw: body.slice(pos) };
    rawKey = body.slice(pos, end).trimEnd();
    if (!rawKey) return { malformed: 'empty mapping key', indent };
    key = rawKey;
    afterKey = end;
  }
  while (afterKey < body.length && (body[afterKey] === ' ' || body[afterKey] === '\t')) afterKey++;
  if (body[afterKey] !== ':') return { notMapping: true, indent, raw: body.slice(pos) };
  const afterColon = body.slice(afterKey + 1);
  const { value, comment } = stripYamlComment(afterColon);
  return { indent, rawKey, key, rest: value.trim(), comment, colonPrefix: body.slice(0, afterKey + 1) };
}

function isYamlMapping(kv: YamlKeyValue): kv is YamlMapping {
  return !kv.tabIndent && !kv.blank && !kv.commentOnly && !kv.seqItem
    && !kv.malformed && !kv.unsupported && !kv.notMapping
    && kv.key !== undefined && kv.rawKey !== undefined && kv.rest !== undefined
    && kv.comment !== undefined && kv.colonPrefix !== undefined;
}

const hasUnsupportedYamlToken = (val: string): boolean => val.startsWith('&') || val.startsWith('*') || val.startsWith('!');

// Track `[`/`{` vs `}`/`]` depth outside single/double quotes on one line.
function scanFlowDepth(str: string, depth = 0): { depth: number; invalid: boolean } {
  const { stopped, inSingle, inDouble } = walkYamlUnquoted(str, (ch) => {
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth < 0) return true;
    }
    return false;
  });
  return { depth, invalid: stopped || inSingle || inDouble };
}

// Parse a single-line flow mapping `{ build: true, skills: [guide] }` into
// `[{ key, rawKey, rawValue }]`, rejecting anchors, aliases, merge keys,
// duplicates, and unclosed brackets.
function parseInlineFlowMap(raw: string, file: string, lineNo: number, pkgName: string): FlowEntry[] {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  const res = walkYamlUnquoted(inner, (ch, i) => {
    if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') { depth--; return depth < 0; }
    else if (ch === ',' && depth === 0) { items.push(inner.slice(start, i)); start = i + 1; }
    return false;
  });
  if (res.stopped || depth !== 0 || res.inSingle || res.inDouble) {
    throw new Error(`${file}:${lineNo}: malformed flow mapping for '${pkgName}' in permissions`);
  }
  items.push(inner.slice(start));
  if (items.length > 1 && items[items.length - 1].trim() === '') items.pop();
  const seen = new Set<string>();
  const entries: FlowEntry[] = [];
  for (const rawItem of items) {
    const item = rawItem.trim();
    if (!item) throw new Error(`${file}:${lineNo}: empty entry in flow mapping for '${pkgName}' in permissions`);
    const kv = splitYamlKeyValue(item);
    if (!isYamlMapping(kv) || kv.key === '<<' || !kv.rest || hasUnsupportedYamlToken(kv.rest)) {
      throw new Error(`${file}:${lineNo}: unsupported entry inside flow mapping for '${pkgName}' in permissions`);
    }
    if (seen.has(kv.key)) throw new Error(`${file}:${lineNo}: duplicate '${kv.key}' key for '${pkgName}' in permissions`);
    seen.add(kv.key);
    entries.push({ key: kv.key, rawKey: kv.rawKey, rawValue: kv.rest });
  }
  return entries;
}

// Top-level YAML section span matching unquoted or quoted `key:`, spanning
// past inner blank lines and comments until the next column-0 non-comment key.
// Trailing blanks and column-0 comments before the next section stay outside.
function yamlSectionSpan(parts: string[], key: string, file: string): YamlSectionSpan | null {
  let start = -1;
  let headParsed: YamlMapping | null = null;
  for (let i = 0; i < parts.length; i++) {
    const body = yamlBody(parts[i]);
    if (body.length === 0 || body[0] === ' ' || body[0] === '\t' || body[0] === '#') continue;
    const kv = splitYamlKeyValue(body);
    if (isYamlMapping(kv) && kv.key === key) {
      if (start !== -1) throw new Error(`${file}:${i + 1}: duplicate top-level '${key}' block is unsupported`);
      start = i;
      headParsed = kv;
    }
  }
  if (start === -1 || !headParsed) return null;
  let end = start + 1;
  for (let i = start + 1; i < parts.length; i++) {
    const body = yamlBody(parts[i]);
    if (body.trim() === '' || body.trimStart().startsWith('#')) continue;
    if (body[0] === ' ' || body[0] === '\t') { end = i + 1; continue; }
    break;
  }
  return { start, end, headParsed };
}

function parseAllowBuildsText(text: string): ParsedAllowBuildsText {
  const parts = yamlParts(text || '');
  const entries: Record<string, boolean> = {};
  const lineByName: Record<string, number> = {};
  const span = yamlBlockSpan(parts, 'allowBuilds');
  if (!span) return { entries, lineByName, span: null, parts };
  for (let i = span.start + 1; i < span.end; i++) {
    const kv = splitYamlKeyValue(yamlBody(parts[i]));
    if (isYamlMapping(kv) && (kv.rest === 'true' || kv.rest === 'false')) {
      entries[kv.key] = kv.rest === 'true';
      lineByName[kv.key] = i;
    }
  }
  return { entries, lineByName, span, parts };
}

function readAllowBuilds(dir: string): ReadAllowBuildsResult {
  const file = path.join(dir, 'pnpm-workspace.yaml');
  if (!fs.existsSync(file)) return {};
  const parsed = parseAllowBuildsText(fs.readFileSync(file, 'utf8'));
  if (!parsed.span) return {};
  return { file, entries: parsed.entries, start: parsed.span.start, end: parsed.span.end, lines: parsed.parts.map(yamlBody) };
}

// Parse properties inside one block-style package entry (`parts[startIdx..endIdx)`).
function parsePackageProperties(
  parts: string[],
  startIdx: number,
  endIdx: number,
  pkgIndentLen: number,
  pkgName: string,
  file: string,
): PackagePropertiesResult {
  let propIndent: string | null = null;
  let build: boolean | undefined = undefined;
  let buildOffset = -1;
  let buildPrefix = '';
  let buildComment = '';
  let hasOtherKeys = false;
  let flowDepth = 0;
  let lastCanTakeZeroIndentSeq = false;
  let inBuild = false;

  for (let i = startIdx; i < endIdx; i++) {
    const body = yamlBody(parts[i]);
    const kv = splitYamlKeyValue(body);
    if (kv.tabIndent) throw new Error(`${file}:${i + 1}: tab indentation is unsupported in permissions`);
    if (kv.blank || kv.commentOnly) continue;
    const indentLen = kv.indent.length;
    if (indentLen <= pkgIndentLen) {
      throw new Error(`${file}:${i + 1}: unexpected indentation inside '${pkgName}' permissions`);
    }
    if (propIndent === null) propIndent = kv.indent;
    const propLen = propIndent.length;
    if (indentLen < propLen) {
      throw new Error(`${file}:${i + 1}: inconsistent indentation inside '${pkgName}' permissions`);
    }
    if (flowDepth > 0) {
      const scan = scanFlowDepth(stripYamlComment(body).value, flowDepth);
      if (scan.depth < 0) throw new Error(`${file}:${i + 1}: malformed flow syntax under '${pkgName}'`);
      flowDepth = scan.depth;
      continue;
    }
    if (indentLen > propLen) {
      if (inBuild) throw new Error(`${file}:${i + 1}: invalid nested lines under 'build' for '${pkgName}'`);
      if (hasUnsupportedYamlToken(body.trim())) {
        throw new Error(`${file}:${i + 1}: unsupported YAML anchor/alias/tag under '${pkgName}'`);
      }
      continue;
    }
    if (kv.seqItem && lastCanTakeZeroIndentSeq) continue;
    inBuild = false;
    if (!isYamlMapping(kv) || kv.key === '<<') {
      throw new Error(`${file}:${i + 1}: expected capability mapping under '${pkgName}' in permissions`);
    }
    if (hasUnsupportedYamlToken(kv.rest)) {
      throw new Error(`${file}:${i + 1}: unsupported YAML anchor/alias/tag under '${pkgName}'`);
    }
    if (kv.key === 'build') {
      if (build !== undefined) throw new Error(`${file}:${i + 1}: duplicate 'build' key for '${pkgName}' in permissions`);
      if (kv.rest !== 'true' && kv.rest !== 'false') {
        throw new Error(`${file}:${i + 1}: invalid 'build' value for '${pkgName}' in permissions; expected true or false`);
      }
      build = kv.rest === 'true';
      buildOffset = i - (startIdx - 1);
      buildPrefix = kv.colonPrefix;
      buildComment = kv.comment;
      inBuild = true;
      lastCanTakeZeroIndentSeq = false;
    } else {
      hasOtherKeys = true;
      lastCanTakeZeroIndentSeq = kv.rest === '';
      if (kv.rest !== '') {
        const scan = scanFlowDepth(kv.rest, 0);
        if (scan.invalid && scan.depth <= 0) {
          throw new Error(`${file}:${i + 1}: malformed flow value for '${kv.key}' under '${pkgName}'`);
        }
        flowDepth = scan.depth;
      }
    }
  }
  if (flowDepth > 0) throw new Error(`${file}:${endIdx}: unclosed flow bracket/brace under '${pkgName}' in permissions`);
  return { propIndent, build, buildOffset, buildPrefix, buildComment, hasOtherKeys };
}

// Parse package entries in `parts[startIdx..endIdx)` where package keys sit
// at `pkgIndentLen` spaces. Preserves inter-entry gap lines (blanks/comments).
function parsePackageEntries(
  parts: string[],
  startIdx: number,
  endIdx: number,
  pkgIndentLen: number,
  file: string,
): { items: YamlEntryItem[]; byName: Map<string, YamlPkgEntry>; pkgIndent: string; propIndent: string } {
  const items: YamlEntryItem[] = [];
  const byName = new Map<string, YamlPkgEntry>();
  let gap: string[] = [];
  let propIndentHint: string | null = null;
  let pkgIndentStr = ' '.repeat(pkgIndentLen);

  let i = startIdx;
  while (i < endIdx) {
    const body = yamlBody(parts[i]);
    const kv = splitYamlKeyValue(body);
    if (kv.tabIndent) throw new Error(`${file}:${i + 1}: tab indentation is unsupported in permissions`);
    if (kv.blank || kv.commentOnly) {
      gap.push(parts[i]);
      i++;
      continue;
    }
    if (kv.indent.length !== pkgIndentLen) {
      throw new Error(`${file}:${i + 1}: inconsistent indentation in permissions block`);
    }
    if (!isYamlMapping(kv) || kv.key === '<<') {
      throw new Error(`${file}:${i + 1}: expected package mapping in permissions block`);
    }
    if (byName.has(kv.key)) throw new Error(`${file}:${i + 1}: duplicate package '${kv.key}' in permissions block`);
    pkgIndentStr = kv.indent;
    if (gap.length > 0) { items.push({ kind: 'gap', lines: gap }); gap = []; }

    if (kv.rest !== '') {
      if (!kv.rest.startsWith('{') || !kv.rest.endsWith('}') || hasUnsupportedYamlToken(kv.rest)) {
        throw new Error(`${file}:${i + 1}: unsupported value for '${kv.key}' in permissions (${kv.rest.slice(0, 40)})`);
      }
      const flowEntries = parseInlineFlowMap(kv.rest, file, i + 1, kv.key);
      if (i + 1 < endIdx) {
        const nextKv = splitYamlKeyValue(yamlBody(parts[i + 1]));
        if (!nextKv.blank && !nextKv.commentOnly && nextKv.indent.length > pkgIndentLen) {
          throw new Error(`${file}:${i + 2}: unexpected indented line after flow mapping for '${kv.key}'`);
        }
      }
      let build: boolean | undefined = undefined;
      let hasOtherKeys = false;
      for (const fe of flowEntries) {
        if (fe.key === 'build') {
          if (fe.rawValue !== 'true' && fe.rawValue !== 'false') {
            throw new Error(`${file}:${i + 1}: invalid 'build' value for '${kv.key}' in permissions; expected true or false`);
          }
          build = fe.rawValue === 'true';
        } else {
          hasOtherKeys = true;
        }
      }
      const entry: YamlFlowPkgEntry = {
        kind: 'pkg', name: kv.key, lines: [parts[i]], pkgIndent: kv.indent,
        line: i, buildLine: build !== undefined ? i : -1,
        flowInline: true, flowEntries, colonPrefix: kv.colonPrefix, inlineComment: kv.comment,
        build, hasOtherKeys,
      };
      items.push(entry);
      byName.set(kv.key, entry);
      i++;
      continue;
    }

    let pkgEnd = i + 1;
    let flowOpen = 0;
    for (let j = i + 1; j < endIdx; j++) {
      const nb = yamlBody(parts[j]);
      const nkv = splitYamlKeyValue(nb);
      if (nkv.tabIndent) throw new Error(`${file}:${j + 1}: tab indentation is unsupported in permissions`);
      if (nkv.blank) continue;
      if (nkv.commentOnly) {
        if (nkv.indent.length > pkgIndentLen || flowOpen > 0) pkgEnd = j + 1;
        else break;
        continue;
      }
      if (flowOpen > 0) {
        const sc = scanFlowDepth(stripYamlComment(nb).value, flowOpen);
        flowOpen = Math.max(0, sc.depth);
        pkgEnd = j + 1;
        continue;
      }
      if (nkv.indent.length > pkgIndentLen) {
        if (nkv.rest) flowOpen = Math.max(0, scanFlowDepth(nkv.rest, 0).depth);
        pkgEnd = j + 1;
      } else {
        break;
      }
    }
    const parsed = parsePackageProperties(parts, i + 1, pkgEnd, pkgIndentLen, kv.key, file);
    if (!propIndentHint && parsed.propIndent) propIndentHint = parsed.propIndent;
    const entry: YamlBlockPkgEntry = {
      kind: 'pkg', name: kv.key, lines: parts.slice(i, pkgEnd), pkgIndent: kv.indent,
      line: i, buildLine: parsed.buildOffset !== -1 ? i + parsed.buildOffset : -1,
      flowInline: false, ...parsed,
    };
    items.push(entry);
    byName.set(kv.key, entry);
    i = pkgEnd;
  }
  if (gap.length > 0) items.push({ kind: 'gap', lines: gap });
  return {
    items, byName, pkgIndent: pkgIndentStr,
    propIndent: propIndentHint || `${pkgIndentStr}  `,
  };
}

// Detect pnpm 12.24+ grouped layout (`permissions: { unused: warn|ignore, rules: { ... } }`).
function detectGroupedPermissions(
  parts: string[],
  span: YamlSpan,
  baseIndentLen: number,
  file: string,
): GroupedPermissionsInfo | null {
  const topKeys: GroupedTopKey[] = [];
  let i = span.start + 1;
  while (i < span.end) {
    const body = yamlBody(parts[i]);
    const kv = splitYamlKeyValue(body);
    if (kv.tabIndent) throw new Error(`${file}:${i + 1}: tab indentation is unsupported in permissions`);
    if (kv.blank || kv.commentOnly) { i++; continue; }
    if (kv.indent.length !== baseIndentLen) { i++; continue; }
    if (!isYamlMapping(kv)) break;
    let end = i + 1;
    for (let j = i + 1; j < span.end; j++) {
      const nb = yamlBody(parts[j]);
      const nkv = splitYamlKeyValue(nb);
      if (nkv.blank || (nkv.commentOnly && nkv.indent.length > baseIndentLen)) continue;
      if (!nkv.commentOnly && nkv.indent.length > baseIndentLen) end = j + 1;
      else break;
    }
    topKeys.push({ key: kv.key, rest: kv.rest, start: i, end, line: i + 1 });
    i = end;
  }
  const hasUnusedScalar = topKeys.some((k) => k.key === 'unused' && k.rest !== '' && !k.rest.startsWith('{'));
  const rulesNode = topKeys.find((k) => k.key === 'rules');
  let rulesHasPkgChildren = false;
  if (rulesNode && rulesNode.end > rulesNode.start + 1) {
    let childIndent: number | null = null;
    for (let j = rulesNode.start + 1; j < rulesNode.end; j++) {
      const kv = splitYamlKeyValue(yamlBody(parts[j]));
      if (kv.blank || kv.commentOnly) continue;
      if (childIndent === null) childIndent = kv.indent.length;
      if (kv.indent.length === childIndent && (kv.key === 'build' || kv.key === 'skills')) {
        rulesHasPkgChildren = false;
        break;
      }
      if (kv.indent.length > childIndent) rulesHasPkgChildren = true;
    }
  }
  if (!hasUnusedScalar && !rulesHasPkgChildren) return null;
  const seen = new Set<string>();
  for (const k of topKeys) {
    if (k.key !== 'unused' && k.key !== 'rules') {
      throw new Error(`${file}:${k.line}: unexpected key '${k.key}' alongside permissions.rules/unused`);
    }
    if (seen.has(k.key)) throw new Error(`${file}:${k.line}: duplicate '${k.key}' key under permissions`);
    seen.add(k.key);
  }
  const unusedNode = topKeys.find((k) => k.key === 'unused');
  if (unusedNode && (unusedNode.end > unusedNode.start + 1 || hasUnsupportedYamlToken(unusedNode.rest))) {
    throw new Error(`${file}:${unusedNode.line}: unsupported permissions.unused value`);
  }
  if (rulesNode && rulesNode.rest !== '' && rulesNode.rest !== '{}') {
    throw new Error(`${file}:${rulesNode.line}: unsupported permissions.rules syntax (${rulesNode.rest.slice(0, 40)})`);
  }
  return { baseIndentLen, unusedNode, rulesNode };
}

function parsePermissionsText(
  text: string,
  file = 'pnpm-workspace.yaml',
  { exists = true }: { exists?: boolean } = {},
): ParsedPermissions {
  if (!exists) {
    return {
      file, exists: false, hasPermissions: false, grouped: false,
      entries: new Map(), buildEntries: {}, items: [],
      pkgIndent: '  ', propIndent: '    ', parts: [], eol: '\n', text: '',
    };
  }
  const raw = text || '';
  const eol = dominantEol(raw);
  const parts = yamlParts(raw);
  const span = yamlSectionSpan(parts, 'permissions', file);
  if (!span) {
    return {
      file, exists: true, hasPermissions: false, grouped: false,
      entries: new Map(), buildEntries: {}, items: [],
      pkgIndent: '  ', propIndent: '    ', parts, eol, text: raw,
    };
  }
  const head = span.headParsed;
  if (head.rest !== '' && head.rest !== '{}') {
    throw new Error(`${file}:${span.start + 1}: permissions uses unsupported YAML syntax (${head.rest.slice(0, 40)}) and was left untouched`);
  }
  if (head.rest === '{}' && span.end > span.start + 1) {
    throw new Error(`${file}:${span.start + 2}: unexpected indented lines under empty flow permissions`);
  }
  if (span.end === span.start + 1) {
    return {
      file, exists: true, hasPermissions: true, grouped: false, isEmptyFlow: head.rest === '{}',
      span, containerStart: span.end, containerEnd: span.end,
      entries: new Map(), buildEntries: {}, items: [],
      pkgIndent: '  ', propIndent: '    ', parts, eol, text: raw,
    };
  }
  let baseIndentLen = -1;
  for (let i = span.start + 1; i < span.end; i++) {
    const kv = splitYamlKeyValue(yamlBody(parts[i]));
    if (kv.tabIndent) throw new Error(`${file}:${i + 1}: tab indentation is unsupported in permissions`);
    if (kv.blank || kv.commentOnly) continue;
    baseIndentLen = kv.indent.length;
    break;
  }
  if (baseIndentLen <= 0) {
    return {
      file, exists: true, hasPermissions: true, grouped: false, isEmptyFlow: false,
      span, containerStart: span.end, containerEnd: span.end,
      entries: new Map(), buildEntries: {}, items: [],
      pkgIndent: '  ', propIndent: '    ', parts, eol, text: raw,
    };
  }

  const grouped = detectGroupedPermissions(parts, span, baseIndentLen, file);
  let containerStart = span.start + 1;
  let containerEnd = span.end;
  let pkgIndentLen = baseIndentLen;
  let groupedMeta: YamlGroupedMeta | null = null;

  if (grouped) {
    if (grouped.rulesNode) {
      containerStart = grouped.rulesNode.start + 1;
      containerEnd = grouped.rulesNode.end;
      pkgIndentLen = baseIndentLen * 2;
      for (let i = containerStart; i < containerEnd; i++) {
        const kv = splitYamlKeyValue(yamlBody(parts[i]));
        if (!kv.blank && !kv.commentOnly) { pkgIndentLen = kv.indent.length; break; }
      }
      groupedMeta = { hasRules: true, rulesLine: grouped.rulesNode.start, isEmptyRulesFlow: grouped.rulesNode.rest === '{}' };
    } else {
      containerStart = span.end;
      containerEnd = span.end;
      pkgIndentLen = baseIndentLen * 2;
      groupedMeta = { hasRules: false, baseIndent: ' '.repeat(baseIndentLen) };
    }
  }

  const parsed = parsePackageEntries(parts, containerStart, containerEnd, pkgIndentLen, file);
  const buildEntries: Record<string, boolean> = {};
  for (const [name, entry] of parsed.byName) {
    if (entry.build !== undefined) buildEntries[name] = entry.build;
  }
  return {
    file, exists: true, hasPermissions: true, grouped: Boolean(grouped), groupedMeta,
    isEmptyFlow: false, span, containerStart, containerEnd,
    entries: parsed.byName, buildEntries, items: parsed.items,
    pkgIndent: parsed.pkgIndent, propIndent: parsed.propIndent, parts, eol, text: raw,
  };
}

function readPermissions(dir: string): ParsedPermissions {
  const file = path.join(dir, 'pnpm-workspace.yaml');
  if (!fs.existsSync(file)) return parsePermissionsText('', file, { exists: false });
  return parsePermissionsText(fs.readFileSync(file, 'utf8'), file, { exists: true });
}

// Effective pnpm build decisions across `allowBuilds` and `permissions`.
// `permissions.<pkg>.build` outranks `allowBuilds[pkg]`; `skills`-only
// entries without `build` do not count as build decisions.
function inspectPnpmWorkspaceText(
  text: string,
  file = 'pnpm-workspace.yaml',
  { exists }: { exists?: boolean } = {},
): PnpmWorkspaceInspection {
  const present = exists !== undefined ? Boolean(exists) : Boolean(text);
  const perm = parsePermissionsText(text || '', file, { exists: present });
  const ab = parseAllowBuildsText(text || '');
  const allowBuilds = ab.entries;
  const effective: Record<string, boolean> = { ...allowBuilds, ...perm.buildEntries };
  const shadowed = Object.keys(perm.buildEntries).filter((k) => k in allowBuilds).sort();
  return {
    file,
    exists: perm.exists,
    hasPermissions: perm.hasPermissions,
    allowBuilds,
    allowBuildLines: ab.lineByName,
    permissions: perm,
    effective,
    shadowed,
  };
}

function inspectPnpmWorkspace(dir: string): PnpmWorkspaceInspection {
  const file = path.join(dir, 'pnpm-workspace.yaml');
  const exists = fs.existsSync(file);
  const ws = inspectPnpmWorkspaceText(exists ? fs.readFileSync(file, 'utf8') : '', file, { exists });
  return {
    file: ws.file,
    exists: ws.exists,
    hasPermissions: ws.hasPermissions,
    allowBuilds: ws.allowBuilds,
    permissions: ws.permissions,
    effective: ws.effective,
    shadowed: ws.shadowed,
  };
}

function renderFlowEntry(entry: YamlFlowPkgEntry, nextBuild: boolean | undefined, eol: string): string[] {
  const kept = entry.flowEntries.filter((fe) => fe.key !== 'build');
  const next = nextBuild === undefined ? kept : [{ key: 'build', rawKey: 'build', rawValue: String(nextBuild) }, ...kept];
  const tail = eolOf(entry.lines[0]) || eol;
  return [`${entry.colonPrefix} { ${next.map((fe) => `${fe.rawKey}: ${fe.rawValue}`).join(', ')} }${entry.inlineComment}${tail}`];
}

function updatePkgEntryLines(entry: YamlPkgEntry, nextBuild: boolean | undefined, eol: string): string[] | null {
  if (nextBuild === undefined) {
    if (!entry.hasOtherKeys) return null;
    if (entry.flowInline) return renderFlowEntry(entry, undefined, eol);
    const lines = [...entry.lines];
    lines.splice(entry.buildOffset, 1);
    return lines;
  }
  if (entry.build === nextBuild) return entry.lines;
  if (entry.flowInline) return renderFlowEntry(entry, nextBuild, eol);
  if (entry.buildOffset !== -1) {
    const lines = [...entry.lines];
    const orig = lines[entry.buildOffset];
    lines[entry.buildOffset] = `${entry.buildPrefix} ${nextBuild}${entry.buildComment}${eolOf(orig) || eol}`;
    return lines;
  }
  const lines = [...entry.lines];
  if (!eolOf(lines[0])) lines[0] += eol;
  const pIndent = entry.propIndent || `${entry.pkgIndent}  `;
  lines.splice(1, 0, `${pIndent}build: ${nextBuild}${eol}`);
  return lines;
}

function renderNewPermEntry(name: string, allow: boolean, pkgIndent: string, propIndent: string, eol: string): string[] {
  return [`${pkgIndent}${yamlKey(name)}:${eol}`, `${propIndent}build: ${allow}${eol}`];
}

function applyPermissionsEdits(
  perm: ParsedPermissions,
  targetBuilds: Record<string, boolean>,
  pruneRemoved: boolean,
): string {
  const { eol, parts, span, items, pkgIndent, propIndent } = perm;
  const outContainer: string[] = [];
  const addedNames = Object.keys(targetBuilds).filter((n) => !perm.entries.has(n)).sort();
  let addIdx = 0;

  const pushNewBefore = (boundName: string | null): void => {
    while (addIdx < addedNames.length && (boundName === null || addedNames[addIdx].localeCompare(boundName) < 0)) {
      const name = addedNames[addIdx++];
      outContainer.push(...renderNewPermEntry(name, targetBuilds[name], pkgIndent, propIndent, eol));
    }
  };

  let droppedLast = false;
  for (const item of items) {
    if (item.kind === 'gap') {
      for (const l of item.lines) {
        const isBlank = yamlBody(l).trim() === '';
        // Collapse consecutive blank lines left behind when a package entry is dropped.
        if (droppedLast && isBlank && (outContainer.length === 0 || yamlBody(outContainer[outContainer.length - 1]).trim() === '')) {
          continue;
        }
        outContainer.push(l);
      }
      continue;
    }
    const hasTarget = Object.prototype.hasOwnProperty.call(targetBuilds, item.name);
    let nextBuild = item.build;
    if (hasTarget) nextBuild = targetBuilds[item.name];
    else if (pruneRemoved && item.build !== undefined) nextBuild = undefined;

    const updated = updatePkgEntryLines(item, nextBuild, eol);
    if (!updated) { droppedLast = true; continue; }
    droppedLast = false;
    pushNewBefore(item.name);
    outContainer.push(...updated);
  }
  pushNewBefore(null);

  while (outContainer.length > 0 && yamlBody(outContainer[outContainer.length - 1]).trim() === '') outContainer.pop();

  if (!span) {
    const bodyLines = ['permissions:', ...outContainer.map(yamlBody)];
    return mergeYamlBlocks(parts.join(''), [{ key: 'permissions', lines: bodyLines }]).text;
  }

  const nextParts = [...parts];
  const prefixEnd = perm.grouped && perm.groupedMeta && !perm.groupedMeta.hasRules ? span.end : (perm.containerStart ?? span.end);
  const headerSlice = nextParts.slice(span.start, prefixEnd);
  if (perm.isEmptyFlow && outContainer.length > 0) {
    const kv = splitYamlKeyValue(yamlBody(headerSlice[0]));
    headerSlice[0] = `${kv.colonPrefix ?? ''}${kv.comment ?? ''}${eol}`;
  } else if (perm.grouped && perm.groupedMeta) {
    if (!perm.groupedMeta.hasRules && outContainer.length > 0) {
      if (!eolOf(headerSlice[headerSlice.length - 1])) headerSlice[headerSlice.length - 1] += eol;
      headerSlice.push(`${perm.groupedMeta.baseIndent}rules:${eol}`);
    } else if (perm.groupedMeta.hasRules && perm.groupedMeta.isEmptyRulesFlow && outContainer.length > 0) {
      const rIdx = headerSlice.length - 1;
      const kv = splitYamlKeyValue(yamlBody(headerSlice[rIdx]));
      headerSlice[rIdx] = `${kv.colonPrefix ?? ''}${kv.comment ?? ''}${eol}`;
    }
  }
  if (outContainer.length > 0 && !eolOf(headerSlice[headerSlice.length - 1])) {
    headerSlice[headerSlice.length - 1] += eol;
  }

  const suffixSlice = perm.grouped && perm.groupedMeta && perm.groupedMeta.hasRules
    ? nextParts.slice(perm.containerEnd ?? span.end, span.end) : [];
  const replaced = [...headerSlice, ...outContainer, ...suffixSlice];
  // Keep original trailing newline state of the replaced span.
  const origTailEol = eolOf(nextParts[span.end - 1]);
  for (let i = 0; i < replaced.length - 1; i++) {
    if (!eolOf(replaced[i])) replaced[i] += eol;
  }
  if (replaced.length > 0) replaced[replaced.length - 1] = yamlBody(replaced[replaced.length - 1]) + origTailEol;

  nextParts.splice(span.start, span.end - span.start, ...replaced);
  return nextParts.join('');
}

// Rewrite or drop `allowBuilds` after `permissions` edits, keeping non-overlapping entries.
function updateAllowBuildsAfterPermissions(text: string, keepAllowBuilds: Record<string, boolean>): string {
  const parts = yamlParts(text);
  const abSpan = yamlBlockSpan(parts, 'allowBuilds');
  if (!abSpan) return text;
  const keys = Object.keys(keepAllowBuilds).sort();
  if (keys.length === 0) {
    const hadTrailingEol = eolOf(parts[parts.length - 1]) !== '';
    const atEnd = abSpan.end === parts.length;
    parts.splice(abSpan.start, abSpan.end - abSpan.start);
    if (abSpan.start > 0 && abSpan.start < parts.length
      && yamlBody(parts[abSpan.start - 1]).trim() === '' && yamlBody(parts[abSpan.start]).trim() === '') {
      parts.splice(abSpan.start, 1);
    } else if (parts.length > 0 && yamlBody(parts[0]).trim() === '') {
      parts.shift();
    }
    while (parts.length > 0 && yamlBody(parts[parts.length - 1]).trim() === '') parts.pop();
    if (parts.length > 0 && !hadTrailingEol && atEnd) {
      parts[parts.length - 1] = yamlBody(parts[parts.length - 1]);
    }
    return parts.join('');
  }
  const block = ['allowBuilds:', ...keys.map((k) => `  ${yamlKey(k)}: ${keepAllowBuilds[k]}`)];
  return mergeYamlBlocks(text, [{ key: 'allowBuilds', lines: block }]).text;
}

function editAllowBuildsText(
  text: string,
  entries: Record<string, boolean>,
  { replace = false }: { replace?: boolean } = {},
): string {
  const raw = text || '';
  const existing = parseAllowBuildsText(raw);
  const merged = replace ? { ...entries } : { ...existing.entries, ...entries };
  const block = ['allowBuilds:', ...Object.keys(merged).sort()
    .map((k) => `  ${yamlKey(k)}: ${merged[k]}`)];
  if (!raw) return `${block.join('\n')}\n`;
  return mergeYamlBlocks(raw, [{ key: 'allowBuilds', lines: block }]).text;
}

// entries: { name: boolean }. Merged into allowBuilds, or (replace:true) used
// as the complete block, sync uses replace to drop stale entries.
function writeAllowBuilds(
  dir: string,
  entries: Record<string, boolean>,
  { replace = false }: { replace?: boolean } = {},
): YamlWriteResult {
  const existing = readAllowBuilds(dir);
  const merged = replace ? { ...entries } : { ...(existing.entries || {}), ...entries };
  const block = ['allowBuilds:', ...Object.keys(merged).sort()
    .map((k) => `  ${yamlKey(k)}: ${merged[k]}`)];
  return writeYamlFile(dir, 'pnpm-workspace.yaml', [{ key: 'allowBuilds', lines: block }]);
}

function renderFreshPermissionsText(entries: Record<string, boolean>): string {
  const lines = ['permissions:', ...Object.keys(entries).sort().flatMap((k) => [`  ${yamlKey(k)}:`, `    build: ${entries[k]}`])];
  return `${lines.join('\n')}\n`;
}

function writeFreshPermissions(file: string, entries: Record<string, boolean>): void {
  fs.writeFileSync(file, renderFreshPermissionsText(entries));
}

function editPnpmDecisionsText(
  text: string,
  decisions: PnpmDecisionItem[],
  opts: PnpmWriteOpts = {},
): PnpmEditDecisionsResult {
  const file = opts.file || 'pnpm-workspace.yaml';
  const raw = text || '';
  const exists = opts.exists !== undefined ? Boolean(opts.exists) : raw.length > 0;
  const ws = inspectPnpmWorkspaceText(raw, file, { exists });
  const usePermissions = ws.hasPermissions || Boolean(opts && opts.pnpmPermissions);
  const addMap: Record<string, boolean> = Object.fromEntries(decisions.map((d) => [d.name, d.allow]));
  if (!usePermissions) {
    const nextText = editAllowBuildsText(raw, addMap);
    return {
      text: nextText,
      targetKey: 'allowBuilds',
      changed: nextText !== raw,
      cleanedAllowBuilds: [],
      hasPermissions: false,
    };
  }
  if (!ws.exists) {
    return {
      text: renderFreshPermissionsText(addMap),
      targetKey: 'permissions',
      changed: true,
      cleanedAllowBuilds: [],
      hasPermissions: false,
    };
  }
  const targetBuilds: Record<string, boolean> = { ...ws.permissions.buildEntries, ...addMap };
  let nextText = applyPermissionsEdits(ws.permissions, targetBuilds, false);
  const cleaned: string[] = [];
  const nextAllowBuilds: Record<string, boolean> = { ...ws.allowBuilds };
  for (const k of Object.keys(targetBuilds)) {
    if (k in nextAllowBuilds) { delete nextAllowBuilds[k]; cleaned.push(k); }
  }
  if (cleaned.length > 0) nextText = updateAllowBuildsAfterPermissions(nextText, nextAllowBuilds);
  return {
    text: nextText,
    targetKey: 'permissions',
    changed: nextText !== ws.permissions.text,
    cleanedAllowBuilds: cleaned.sort(),
    hasPermissions: ws.hasPermissions,
  };
}

function writePnpmDecisions(dir: string, decisions: PnpmDecisionItem[], opts: PnpmWriteOpts = {}): PnpmWriteResult {
  const file = path.join(dir, 'pnpm-workspace.yaml');
  const exists = fs.existsSync(file);
  const before = exists ? fs.readFileSync(file, 'utf8') : '';
  const ws = inspectPnpmWorkspaceText(before, file, { exists });
  const usePermissions = ws.hasPermissions || Boolean(opts && opts.pnpmPermissions);
  const addMap: Record<string, boolean> = Object.fromEntries(decisions.map((d) => [d.name, d.allow]));
  if (!usePermissions) return writeAllowBuilds(dir, addMap);

  if (!ws.exists) {
    writeFreshPermissions(file, addMap);
    return { file, note: 'created pnpm-workspace.yaml with permissions', targetKey: 'permissions', changed: true, cleanedAllowBuilds: [] };
  }
  const res = editPnpmDecisionsText(before, decisions, { ...opts, file, exists: true });
  if (res.changed) fs.writeFileSync(file, res.text);
  return {
    file,
    note: ws.hasPermissions ? 'merged into the existing permissions block in pnpm-workspace.yaml' : 'appended a permissions block to pnpm-workspace.yaml',
    targetKey: 'permissions',
    changed: res.changed,
    cleanedAllowBuilds: res.cleanedAllowBuilds,
  };
}

function writePnpmFull(dir: string, entries: Record<string, boolean>, opts: PnpmWriteOpts = {}): PnpmWriteResult {
  const ws = inspectPnpmWorkspace(dir);
  const usePermissions = ws.hasPermissions || Boolean(opts && opts.pnpmPermissions);
  if (!usePermissions) return writeAllowBuilds(dir, entries, { replace: true });

  const file = path.join(dir, 'pnpm-workspace.yaml');
  if (!ws.exists) {
    writeFreshPermissions(file, entries);
    return { file, targetKey: 'permissions', changed: true, cleanedAllowBuilds: [], prunedWithSkills: [] };
  }

  const targetBuilds: Record<string, boolean> = {};
  const keepAllowBuilds: Record<string, boolean> = {};
  const cleanedAllowBuilds: string[] = [];
  const prunedWithSkills: string[] = [];

  for (const [name, entry] of ws.permissions.entries) {
    if (entry.build !== undefined && !(name in entries) && entry.hasOtherKeys) prunedWithSkills.push(name);
  }
  for (const [name, allow] of Object.entries(entries)) {
    const inPerm = ws.permissions.entries.has(name);
    const inAb = name in ws.allowBuilds;
    // Unchanged legacy allowBuilds-only entries stay in place unless migrating.
    if (!inPerm && inAb && ws.allowBuilds[name] === allow && !opts.pnpmPermissions) {
      keepAllowBuilds[name] = allow;
      continue;
    }
    targetBuilds[name] = allow;
    if (inAb) cleanedAllowBuilds.push(name);
  }
  for (const name of Object.keys(ws.allowBuilds)) {
    if (!(name in entries) && !cleanedAllowBuilds.includes(name)) cleanedAllowBuilds.push(name);
  }

  let nextText = applyPermissionsEdits(ws.permissions, targetBuilds, true);
  if (cleanedAllowBuilds.length > 0) {
    nextText = updateAllowBuildsAfterPermissions(nextText, keepAllowBuilds);
  }
  if (nextText !== ws.permissions.text) fs.writeFileSync(file, nextText);
  return {
    file,
    targetKey: 'permissions',
    changed: nextText !== ws.permissions.text,
    cleanedAllowBuilds: cleanedAllowBuilds.sort(),
    prunedWithSkills: prunedWithSkills.sort(),
  };
}

export {
  yamlKey, esc, yamlParts, yamlBody, eolOf, dominantEol, yamlBlockSpan, mergeYamlBlocks, writeYamlFile,
  walkYamlUnquoted, stripYamlComment, splitYamlKeyValue, hasUnsupportedYamlToken, scanFlowDepth,
  parseInlineFlowMap, yamlSectionSpan, parsePackageProperties, parsePackageEntries, detectGroupedPermissions,
  parseAllowBuildsText, readAllowBuilds, parsePermissionsText, readPermissions,
  inspectPnpmWorkspaceText, inspectPnpmWorkspace,
  renderFlowEntry, updatePkgEntryLines, renderNewPermEntry, applyPermissionsEdits,
  updateAllowBuildsAfterPermissions, editAllowBuildsText, writeAllowBuilds,
  renderFreshPermissionsText, writeFreshPermissions,
  editPnpmDecisionsText, writePnpmDecisions, writePnpmFull,
};
