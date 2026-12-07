import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createGitLab, ipaCandidates } from '../scripts/lib/gitlab.mjs';
import { buildSource } from '../scripts/lib/store.mjs';
import { manifest } from './fixtures.mjs';

const WEB = 'https://gitlab.com/taurustweak/taurus';
const PKG = `${WEB}/-/package_files/1/download`;

// Shapes follow GitLab's API (GET /projects/:id/releases).
const gitlabRelease = (tag, released, links = [], extra = {}) => ({
  name: tag,
  tag_name: tag,
  description: `Notes for ${tag}`,
  created_at: released,
  released_at: released,
  upcoming_release: false,
  assets: { count: links.length, sources: [], links },
  ...extra,
});
const link = (name, url, extra = {}) => ({ id: 1, name, url, direct_asset_url: url, link_type: 'package', ...extra });

const headers = (map) => ({ get: (key) => map[key.toLowerCase()] ?? null });

/** A fetch that serves the API routes and answers HEAD with a size per URL. */
function fakeFetch({ releases = [], sizes = {}, rangeOnly = false } = {}) {
  const seen = [];
  const impl = async (url, init = {}) => {
    seen.push({ url, method: init.method ?? 'GET', headers: init.headers ?? {} });
    if (url.includes('/api/v4/projects/') && url.endsWith('/releases?per_page=100')) {
      return { ok: true, json: async () => releases };
    }
    if (url.includes('/api/v4/projects/')) {
      return {
        ok: true,
        json: async () => ({ description: 'A tweak', web_url: WEB, avatar_url: null, namespace: { avatar_url: 'https://x/a.png' } }),
      };
    }
    const size = sizes[url];
    if (size === undefined) return { ok: false, status: 404, headers: headers({}) };
    if (init.method === 'HEAD') {
      return rangeOnly
        ? { ok: false, status: 405, headers: headers({}) }
        : { ok: true, status: 200, headers: headers({ 'content-length': String(size) }) };
    }
    return { ok: true, status: 206, headers: headers({ 'content-range': `bytes 0-0/${size}` }), body: null };
  };
  impl.seen = seen;
  return impl;
}

describe('ipaCandidates', () => {
  it('takes IPA asset links, by link name or by file name in the URL', () => {
    const release = gitlabRelease('v1.0.0', '2026-11-01T00:00:00Z', [
      link('Taurus.ipa', `${PKG}/a`),
      link('Taurus iOS 16', 'https://gitlab.com/x/-/jobs/9/artifacts/raw/Taurus-16.ipa'),
      link('Debian package', `${PKG}/taurus.deb`),
    ]);
    assert.deepEqual(ipaCandidates(release, WEB), [
      { name: 'Taurus.ipa', url: `${PKG}/a` },
      { name: 'Taurus-16.ipa', url: 'https://gitlab.com/x/-/jobs/9/artifacts/raw/Taurus-16.ipa' },
    ]);
  });

  it('finds IPAs uploaded into the notes, with relative links made absolute', () => {
    const release = gitlabRelease('v1.0.0', '2026-11-01T00:00:00Z', [], {
      description: 'Get it: [Taurus.ipa](/uploads/abc123/Taurus.ipa) or [mirror](https://example.com/t.ipa) [src](/x.zip)',
    });
    assert.deepEqual(ipaCandidates(release, WEB), [
      { name: 'Taurus.ipa', url: `${WEB}/uploads/abc123/Taurus.ipa` },
      { name: 't.ipa', url: 'https://example.com/t.ipa' },
    ]);
  });

  it('lists a file once when the links and the notes both mention it', () => {
    const url = `${WEB}/uploads/abc/T.ipa`;
    const release = gitlabRelease('v1', '2026-11-01T00:00:00Z', [link('T.ipa', url)], {
      description: `[T.ipa](/uploads/abc/T.ipa)`,
    });
    assert.equal(ipaCandidates(release, WEB).length, 1);
  });
});

