import { REGISTRY, fetchPackument } from './registry';
import type { PackumentVersionDoc } from './registry';
import { trustGet, trustSet } from './cache';

interface PackageRef {
  name: string;
  version: string;
}

interface ProvenanceInfo {
  present: boolean;
  repository?: string;
  workflow?: string | null;
  ref?: string | null;
  commit?: string | null;
  builder?: string | null;
}

interface TrustInfo {
  publishedAt: string | null;
  ageDays: number | null;
  weeklyDownloads: number | null;
  maintainers: number | null;
  provenance: ProvenanceInfo | boolean;
  provenanceOk?: boolean;
  declaredRepository: string | null;
}

interface IdentityChange {
  field: string;
  from: string | null | undefined;
  to: string | null | undefined;
}

interface ClassifiedIdentityChanges {
  regressions: IdentityChange[];
  upgrades: IdentityChange[];
  benign: IdentityChange[];
}

interface AttestationDoc {
  attestations?: Array<{
    predicateType?: string;
    bundle?: { dsseEnvelope?: { payload?: string } };
  }>;
}

interface SlsaPayload {
  predicate?: {
    buildDefinition?: {
      externalParameters?: { workflow?: { repository?: unknown; path?: unknown; ref?: unknown } };
      resolvedDependencies?: Array<{ digest?: { gitCommit?: unknown } }>;
    };
    runDetails?: { builder?: { id?: unknown } };
  };
}

const OSV_API = process.env.NPM_SCRIPT_LENS_OSV_API || 'https://api.osv.dev';
const DL_API = process.env.NPM_SCRIPT_LENS_DL_API || 'https://api.npmjs.org';
const TIMEOUT = 10000;

async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT), ...init });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

