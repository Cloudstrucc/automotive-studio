/**
 * GitHub git-data access — the repository is the datastore.
 *
 * Ported from admin/worker/worker.js with the logic intact. The only differences are
 * environmental: `env` is `process.env` rather than a Worker binding, and Buffer
 * replaces atob/btoa. Keep the two in step when either changes.
 */

const UA = 'autoline-admin';

export const cfg = () => ({
  repo: process.env.GITHUB_REPO || 'Cloudstrucc/automotive-studio',
  branch: process.env.GITHUB_BRANCH || 'main',
  token: process.env.GITHUB_TOKEN || '',
});

/** Throws `GitHub <status>: <message>` so callers can pattern-match the status. */
export async function gh(url, init = {}) {
  const { token } = cfg();
  const res = await fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': UA,
      'content-type': 'application/json',
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    try { msg = JSON.parse(text).message || text; } catch { /* keep raw */ }
    throw new Error(`GitHub ${res.status}: ${msg}`);
  }
  return text ? JSON.parse(text) : null;
}

export const api = p => `https://api.github.com/repos/${cfg().repo}${p}`;

export const b64decode = b64 => Buffer.from(b64, 'base64').toString('utf8');
export const b64encode = s => Buffer.from(s, 'utf8').toString('base64');

export async function blobText(sha) {
  const blob = await gh(api(`/git/blobs/${sha}`));
  return b64decode(String(blob.content || '').replace(/\n/g, ''));
}

/** The whole tree in one call. Callers must check `.truncated`. */
export async function repoTree() {
  const { branch } = cfg();
  return gh(api(`/git/trees/${encodeURIComponent(branch)}?recursive=1`));
}

export async function existsInRepo(path) {
  const { repo, branch, token } = cfg();
  const url = `https://api.github.com/repos/${repo}/contents/${encodeURI(path)}`
            + `?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': UA,
    },
  });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`GitHub ${res.status} checking ${path}`);
  return true;
}

/**
 * One commit containing every file, via the git data API. The contents API would be
 * shorter but commits one file at a time, leaving the repository half-updated if a
 * photo failed after its manifest landed — and triggering a rebuild per file.
 *
 * A file that already carries a `sha` is reused as-is rather than re-uploaded. That is
 * what makes promotion free: the bytes are already in the repository, so copying an
 * environment is a tree pointing at the same blobs.
 */
export async function commitFiles(files, message, deletes = []) {
  const { branch } = cfg();

  const ref = await gh(api(`/git/ref/heads/${branch}`));
  const base = await gh(api(`/git/commits/${ref.object.sha}`));

  const tree = [];
  for (const f of files) {
    if (f.sha) {
      tree.push({ path: f.path, mode: '100644', type: 'blob', sha: f.sha });
      continue;
    }
    const blob = await gh(api('/git/blobs'), {
      method: 'POST',
      body: JSON.stringify({ content: f.contentsBase64, encoding: 'base64' }),
    });
    tree.push({ path: f.path, mode: '100644', type: 'blob', sha: blob.sha });
  }

  // sha: null removes a path from the tree
  for (const path of deletes) {
    tree.push({ path, mode: '100644', type: 'blob', sha: null });
  }
  if (!tree.length) throw new Error('nothing to commit');

  const newTree = await gh(api('/git/trees'), {
    method: 'POST',
    body: JSON.stringify({ base_tree: base.tree.sha, tree }),
  });
  const commit = await gh(api('/git/commits'), {
    method: 'POST',
    body: JSON.stringify({ message, tree: newTree.sha, parents: [ref.object.sha] }),
  });
  await gh(api(`/git/refs/heads/${branch}`), {
    method: 'PATCH',
    body: JSON.stringify({ sha: commit.sha }),
  });
  return commit.sha;
}

/**
 * Turns a GitHub failure into something the admin can act on. The common one by far is
 * an expired token, which otherwise reads as a generic 502 and sends people looking at
 * their manifests instead of at their credentials.
 */
export function readFailure(e) {
  const { repo } = cfg();
  const msg = String(e?.message || e);
  if (/GitHub 40[13]/.test(msg)) {
    return {
      error: 'GitHub refused the request, which almost always means the admin\'s '
           + 'access token has expired or been revoked. The products are safe — '
           + 'this is the admin failing to read them, not the repository losing them.',
      remedy: 'Issue a new fine-grained token with Contents: read and write, plus '
            + `Actions: read, on ${repo || 'the repository'}, then update GITHUB_TOKEN `
            + 'in the environment and restart.',
      detail: msg,
    };
  }
  if (/GitHub 404/.test(msg)) {
    return {
      error: `GitHub cannot find ${repo || 'the repository'}, or the token has no access to it.`,
      remedy: 'Check GITHUB_REPO in the environment and that the token grants this repository.',
      detail: msg,
    };
  }
  return { error: `Could not read the repository: ${msg}`, detail: msg };
}
