import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['plugins/multi/KaoriTranslation/index.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  packages: 'external',
  external: ['@libs/*'],
  alias: { '@nekori/plugin': './src/nekori/plugin.ts' },
});
const require = createRequire(import.meta.url);
const site = 'https://kaoritranslation.blogspot.com/';
const postPath = id => `2026/01/${id}.html`;
const post = (title, id, day, category) => ({
  title: { $t: title },
  link: [{ rel: 'alternate', href: site + postPath(id) }],
  published: { $t: `2026-01-0${day}T00:00:00Z` },
  ...(category ? { category } : {}),
});
const feed = (entry, total = entry.length, category) => ({
  feed: { entry, 'openSearch$totalResults': { $t: String(total) }, category },
});

async function loadPlugin({
  settings = {},
  responses = {},
  urlImpl = URL,
} = {}) {
  const module = { exports: {} };
  const requests = [];
  const store = new Map(Object.entries(settings));

  const fetchApi = async value => {
    const url = new URL(value);
    assert.equal(url.origin + '/', site);
    const path = url.pathname.slice(1);
    const start = url.searchParams.get('start-index');
    const qPath = url.searchParams.get('path');
    const key = url.searchParams.has('q')
      ? 'search'
      : qPath
        ? `${path}?path=${qPath}`
        : start && path.startsWith('feeds/posts/summary')
          ? `${decodeURIComponent(path)}:${start}`
          : path;
    requests.push(key);
    if (responses[key]) {
      return typeof responses[key] === 'string'
        ? new Response(responses[key])
        : Response.json(responses[key]);
    }
    return new Response(null, { status: 404 });
  };

  Function(
    'require',
    'module',
    'exports',
    'URL',
    outputFiles[0].text,
  )(
    name => {
      if (name === '@libs/fetch') return { fetchApi };
      if (name === '@libs/storage')
        return {
          storage: {
            get: k => store.get(k),
            set: (k, v) => store.set(k, v),
          },
        };
      if (name === '@libs/novelStatus')
        return {
          NovelStatus: {
            Ongoing: 'Ongoing',
            Completed: 'Completed',
            OnHiatus: 'OnHiatus',
            Cancelled: 'Cancelled',
          },
        };
      if (name === '@libs/filterInputs')
        return { FilterTypes: { Picker: 'Picker' } };
      return require(name);
    },
    module,
    module.exports,
    urlImpl,
  );
  return { plugin: module.exports.default, requests };
}

const cdn = 'https://blogger.googleusercontent.com';
const profileImg = `${cdn}/img/b/profile/s1600/kaoritranslation-Sharable-Profile.png`;
const bpCover = 'https://1.bp.blogspot.com/-abc/def/s1600/cover.jpg';

// 1. Catalog filtering, exclusions, caching, and showLatestNovels
{
  const { plugin, requests } = await loadPlugin({
    settings: {
      cacheTtlMinutes: '15',
    },
    responses: {
      'feeds/pages/summary': feed([
        {
          title: { $t: '[ENG] English Tale' },
          link: [{ rel: 'alternate', href: `${site}p/eng-tale.html` }],
          media$thumbnail: { url: `${cdn}/img/b/eng/s72-c/eng.png` },
        },
        {
          title: { $t: 'Indo Tale' },
          link: [{ rel: 'alternate', href: `${site}p/indo-tale.html` }],
          media$thumbnail: { url: `${cdn}/img/b/indo/s72-c/indo.png` },
        },
        {
          title: { $t: '[Manga] Skip Me' },
          link: [{ rel: 'alternate', href: `${site}p/manga.html` }],
        },
        {
          title: { $t: 'List Novel' },
          link: [{ rel: 'alternate', href: `${site}p/list-novel.html` }],
        },
      ]),
      'feeds/posts/summary:1': feed([
        post('Indo Tale Chapter 10', 'indo-10', 9, [{ term: 'Indo Tale' }]),
        post('[ENG] English Tale Chapter 2', 'eng-2', 8, [
          { term: 'English Tale' },
        ]),
      ]),
    },
  });

  const all = await plugin.popularNovels(1, {
    showLatestNovels: false,
    filters: { language: { value: 'all' } },
  });
  assert.deepEqual(
    all.map(n => n.name),
    ['[ENG] English Tale', 'Indo Tale'],
  );
  assert.ok(plugin.imageRequestInit?.headers?.Accept?.includes('image/webp'));
  assert.equal(all[0].cover, `${cdn}/img/b/eng/s0-rw-lo-l95-e365/eng.png`);

  const eng = await plugin.popularNovels(1, {
    showLatestNovels: false,
    filters: { language: { value: 'eng' } },
  });
  assert.deepEqual(
    eng.map(n => n.name),
    ['[ENG] English Tale'],
  );

  // searchNovels reuses cached summary catalog without extra network call
  const found = await plugin.searchNovels('indo', 1);
  assert.deepEqual(
    found.map(n => n.name),
    ['Indo Tale'],
  );
  assert.deepEqual(requests, ['feeds/pages/summary']);

  const latest = await plugin.popularNovels(1, {
    showLatestNovels: true,
    filters: { language: { value: 'all' } },
  });
  assert.deepEqual(
    latest.map(n => n.name),
    ['Indo Tale', '[ENG] English Tale'],
  );
}

