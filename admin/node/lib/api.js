/**
 * The admin's API — a direct port of the Worker's handlers.
 *
 *   GET  /api/items?env=   the catalogues and their items, read from the repository
 *   GET  /api/build        the state of the most recent deploy
 *   POST /api/plan         turns a description into a validated plan (Anthropic)
 *   POST /write            commits files to allowlisted paths in one commit
 *   POST /api/promote      copies items between environments by blob reference
 *
 * Every validation the Worker performed is performed here too. The page is not the only
 * possible caller, so the rules live on this side of the wire.
 */

import {
  gh, api, cfg, blobText, repoTree, existsInRepo, commitFiles, readFailure, b64decode,
} from './github.js';

const MAX_FILES = 40;   // a catalogue deletion rewrites every item it held, in one commit
const MAX_DELETES = 40;
const MAX_BYTES = 8 * 1024 * 1024;
const MODEL = 'claude-sonnet-5-5';

const ENV_NAMES = new Set(['production', 'review', 'development']);
const SAFE_SLUG = /^[a-z0-9][a-z0-9-]*$/;
const ITEM_MANIFEST = /(?:^|\/)manifests\/items\/([^/]+)\/[^/]+\.json$/;

// Items whose catalogue was deleted are parked here. Kept so a deletion can be undone,
// but they belong to nothing, so nothing in orphan may be published. Must stay in step
// with build.py's ORPHAN_CATALOGUE and gen_velocity.py's.
const ORPHAN_CATALOGUE = 'orphan';

/* ---------- GET /api/items?env=development ----------
   One recursive tree call finds every manifest, then their blobs are fetched together.
   The repository is the source of truth; nothing is cached here, so the admin always
   shows what is actually committed. */
export async function handleItems(req, res) {
  const which = String(req.query.env || process.env.TARGET_ENV || 'development');
  if (!/^[a-z][a-z0-9-]*$/.test(which)) return res.status(400).json({ error: 'bad environment' });

  let tree;
  try {
    tree = await repoTree();
  } catch (e) {
    return res.status(502).json(readFailure(e));
  }

  // The tree API truncates very large repositories. Saying so is better than quietly
  // listing a subset and letting someone think an item was deleted.
  if (tree.truncated) {
    return res.status(502).json({
      error: 'the repository listing came back truncated, so this would not be the '
           + 'whole catalogue. Nothing has been changed.',
    });
  }

  const prefix = `${which}/manifests/items/`;
  const catPrefix = `${which}/manifests/catalogues/`;
  const nodes = (tree.tree || []).filter(n => n.type === 'blob' && n.path.endsWith('.json'));
  const blobs = nodes.filter(n => n.path.startsWith(prefix));
  const catBlobs = nodes.filter(n => n.path.startsWith(catPrefix));

  // One pass for both lists: the catalogues are the admin's tiles, the items their rows.
  let items;
  let cats;
  try {
    [items, cats] = await Promise.all([
      Promise.all(blobs.map(async n => {
        const cat = n.path.slice(prefix.length).split('/')[0];
        try {
          const m = JSON.parse(await blobText(n.sha));
          return { ...m, _path: n.path, _catalogue: cat };
        } catch {
          return { _path: n.path, _broken: true, _catalogue: cat };
        }
      })),
      Promise.all(catBlobs.map(async n => {
        try {
          return { ...JSON.parse(await blobText(n.sha)), _path: n.path };
        } catch {
          return null;
        }
      })),
    ]);
  } catch (e) {
    return res.status(502).json(readFailure(e));
  }

  items.sort((a, b) =>
    (a.order ?? 999) - (b.order ?? 999) || String(a.slug).localeCompare(String(b.slug)));

  const byCatalogue = {};
  for (const it of items) (byCatalogue[it._catalogue] ||= []).push(it);

  const defs = cats.filter(c => c && c.slug)
    .sort((a, b) =>
      (a.order ?? 999) - (b.order ?? 999) || String(a.slug).localeCompare(String(b.slug)));

  res.json({
    ok: true, env: which, catalogues: byCatalogue,
    catalogueDefs: defs, count: items.length,
  });
}

/* ---------- GET /api/build ----------
   The state of the most recent deploy, so the admin can say "your change is being
   rendered" and then "it is live" instead of leaving someone refreshing the site. */