// One OSV querybatch call per 500 packages -> Map "name@version" -> [advisory
// ids]. MAL-* ids are confirmed-malicious packages; GHSA vulns are ordinary
// CVEs and deliberately ignored here (this tool judges install scripts, not
// runtime vulnerabilities). Returns an empty map on any failure, the audit
// must not break because an enrichment API is down.
async function osvMalicious(deps: PackageRef[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  try {
    for (let i = 0; i < deps.length; i += 500) {
      const chunk = deps.slice(i, i + 500);
      const body = JSON.stringify({
        queries: chunk.map((d) => ({ package: { name: d.name, ecosystem: 'npm' }, version: d.version })),
      });
      const res = (await getJson(`${OSV_API}/v1/querybatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })) as { results?: Array<{ vulns?: Array<{ id: string }> }> };
      (res.results || []).forEach((r, j) => {
        const mal = (r.vulns || []).map((v) => v.id).filter((id) => id.startsWith('MAL-'));
        if (mal.length > 0) out.set(`${chunk[j].name}@${chunk[j].version}`, mal);
      });
    }
  } catch { /* enrichment only */ }
  return out;
}

// Any repository reference (packument repository.url, attestation
// workflow.repository) to "host/owner/repo". Anything past owner/repo is
// dropped, since one repo publishing many packages is normal.
function normalizeRepo(repo: unknown): string | null {
  let s = typeof repo === 'string'
    ? repo
    : repo && typeof repo === 'object' && typeof (repo as { url?: unknown }).url === 'string'
      ? (repo as { url: string }).url
      : null;
  if (!s) return null;
  s = s.trim().replace(/^git\+/, '').replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/^git@/, '');
  s = s.replace(/^[^@/]*@/, '').replace(':', '/').replace(/#.*$/, '');
  const parts = s.split('/').filter(Boolean);
  if (parts.length < 3) return null;
  const [host, owner, repoName] = parts;
  return `${host}/${owner}/${repoName.replace(/\.git$/, '')}`;
}

const SLSA_PREDICATE = 'https://slsa.dev/provenance/v1';

// What the registry's attestation for name@version claims: repository,
// workflow, ref, commit and builder from the SLSA predicate. These are claims
// read over TLS, the same trust boundary as the tarball; no signature is
// verified. 404 (no attestations) is { present: false }, a shape this build
// does not understand is { present: true } with no identity, and an
// unreachable endpoint is null. An unexpected shape never changes a verdict.
async function resolveProvenance(name: string, version: string): Promise<ProvenanceInfo | null> {
  let doc: AttestationDoc;
  try {
    doc = (await getJson(`${REGISTRY}/-/npm/v1/attestations/${name.replace(/\//g, '%2f')}@${encodeURIComponent(version)}`)) as AttestationDoc;
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    return /HTTP 404 /.test(msg) ? { present: false } : null;
  }
  const out: ProvenanceInfo = { present: true };
  try {
    const slsa = (doc.attestations || []).find((a) => a.predicateType === SLSA_PREDICATE);
    if (!slsa) return out;
    const payloadStr = slsa.bundle?.dsseEnvelope?.payload;
    if (typeof payloadStr !== 'string') return out;
    const payload = JSON.parse(Buffer.from(payloadStr, 'base64').toString('utf8')) as SlsaPayload;
    const p = payload.predicate || {};
    const bd = p.buildDefinition || {};
    const wf = (bd.externalParameters || {}).workflow || {};
    const dep0 = Array.isArray(bd.resolvedDependencies) ? bd.resolvedDependencies[0] : null;
    const repository = normalizeRepo(wf.repository);
    if (!repository) return out;
    out.repository = repository;
    out.workflow = typeof wf.path === 'string' ? wf.path : null;
    out.ref = typeof wf.ref === 'string' ? wf.ref : null;
    out.commit = dep0 && dep0.digest && typeof dep0.digest.gitCommit === 'string' ? dep0.digest.gitCommit : null;
    out.builder = p.runDetails && p.runDetails.builder && typeof p.runDetails.builder.id === 'string'
      ? p.runDetails.builder.id : null;
    return out;
  } catch {
    return out; // present, identity unresolvable: exactly the 1.10.0 boolean
  }
}

// Publish age, weekly downloads, maintainer count, provenance attestation and
// its build identity. Cached on disk for 24h (these drift, unlike analysis
// rows). Null on failure.
async function fetchTrust(name: string, version: string): Promise<TrustInfo | null> {
  const cached = trustGet<TrustInfo>(name, version);
  // a pre-1.11.0 cache entry carries `provenance: true` with no identity:
  // treat it as a miss so the upgrade resolves identities without a 24h wait
  if (cached !== null && cached.provenance !== true) return cached;
  try {
    const [packument, dl] = await Promise.all([
      fetchPackument(name),
      getJson(`${DL_API}/downloads/point/last-week/${name}`).catch(() => null) as Promise<{ downloads?: unknown } | null>,
    ]);
    const publishedAt = packument.time && packument.time[version];
    const verDoc: PackumentVersionDoc = (packument.versions || {})[version] || {};
    const present = Boolean(verDoc.dist && verDoc.dist.attestations);
    let provenance: ProvenanceInfo = { present };
    if (present) {
      const resolved = await resolveProvenance(name, version);
      if (resolved && resolved.present) provenance = resolved;
    }
    const trust: TrustInfo = {
      publishedAt: publishedAt || null,
      ageDays: publishedAt ? Math.max(0, Math.floor((Date.now() - Date.parse(publishedAt)) / 86400000)) : null,
      weeklyDownloads: dl && typeof dl.downloads === 'number' ? dl.downloads : null,
      maintainers: Array.isArray(packument.maintainers) ? packument.maintainers.length : null,
      provenance,
      provenanceOk: present,
      declaredRepository: normalizeRepo(verDoc.repository || packument.repository),
    };
    trustSet(name, version, trust);
    return trust;
  } catch {
    return null;
  }
}

// Handles both the object shape and the pre-1.11.0 boolean still in caches.
function provenancePresent(t: TrustInfo | null | undefined): boolean {
  if (!t) return false;
  if (t.provenanceOk !== undefined) return Boolean(t.provenanceOk);
  const p = t.provenance;
  return p && typeof p === 'object' ? Boolean(p.present) : Boolean(p);
}

const provenanceIdentity = (t: TrustInfo | null | undefined): (ProvenanceInfo & { repository: string }) | null => {
  const p = t && t.provenance;
  return p && typeof p === 'object' && p.present && p.repository ? (p as ProvenanceInfo & { repository: string }) : null;
};

// Attested repository vs the packument's declared one. Informational only:
// npm requires the two to match at publish time, so a live mismatch is a
// later rename or transfer, not an attack signal.
function repoDrift(t: TrustInfo | null | undefined): { declared: string; attested: string } | null {
  const id = provenanceIdentity(t);
  if (!id || !t || !t.declaredRepository) return null;
  if (id.repository.toLowerCase() === t.declaredRepository.toLowerCase()) return null;
  return { declared: t.declaredRepository, attested: id.repository };
}

function driftNote(t: TrustInfo | null | undefined): string | null {
  const d = repoDrift(t);
  return d ? `provenance repo drift: package declares ${d.declared}, attestation names ${d.attested}, likely a repo rename or transfer` : null;
}

// How the build identity moved between two versions: repository, workflow or
// ref, or provenance appearing/disappearing. An unresolved side is not
// comparable, so an enrichment failure cannot manufacture a finding. Commit
// is excluded, every release has a new one.
function identityChanges(
  base: ProvenanceInfo | boolean | null | undefined,
  next: ProvenanceInfo | boolean | null | undefined,
): IdentityChange[] {
  // legacy boolean shapes (a stale 24h cache entry) are not comparable
  if (!base || !next || typeof base !== 'object' || typeof next !== 'object') return [];
  if (base.present !== next.present) {
    return [{ field: 'provenance', from: base.present ? 'present' : 'absent', to: next.present ? 'present' : 'absent' }];
  }
  if (!base.repository || !next.repository) return [];
  const changes: IdentityChange[] = [];
  if (base.repository.toLowerCase() !== next.repository.toLowerCase()) {
    changes.push({ field: 'repository', from: base.repository, to: next.repository });
  }
  if (base.workflow !== next.workflow) changes.push({ field: 'workflow', from: base.workflow, to: next.workflow });
  if (base.ref !== next.ref) changes.push({ field: 'ref', from: base.ref, to: next.ref });
  return changes;
}

// Separate actionable regressions (dropped provenance, moved repository/workflow,
// tag-to-branch move) from routine release tag bumps and absent -> present
// Trusted Publishing upgrades.
function classifyIdentityChanges(changes: IdentityChange[] = []): ClassifiedIdentityChanges {
  const regressions: IdentityChange[] = [];
  const upgrades: IdentityChange[] = [];
  const benign: IdentityChange[] = [];

  for (const ch of changes || []) {
    if (!ch || !ch.field) continue;
    if (ch.field === 'provenance') {
      if (ch.from === 'present' && ch.to === 'absent') regressions.push(ch);
      else if (ch.from === 'absent' && ch.to === 'present') upgrades.push(ch);
      else benign.push(ch);
      continue;
    }
    if (ch.field === 'repository' || ch.field === 'workflow') {
      regressions.push(ch);
      continue;
    }
    if (ch.field === 'ref') {
      const from = String(ch.from || '');
      const to = String(ch.to || '');
      const fromTag = from.startsWith('refs/tags/');
      const toTag = to.startsWith('refs/tags/');
      const fromBranch = from.startsWith('refs/heads/');
      if ((fromTag && toTag) || (fromBranch && toTag)) benign.push(ch);
      else regressions.push(ch);
    }
  }

  return { regressions, upgrades, benign };
}

// Where the build claims it came from, when the attestation resolved.
function provenanceLabel(t: TrustInfo | null | undefined): string {
  if (!provenancePresent(t)) return 'no provenance';
  const id = provenanceIdentity(t);
  if (!id) return 'provenance ✓ (identity unavailable)';
  const parts = ['provenance ✓', id.repository];
  if (id.workflow) parts.push(id.ref ? `${id.workflow}@${id.ref}` : id.workflow);
  if (id.commit) parts.push(id.commit.slice(0, 7));
  return parts.join(' ');
}

// Human-readable one-liner for reports: "4d old · 12 dl/wk · 1 maintainer" is
// the profile that should give a reviewer pause; age + volume + provenance is
// the profile that says "boring native build".
function trustLabel(t: TrustInfo | null | undefined): string | null {
  if (!t) return null;
  const parts: string[] = [];
  if (t.ageDays !== null) parts.push(t.ageDays < 30 ? `⚠️ published ${t.ageDays}d ago` : `${(t.ageDays / 365).toFixed(1)}y old`);
  if (t.weeklyDownloads !== null) {
    const dl = t.weeklyDownloads;
    parts.push(`${dl >= 1e6 ? `${(dl / 1e6).toFixed(1)}M` : dl >= 1e3 ? `${(dl / 1e3).toFixed(0)}k` : dl} dl/wk`);
  }
  if (t.maintainers !== null) parts.push(`${t.maintainers} maintainer${t.maintainers === 1 ? '' : 's'}`);
  parts.push(provenanceLabel(t));
  return parts.join(' · ');
}

export {
  osvMalicious, fetchTrust, trustLabel, resolveProvenance, normalizeRepo,
  provenancePresent, provenanceIdentity, repoDrift, driftNote, identityChanges, classifyIdentityChanges,
};
export type { ProvenanceInfo, TrustInfo, IdentityChange, ClassifiedIdentityChanges };