// 2. parseNovel metadata (next-paragraph & inline), cover, dynamic merge, and parallel pagination (>150)
{
  const page1Entries = Array.from({ length: 150 }, (_, i) =>
    post(`Indo Tale Chapter ${155 - i}`, `ch-${155 - i}`, 1),
  );
  const page2Entries = Array.from({ length: 5 }, (_, i) =>
    post(`Indo Tale Chapter ${5 - i}`, `ch-${5 - i}`, 1),
  );

  const { plugin, requests } = await loadPlugin({
    settings: {
      imageFormat: 'webp-lossless',
      chapterDiscovery: 'dynamic',
      fetchReleaseDates: true,
    },
    responses: {
      'feeds/pages/default?path=/p/indo-tale.html': feed([
        {
          title: { $t: 'Indo Tale' },
          content: {
            $t: `<p><img src="${profileImg}"><img src="${bpCover}"></p>
<p><b>Genre:</b></p><p>Action, Fantasy</p>
<p><b>Author:</b> Author Name</p>
<p><b>Artist:</b></p><p>Artist Name</p>
<p><b>Status In COO:</b></p><p>Completed</p>
<p><b>Synopsis:</b></p><p>First line.</p><p>Second line.</p>
<p><a href="${site}2026/01/ch-1.html">Chapter 1</a></p>
<p><a href="${site}2026/01/ch-2.html">Chapter 2</a></p>`,
          },
        },
      ]),
      'feeds/posts/summary?path=/2026/01/ch-1.html': feed([
        {
          ...post('Indo Tale Chapter 1', 'ch-1', 1),
          category: [{ term: 'Indo Tale' }],
        },
      ]),
      'feeds/posts/summary/-/Indo Tale:1': feed(page1Entries, 155),
      'feeds/posts/summary/-/Indo Tale:151': feed(page2Entries, 155),
    },
  });

  const novel = await plugin.parseNovel('p/indo-tale.html');
  assert.equal(
    novel.cover,
    'https://1.bp.blogspot.com/-abc/def/s0-rw-e365/cover.jpg',
  );
  assert.equal(novel.author, 'Author Name');
  assert.equal(novel.artist, 'Artist Name');
  assert.equal(novel.genres, 'Action, Fantasy');
  assert.equal(novel.status, 'Completed');
  assert.equal(novel.summary, 'First line.\n\nSecond line.');
  assert.equal(novel.chapters?.length, 155);
  assert.equal(novel.chapters?.[0].path, '2026/01/ch-1.html');
  assert.equal(novel.chapters?.[154].path, '2026/01/ch-155.html');
  assert.ok(requests.includes('feeds/posts/summary/-/Indo Tale:151'));
}