export async function handleBuild(req, res) {
  const { branch } = cfg();
  try {
    const runs = await gh(api(`/actions/runs?per_page=1&branch=${encodeURIComponent(branch)}`));
    const r = (runs.workflow_runs || [])[0];
    if (!r) return res.json({ ok: true, state: 'none' });
    res.json({
      ok: true,
      state: r.status === 'completed' ? (r.conclusion || 'unknown') : r.status,
      title: r.display_title,
      url: r.html_url,
      started: r.run_started_at,
      sha: r.head_sha,
    });
  } catch (e) {
    res.status(502).json(readFailure(e));
  }
}

/* ---------- POST /api/plan ----------
   The model never writes anything. It returns a plan object that the page renders as an
   editable form; only a later /write turns any of it into a commit. */
export async function handlePlan(req, res) {
  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(503).json({ error: 'assistant is not configured' });
  }

  const body = req.body || {};
  const description = String(body.description || '').slice(0, 4000).trim();
  const catalogue = String(body.catalogue || 'Items').slice(0, 80);
  const slots = Array.isArray(body.slots)
    ? body.slots.slice(0, 3).map(s => String(s).slice(0, 40))
    : [];
  if (!description) return res.status(400).json({ error: 'describe the item first' });

  const prompt =
    `You turn a short description into one catalogue item for a vehicle sales site.\n` +
    `Catalogue: ${catalogue}. Its three spec slots are: ${slots.join(', ')}.\n\n` +
    `Return ONLY JSON of this shape, with no prose and no code fence:\n` +
    `{"summary":"one sentence describing the change","fields":{"title":"string or null",` +
    `"subtitle":"string or null","year":"string or null","price":"string or null, digits and commas only",` +
    `"eyebrow":"string or null, a short badge like Certified",` +
    `"specs":[{"label":"string","value":"string or null"}]}}\n\n` +
    `Rules:\n` +
    `- Use null for anything the description does not state. Never invent a value.\n` +
    `- Keep the three spec slots in the order given, with those labels.\n` +
    `- "title" is make and model without the year. "year" is four digits.\n\n` +
    `Description:\n${description}`;

  let upstream;
  try {
    upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1024,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
  } catch {
    return res.status(502).json({ error: 'could not reach the assistant' });
  }

  if (!upstream.ok) {
    const raw = await upstream.text().catch(() => '');
    let detail = raw;
    try { detail = JSON.parse(raw)?.error?.message || raw; } catch { /* keep raw */ }
    if (upstream.status === 429) {
      return res.status(429).json({ error: 'the assistant is rate limited; try again shortly' });
    }
    if (upstream.status === 401) {
      return res.status(502).json({
        error: `the Anthropic API key was rejected: ${String(detail).slice(0, 200)}`,
      });
    }
    return res.status(502).json({
      error: `assistant error ${upstream.status}: ${String(detail).slice(0, 200)}`,
    });
  }

  const data = await upstream.json();
  const text = (data.content || [])
    .filter(c => c.type === 'text').map(c => c.text).join('').trim();

  let plan;
  try { plan = JSON.parse(stripFence(text)); }
  catch { return res.status(502).json({ error: 'the assistant did not return usable JSON' }); }

  try { res.json({ ok: true, plan: normalisePlan(plan, slots) }); }
  catch (e) { res.status(502).json({ error: String(e.message || e) }); }
}

function stripFence(s) {
  const m = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/);
  return m ? m[1] : s;
}

/** Validated here as well as in the page: the page is not the only caller. */
function normalisePlan(p, slots) {
  if (!p || typeof p !== 'object') throw new Error('no plan returned');
  if (typeof p.summary !== 'string' || !p.summary.trim()) throw new Error('plan had no summary');
  const f = p.fields;
  if (!f || typeof f !== 'object') throw new Error('plan had no fields');
  const str = v => (v == null || v === '') ? null : String(v).slice(0, 200);
  const given = Array.isArray(f.specs) ? f.specs : [];
  return {
    summary: p.summary.trim().slice(0, 300),
    fields: {
      title: str(f.title), subtitle: str(f.subtitle), year: str(f.year),
      price: str(f.price) ? String(f.price).replace(/[^0-9,]/g, '') : null,
      eyebrow: str(f.eyebrow),
      // slots are fixed by the catalogue; the model may fill values, never add columns
      specs: slots.map((label, i) => ({
        label: str(given[i]?.label) || label,
        value: str(given[i]?.value),
      })),
    },
  };
}

