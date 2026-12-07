// A tiny GitLab REST client, the counterpart of github.mjs. It answers in GitHub's shapes
// (repo info and releases with `assets`), so store.mjs builds a source from either one.
// Takes `fetch` as a parameter so tests never touch the network.

const API = 'https://gitlab.com/api/v4';
const UA = { 'User-Agent': 'aiostore' };

// [label](target.ipa): how people attach a file to a release by uploading it into the notes.
const IPA_LINK = /\[([^\]]*)\]\(\s*([^)\s]+?\.ipa)(?:\s+"[^"]*")?\s*\)/gi;

const endsWithIpa = (text) => /\.ipa$/i.test(text ?? '');

function fileNameOf(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
  } catch {
    return '';
  }
}

/**
 * Every IPA a release points at, as `{ name, url }`: the release's asset links plus .ipa
 * links in its notes (GitLab uploads show up there as relative `/uploads/...` links).
 * `webUrl` is the project's page, e.g. https://gitlab.com/owner/name.
 */
export function ipaCandidates(release, webUrl) {
  const found = new Map(); // url -> name

  for (const link of release.assets?.links ?? []) {
    const url = link.direct_asset_url || link.url;
    const fileName = fileNameOf(url);
    if (!url || !(endsWithIpa(link.name) || endsWithIpa(fileName))) continue;
    found.set(url, endsWithIpa(link.name) ? link.name : fileName);
  }

  for (const [, label, target] of (release.description ?? '').matchAll(IPA_LINK)) {
    const url = /^https?:\/\//i.test(target) ? target : `${webUrl}/${target.replace(/^\/+/, '')}`;
    if (!found.has(url)) found.set(url, endsWithIpa(label) ? label : fileNameOf(url));
  }

  return [...found].map(([url, name]) => ({ name, url }));
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createGitLab({
  token,
  fetchImpl = fetch,
  apiBase = API,
  sleep = wait, // injectable so tests don't really wait
  retries = 3, // how many times to retry a 429
} = {}) {
  const headers = { ...UA, ...(token ? { 'PRIVATE-TOKEN': token } : {}) };
  const webBase = new URL(apiBase).origin;

  async function request(route) {
    for (let attempt = 0; ; attempt++) {
      const response = await fetchImpl(`${apiBase}${route}`, { headers });

      // gitlab.com throttles by IP, and CI runners share IPs. Wait as long as it asks (at most
      // a minute) or back off 5s, 10s, 20s, then give up with a message.
      if (response.status === 429 && attempt < retries) {
        const asked = Number(response.headers?.get('retry-after'));
        await sleep(Math.min(asked > 0 ? asked : 5 * 2 ** attempt, 60) * 1000);
        continue;
      }

      if (!response.ok) {
        const hint =
          response.status === 401 || response.status === 403
            ? ' (private project? set GITLAB_TOKEN)'
            : response.status === 404
              ? ' (does the project exist, and is it public?)'
              : response.status === 429
                ? ' (rate limited; set GITLAB_TOKEN to get a higher limit)'
                : '';
        throw new Error(`GitLab ${response.status} for ${route}${hint}`);
      }
      return response.json();
    }
  }

  /** The file's size in bytes. GitLab's API doesn't report it, so ask the file's host. */
  async function sizeOf(url) {
    const head = await fetchImpl(url, { method: 'HEAD', redirect: 'follow', headers });
    const length = Number(head.headers?.get('content-length'));
    if (head.ok && length > 0) return length;

    // Some hosts refuse HEAD; a one-byte ranged GET still reports the total.
    const probe = await fetchImpl(url, { redirect: 'follow', headers: { ...headers, Range: 'bytes=0-0' } });
    await probe.body?.cancel?.();
    const total = /\/(\d+)$/.exec(probe.headers?.get('content-range') ?? '')?.[1];
    const size = Number(total ?? probe.headers?.get('content-length'));
    if (!probe.ok || !(size > 0)) {
      throw new Error(`could not read the size of ${url} (HTTP ${probe.status})`);
    }
    return size;
  }

  const projectRoute = (project) => `/projects/${encodeURIComponent(project)}`;

  return {
    getRepo: async (project) => {
      const info = await request(projectRoute(project));
      return {
        description: info.description,
        html_url: info.web_url,
        owner: { avatar_url: info.avatar_url ?? info.namespace?.avatar_url ?? null },
      };
    },

    /**
     * Releases in GitHub's shape. Only the newest `limit` get their IPAs sized (one request
     * each), because that is all the generator keeps; older ones come back without assets.
     */
    getReleases: async (project, { limit = 10, includePrereleases = false } = {}) => {
      const list = await request(`${projectRoute(project)}/releases?per_page=100`);
      const webUrl = `${webBase}/${project}`;
      const date = (r) => Date.parse(r.released_at ?? r.created_at);
      const ordered = [...list].sort((a, b) => date(b) - date(a));
      const wanted = new Set(
        ordered.filter((r) => includePrereleases || !r.upcoming_release).slice(0, limit),
      );

      const out = [];
      for (const release of ordered) {
        const assets = [];
        if (wanted.has(release)) {
          for (const { name, url } of ipaCandidates(release, webUrl)) {
            assets.push({ name, state: 'uploaded', size: await sizeOf(url), browser_download_url: url });
          }
        }
        out.push({
          tag_name: release.tag_name,
          draft: false,
          prerelease: Boolean(release.upcoming_release),
          published_at: release.released_at ?? release.created_at,
          created_at: release.created_at,
          body: release.description ?? '',
          assets,
        });
      }
      return out;
    },
  };
}