// 3. parseChapter style cleanup, direct full-res, & image toggle
{
  const { plugin } = await loadPlugin({
    settings: {
      cleanChapterStyles: true,
      loadChapterImages: true,
    },
    responses: {
      'feeds/posts/default?path=/2026/01/ch-1.html': feed([
        {
          title: { $t: 'Ch 1' },
          content: {
            $t: '<p dir="ltr" style="line-height:1.5"><span style="font-family:Georgia;font-weight:700">Bold</span></p><div class="separator"><a href="https://blogger.googleusercontent.com/img/b/k/s1600/illus.png"><img src="https://blogger.googleusercontent.com/img/b/k/s1600/illus.png"></a></div><img src="https://blogger.googleusercontent.com/img/b/k/s1600/illus2.png"><div class="share-buttons">Share</div>',
          },
        },
      ]),
    },
  });
  const res = await plugin.parseChapter('2026/01/ch-1.html');
  assert.equal(res.state, 'ready');
  assert.ok(res.html.includes('<strong>Bold</strong>'));
  assert.ok(!res.html.includes('share-buttons'));
  assert.ok(!res.html.includes('font-family'));
  assert.ok(
    res.html.includes(
      'src="https://blogger.googleusercontent.com/img/b/k/s0-rw-lo-l95-e365/illus.png"',
    ),
  );
  assert.ok(!res.html.includes('data-hd-src'));
  assert.ok(res.html.includes('loading="eager"'));
  assert.ok(!res.html.includes('loading="lazy"'));
  assert.ok(!res.html.includes('<a '));
}

{
  const { plugin } = await loadPlugin({
    settings: { loadChapterImages: false },
    responses: {
      'feeds/posts/default?path=/2026/01/ch-1.html': feed([
        {
          title: { $t: 'Ch 1' },
          content: {
            $t: '<p>Body</p><img src="https://blogger.googleusercontent.com/img/b/k/s1600/illus.png">',
          },
        },
      ]),
    },
  });
  const res = await plugin.parseChapter('2026/01/ch-1.html');
  assert.ok(!res.html.includes('<img'));
  assert.ok(res.html.includes('<p>Body</p>'));
}

// 4. Broken React Native / Hermes URL shim must not leave s72-c thumbnails unrewritten
{
  class BrokenRNURL {
    constructor(u) {
      this.href = String(u);
      Object.defineProperties(this, {
        hostname: { get: () => '' },
        pathname: {
          get: () => '',
          set: () => {
            /* no-op on RN shim */
          },
        },
      });
    }
  }
  const { plugin } = await loadPlugin({
    urlImpl: BrokenRNURL,
    settings: { chapterDiscovery: 'static', fetchReleaseDates: false },
    responses: {
      'feeds/pages/summary': feed([
        {
          title: { $t: 'RN Img B' },
          link: [{ rel: 'alternate', href: `${site}p/b.html` }],
          media$thumbnail: { url: `${cdn}/img/b/b/s72-c/cover.png` },
        },
        {
          title: { $t: 'RN Img A' },
          link: [{ rel: 'alternate', href: `${site}p/a.html` }],
          media$thumbnail: { url: `${cdn}/img/a/a=s72-c` },
        },
        {
          title: { $t: 'LH Proxy Img' },
          link: [{ rel: 'alternate', href: `${site}p/lh.html` }],
          media$thumbnail: {
            url: 'https://lh3.googleusercontent.com/blogger_img_proxy/abc=s72-c',
          },
        },
      ]),
      'feeds/pages/default?path=/p/b.html': feed([
        {
          title: { $t: 'RN Img B' },
          content: {
            $t: `<img src="../covers/actual.jpg"><a href="${site}2026/01/c1.html">Ch 1</a>`,
          },
        },
      ]),
    },
  });
  const list = await plugin.popularNovels(1);
  assert.equal(list[0].cover, `${cdn}/img/b/b/s0-rw-lo-l95-e365/cover.png`);
  assert.equal(list[1].cover, `${cdn}/img/a/a=s0-rw-lo-l95-e365`);
  assert.equal(
    list[2].cover,
    'https://lh3.googleusercontent.com/blogger_img_proxy/abc=s0-rw-lo-l95-e365',
  );
  const novel = await plugin.parseNovel('p/b.html');
  assert.equal(novel.cover, `${site}covers/actual.jpg`);
}

console.log(
  'Kaori Translation chapter-list, optimization, and settings regressions passed.',
);