/* ---------- POST /write ---------- */
export async function handleWrite(req, res) {
  const body = req.body || {};
  const files = Array.isArray(body.files) ? body.files : [];
  const deletes = Array.isArray(body.deletes) ? body.deletes.map(String) : [];
  const message = String(body.message || 'Update from Autoline admin').slice(0, 200);

  if (!files.length && !deletes.length) return res.status(400).json({ error: 'nothing to write' });
  if (files.length > MAX_FILES) {
    return res.status(400).json({ error: `at most ${MAX_FILES} files` });
  }
  if (deletes.length > MAX_DELETES) {
    return res.status(400).json({ error: `at most ${MAX_DELETES} deletions` });
  }

  const allow = (process.env.ALLOW_PREFIXES || '')
    .split(',').map(s => s.trim()).filter(Boolean);

  let total = 0;
  for (const f of files) {
    if (typeof f?.path !== 'string' || typeof f?.contentsBase64 !== 'string') {
      return res.status(400).json({ error: 'each file needs path and contentsBase64' });
    }
    if (f.path.includes('..') || f.path.startsWith('/')) {
      return res.status(400).json({ error: `bad path: ${f.path}` });
    }
    if (allow.length && !allow.some(p => f.path.startsWith(p))) {
      return res.status(403).json({ error: `path not allowed: ${f.path}` });
    }
    total += f.contentsBase64.length * 0.75;
    if (total > MAX_BYTES) return res.status(413).json({ error: 'payload too large' });
  }

  // Deletions obey the same allowlist: they can only remove what they could write.
  // Rendered ads are deliberately NOT deletable here — CI rebuilds <env>/ads from the
  // manifests on every change, so a removed item's ads disappear on their own.
  for (const path of deletes) {
    if (path.includes('..') || path.startsWith('/')) {
      return res.status(400).json({ error: `bad path: ${path}` });
    }
    if (allow.length && !allow.some(p => path.startsWith(p))) {
      return res.status(403).json({ error: `path not allowed: ${path}` });
    }
  }

  try {
    const problem = await checkPublishedItems(files);
    if (problem) return res.status(422).json({ error: problem });
  } catch (e) {
    return res.status(502).json({ error: `could not validate the item: ${e.message || e}` });
  }

  try {
    const sha = await commitFiles(files, message, deletes);
    res.json({ ok: true, commit: sha });
  } catch (e) {
    res.status(502).json({ error: String(e.message || e) });
  }
}

/**
 * Returns a message when the payload would publish an item that cannot render, or null
 * when everything checks out. Two things are checked, both because the ad artwork is
 * built from the manifest and an item that fails either would reach the site as an empty
 * frame or an unreachable page:
 *
 *   - a published item has at least one image, in this payload or already committed;
 *   - a published item names a real category, and the one its file is being written
 *     into. Nothing may be published into the orphan pen.
 */
async function checkPublishedItems(files) {
  const incoming = new Set(files.map(f => f.path));

  for (const f of files) {
    const m = ITEM_MANIFEST.exec(f.path);
    if (!m) continue;
    const folder = m[1];

    let item;
    try { item = JSON.parse(b64decode(f.contentsBase64)); }
    catch { return `${f.path} is not valid JSON`; }

    if (item?.status !== 'published') continue;

    const cat = typeof item.catalogue === 'string' ? item.catalogue.trim() : '';
    if (!cat) {
      return `${item.slug || f.path} has no category. Choose one before publishing it.`;
    }
    if (cat === ORPHAN_CATALOGUE || folder === ORPHAN_CATALOGUE) {
      return `${item.slug || f.path} has no category of its own yet. `
           + `Give it one before publishing it.`;
    }
    if (cat !== folder) {
      return `${item.slug || f.path} says it is in "${cat}" but is being written into `
           + `"${folder}". Those have to match.`;
    }

    const images = Array.isArray(item.images) ? item.images : [];
    if (!images.length) {
      return `${item.slug || f.path} has no image. A published item needs at least one.`;
    }

    // images[].file is relative to the environment root, which is everything in the
    // manifest's path before "/manifests/".
    const root = f.path.slice(0, f.path.indexOf('manifests/'));
    for (const img of images) {
      if (!img?.file) return `${item.slug || f.path} has an image entry with no file`;
      const full = root + img.file;
      if (incoming.has(full)) continue;
      if (!(await existsInRepo(full))) {
        return `${item.slug || f.path} refers to a missing image: ${img.file}`;
      }
    }
  }
  return null;
}