describe('createGitLab', () => {
  it('encodes the project path and sends the token only when there is one', async () => {
    const fetchImpl = fakeFetch();
    await createGitLab({ fetchImpl }).getRepo('taurustweak/taurus');
    await createGitLab({ fetchImpl, token: 'secret' }).getRepo('taurustweak/taurus');
    assert.equal(fetchImpl.seen[0].url, 'https://gitlab.com/api/v4/projects/taurustweak%2Ftaurus');
    assert.equal('PRIVATE-TOKEN' in fetchImpl.seen[0].headers, false);
    assert.equal(fetchImpl.seen[1].headers['PRIVATE-TOKEN'], 'secret');
  });

  it('answers repo info in GitHub\'s shape', async () => {
    const info = await createGitLab({ fetchImpl: fakeFetch() }).getRepo('a/b');
    assert.deepEqual(info, {
      description: 'A tweak',
      html_url: WEB,
      owner: { avatar_url: 'https://x/a.png' },
    });
  });

  it('turns releases into GitHub-shaped ones, sizing each IPA', async () => {
    const url = `${PKG}/new`;
    const fetchImpl = fakeFetch({
      releases: [gitlabRelease('v1.0.0', '2026-11-01T00:00:00Z', [link('Taurus.ipa', url)])],
      sizes: { [url]: 132_877_139 },
    });
    const [release] = await createGitLab({ fetchImpl }).getReleases('taurustweak/taurus');
    assert.deepEqual(release, {
      tag_name: 'v1.0.0',
      draft: false,
      prerelease: false,
      published_at: '2026-11-01T00:00:00Z',
      created_at: '2026-11-01T00:00:00Z',
      body: 'Notes for v1.0.0',
      assets: [{ name: 'Taurus.ipa', state: 'uploaded', size: 132_877_139, browser_download_url: url }],
    });
  });

  it('falls back to a one-byte ranged request when HEAD is refused', async () => {
    const url = `${PKG}/new`;
    const fetchImpl = fakeFetch({
      releases: [gitlabRelease('v1.0.0', '2026-11-01T00:00:00Z', [link('T.ipa', url)])],
      sizes: { [url]: 5000 },
      rangeOnly: true,
    });
    const [release] = await createGitLab({ fetchImpl }).getReleases('a/b');
    assert.equal(release.assets[0].size, 5000);
    assert.equal(fetchImpl.seen.at(-1).headers.Range, 'bytes=0-0');
  });

  it('only sizes the newest releases, and marks upcoming ones as prereleases', async () => {
    const urls = [1, 2, 3].map((n) => `${PKG}/${n}`);
    const fetchImpl = fakeFetch({
      releases: [
        gitlabRelease('v1', '2026-09-01T00:00:00Z', [link('a.ipa', urls[0])]),
        gitlabRelease('v3', '2026-11-01T00:00:00Z', [link('c.ipa', urls[2])]),
        gitlabRelease('v2', '2026-10-01T00:00:00Z', [link('b.ipa', urls[1])], { upcoming_release: true }),
      ],
      sizes: Object.fromEntries(urls.map((u) => [u, 10])),
    });
    const releases = await createGitLab({ fetchImpl }).getReleases('a/b', { limit: 1 });
    assert.deepEqual(releases.map((r) => [r.tag_name, r.assets.length, r.prerelease]), [
      ['v3', 1, false],
      ['v2', 0, true],
      ['v1', 0, false],
    ]);
  });

  it('fails loudly when a file\'s size can\'t be read', async () => {
    const fetchImpl = fakeFetch({
      releases: [gitlabRelease('v1', '2026-11-01T00:00:00Z', [link('T.ipa', `${PKG}/gone`)])],
    });
    await assert.rejects(createGitLab({ fetchImpl }).getReleases('a/b'), /could not read the size of .*gone \(HTTP 404\)/);
  });

  it('turns API errors into helpful messages', async () => {
    const make = (status) => createGitLab({ fetchImpl: async () => ({ ok: false, status }) });
    await assert.rejects(make(404).getRepo('a/b'), /GitLab 404 for \/projects\/a%2Fb \(does the project exist/);
    await assert.rejects(make(401).getRepo('a/b'), /set GITLAB_TOKEN/);
    await assert.rejects(make(500).getRepo('a/b'), /GitLab 500 for \/projects\/a%2Fb$/);
  });

  it('retries a 429, waiting as long as GitLab asks', async () => {
    const replies = [
      { ok: false, status: 429, headers: headers({ 'retry-after': '7' }) },
      { ok: false, status: 429, headers: headers({}) },
      { ok: true, status: 200, json: async () => ({ description: 'ok', web_url: WEB, avatar_url: 'a' }) },
    ];
    const waits = [];
    const client = createGitLab({ fetchImpl: async () => replies.shift(), sleep: async (ms) => waits.push(ms) });
    assert.equal((await client.getRepo('a/b')).description, 'ok');
    assert.deepEqual(waits, [7000, 10000]); // the header's 7s, then the 10s back-off
  });

  it('caps the wait at a minute and gives up after the retries', async () => {
    const waits = [];
    const client = createGitLab({
      fetchImpl: async () => ({ ok: false, status: 429, headers: headers({ 'retry-after': '600' }) }),
      sleep: async (ms) => waits.push(ms),
    });
    await assert.rejects(client.getRepo('a/b'), /GitLab 429 .*rate limited; set GITLAB_TOKEN/);
    assert.deepEqual(waits, [60000, 60000, 60000]);
  });

  it('feeds buildSource like a GitHub repo does', async () => {
    const url = `${PKG}/new`;
    const fetchImpl = fakeFetch({
      releases: [gitlabRelease('v9.10.9', '2026-11-08T08:00:00Z', [link('Taurus.ipa', url)])],
      sizes: { [url]: 132_877_139 },
    });
    const client = createGitLab({ fetchImpl });
    const source = {
      id: 'taurus',
      type: 'gitlab',
      name: 'Taurus',
      description: 'Spotify tweak.',
      repo: 'taurustweak/taurus',
      app: { name: 'Taurus', bundleIdentifier: 'com.spotify.client', iconURL: 'https://example.com/i.png' },
    };
    const built = buildSource(manifest, source, await client.getRepo(source.repo), await client.getReleases(source.repo));
    const [version] = built.apps[0].versions;
    assert.equal(version.version, '9.10.9');
    assert.equal(version.downloadURL, url);
    assert.equal(version.size, 132_877_139);
    assert.equal(built.website, WEB);
  });
});