/* ---------- POST /api/promote ----------
   Copies items from one environment to another: their manifests, their source photos
   and, where the target does not have it yet, the catalogue manifest they belong to.

   Nothing is uploaded. Every path copied already exists in the repository, so the new
   tree points at the same blobs — promoting a vehicle with four photos moves no bytes.

   Rendered ads are deliberately NOT copied. CI re-renders the target from the manifests
   it just received, which is what keeps an environment internally consistent. */
export async function handlePromote(req, res) {
  const body = req.body || {};
  const from = String(body.from || '');
  const to = String(body.to || '');

  if (!ENV_NAMES.has(from)) {
    return res.status(400).json({ error: `unknown source environment: ${from}` });
  }
  if (!ENV_NAMES.has(to)) {
    return res.status(400).json({ error: `unknown target environment: ${to}` });
  }
  if (from === to) return res.status(400).json({ error: 'source and target are the same' });

  const slugs = Array.isArray(body.slugs) ? body.slugs.map(String) : null;
  if (slugs && !slugs.every(s => SAFE_SLUG.test(s))) {
    return res.status(400).json({ error: 'a slug contains characters that are not allowed' });
  }
  if (slugs && !slugs.length) return res.status(400).json({ error: 'nothing selected to promote' });

  let tree;
  try {
    tree = await repoTree();
  } catch (e) {
    return res.status(502).json(readFailure(e));
  }
  if (tree.truncated) {
    return res.status(502).json({ error: 'the repository listing came back truncated' });
  }

  const blobs = (tree.tree || []).filter(n => n.type === 'blob');
  const at = new Map(blobs.map(n => [n.path, n.sha]));

  // Which items are we moving?
  const itemPrefix = `${from}/manifests/items/`;
  const chosen = blobs.filter(n => {
    if (!n.path.startsWith(itemPrefix) || !n.path.endsWith('.json')) return false;
    const [cat, file] = n.path.slice(itemPrefix.length).split('/');
    if (cat === ORPHAN_CATALOGUE) return false;          // the pen never promotes
    return !slugs || slugs.includes(file.replace(/\.json$/, ''));
  });
  if (!chosen.length) return res.status(404).json({ error: 'found nothing to promote' });

  const files = [];
  const seen = new Set();
  const add = (path, sha) => {
    if (!seen.has(path)) { seen.add(path); files.push({ path, sha }); }
  };

  const summary = [];
  const cats = new Set();

  for (const node of chosen) {
    const rel = node.path.slice(from.length + 1);        // manifests/items/<cat>/<slug>.json
    const [cat, file] = node.path.slice(itemPrefix.length).split('/');
    const slug = file.replace(/\.json$/, '');

    let item;
    try { item = JSON.parse(await blobText(node.sha)); }
    catch { return res.status(422).json({ error: `${rel} is not valid JSON; nothing promoted` }); }

    const images = Array.isArray(item.images) ? item.images : [];
    if (item.status === 'published' && !images.length) {
      return res.status(422).json({
        error: `${slug} is published with no photo, so it cannot be promoted. `
             + 'Nothing has been changed.',
      });
    }

    add(`${to}/${rel}`, node.sha);
    cats.add(cat);

    // its photos, and its backdrop
    for (const img of images) {
      const p = `${from}/${img?.file || ''}`;
      const sha = at.get(p);
      if (!sha) {
        return res.status(422).json({
          error: `${slug} refers to a missing photo: ${img?.file}. Nothing has been changed.`,
        });
      }
      add(`${to}/${img.file}`, sha);
    }
    if (item.background && at.has(`${from}/${item.background}`)) {
      add(`${to}/${item.background}`, at.get(`${from}/${item.background}`));
    }
    summary.push(slug);
  }

  // Carry each category definition across when the target does not already have it,
  // otherwise a promoted item lands in a category the target cannot render.
  for (const cat of cats) {
    const src = `${from}/manifests/catalogues/${cat}.json`;
    const dst = `${to}/manifests/catalogues/${cat}.json`;
    if (at.has(src) && !at.has(dst)) add(dst, at.get(src));
  }

  if (files.length > 200) {
    return res.status(413).json({
      error: `that would copy ${files.length} files in one commit; promote fewer items at a time`,
    });
  }

  const what = slugs ? summary.join(', ') : `everything in ${from}`;
  const message = `Promote ${what} from ${from} to ${to}`.slice(0, 200);

  try {
    const sha = await commitFiles(files, message, []);
    res.json({ ok: true, commit: sha, promoted: summary, files: files.length, from, to });
  } catch (e) {
    res.status(502).json({ error: `the promotion was refused: ${e.message || e}` });
  }
}
