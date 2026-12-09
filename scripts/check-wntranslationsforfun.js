import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: ['plugins/english/WNTranslationsForFun/index.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  packages: 'external',
  external: ['@libs/*'],
  alias: { '@nekori/plugin': './src/nekori/plugin.ts' },
});
const require = createRequire(import.meta.url);
const site = 'https://wntranslationsforfun.blogspot.com/';
const postPath = id => `2026/01/${id}.html`;
const post = (title, id, day, origin = site, category) => ({
  title: { $t: title },
  link: [{ rel: 'alternate', href: origin + postPath(id) }],
  published: { $t: `2026-01-0${day}T00:00:00Z` },
  ...(category ? { category } : {}),
});
const feed = (entry, total = entry.length, category) => ({
  feed: { entry, 'openSearch$totalResults': { $t: String(total) }, category },
});

async function loadPlugin({
  settings = {},
  responses = {},
  defaultPage,
  urlImpl = URL,
} = {}) {
  const module = { exports: {} };
  const requests = [];
  const store = new Map(Object.entries(settings));
  let setCalls = 0;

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
      const val =
        typeof responses[key] === 'function'
          ? await responses[key](value)
          : responses[key];
      return typeof val === 'string' ? new Response(val) : Response.json(val);
    }
    if (path === 'feeds/pages/default' && defaultPage) {
      return Response.json(feed([defaultPage]));
    }
    if (path === 'p/series.html' && defaultPage) {
      return new Response(
        `<h1 class="post-title">${defaultPage.title.$t}</h1><div id="reader-content">${defaultPage.content.$t}</div>`,
      );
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
            set: (k, v) => {
              setCalls += 1;
              store.set(k, v);
            },
          },
        };
      if (name === '@libs/novelStatus')
        return { NovelStatus: { Ongoing: 'Ongoing' } };
      if (name === '@libs/filterInputs')
        return { FilterTypes: { Picker: 'Picker' } };
      return require(name);
    },
    module,
    module.exports,
    urlImpl,
  );
  return {
    plugin: module.exports.default,
    requests,
    store,
    getSetCalls: () => setCalls,
  };
}

async function parse({
  title,
  html,
  useFeedApi = true,
  fetchReleaseDates = true,
  chapterDiscovery = 'dynamic',
  imageFormat,
  webpImages = false,
  responses = {},
  thumbnail,
  list = false,
}) {
  const defaultPage = {
    title: { $t: title },
    content: { $t: html },
    link: [{ rel: 'alternate', href: `${site}p/series.html` }],
    ...(thumbnail ? { media$thumbnail: { url: thumbnail } } : {}),
  };
  const pageSummaryKey = 'feeds/pages/summary';
  const mergedResponses = {
    [pageSummaryKey]: feed([
      {
        title: { $t: title },
        link: [{ rel: 'alternate', href: `${site}p/series.html` }],
        ...(thumbnail ? { media$thumbnail: { url: thumbnail } } : {}),
      },
    ]),
    ...responses,
  };
  const { plugin, requests } = await loadPlugin({
    settings: {
      useFeedApi,
      fetchReleaseDates,
      chapterDiscovery,
      ...(imageFormat ? { imageFormat } : {}),
      webpImages,
    },
    responses: mergedResponses,
    defaultPage,
  });

  if (list) {
    const [popular, search] = await Promise.all([
      plugin.popularNovels(1),
      plugin.searchNovels(title, 1),
    ]);
    return { popular, search, requests };
  }
  const { chapters, cover } = await plugin.parseNovel('p/series.html');
  return { chapters, cover, requests };
}

const categories = 'feeds/posts/summary';
const assassin = `${categories}/-/Assassin pride`;
const prologue = post('Assassins Pride Volume 1 Prologue', 'prologue', 1);
const later = post('Assassin Pride Volume 1 Chapter 2', 'ch2', 2);
const { chapters, requests } = await parse({
  title: 'Assassin Pride',
  html: '<p>Synopsis</p>',
  responses: {
    [categories]: feed([], 0, [{ term: 'Assassin pride' }]),
    [`${assassin}:1`]: feed([later], 4),
    [`${assassin}:2`]: feed(
      [prologue, later, post('Some Other Novel Chapter 8', 'other', 3)],
      4,
    ),
  },
});
assert.deepEqual(requests, [
  'feeds/pages/default?path=/p/series.html',
  categories,
  `${assassin}:1`,
  `${assassin}:2`,
]);
assert.deepEqual(
  chapters.map(ch => [ch.path, ch.chapterNumber, ch.releaseTime]),
  [
    [postPath('prologue'), 1, prologue.published.$t],
    [postPath('ch2'), 2, later.published.$t],
  ],
);

// Sparse TOC + legacy useFeedApi: false + fetchReleaseDates: false
const link = (name, id) => `<a href="${site}${postPath(id)}">${name}</a>`;
const sparse = await parse({
  title: 'Example Tale: A Subtitle (WN)',
  html: link('Chapter 1', 'one'),
  useFeedApi: false,
  fetchReleaseDates: false,
  responses: {
    [categories]: feed([], 0, [{ term: '[WN] Example Tale' }]),
    [`${categories}/-/[WN] Example Tale:1`]: feed([
      post('Example Tale: A Subtitle Chapter 2', 'two', 2),
      post('Example Tale: A Subtitle Chapter 1', 'one', 1),
    ]),
  },
});
assert.deepEqual(
  sparse.chapters.map(ch => [ch.path, ch.releaseTime]),
  [
    [postPath('one'), '2026-01-01'],
    [postPath('two'), '2026-01-01'],
  ],
);

// Search query fallback when no label matches
const search = await parse({
  title: 'The Long Example Title',
  html: '',
  responses: {
    search: feed([
      post('The Long Example Title v1c1', 'search', 1),
      post('The Long Example Title v1c2', 'foreign', 2, 'https://example.com/'),
      post('A Different Example v1c1', 'wrong', 3),
    ]),
  },
});
assert.deepEqual(
  search.chapters.map(ch => ch.path),
  [postPath('search')],
);

// Static-only mode skips live feed requests
const staticToc = await parse({
  title: 'Complete TOC',
  html: link('First', 'first') + link('Second', 'second'),
  chapterDiscovery: 'static',
  fetchReleaseDates: false,
  responses: {},
});
assert.deepEqual(staticToc.requests, [
  'feeds/pages/default?path=/p/series.html',
]);
assert.deepEqual(
  staticToc.chapters.map(ch => ch.name),
  ['First', 'Second'],
);

// Dynamic mode merges newly posted chapters onto a multi-link static TOC
const mergedDynamic = await parse({
  title: 'Ongoing Tale',
  html: link('Chapter 1', 'one') + link('Chapter 2', 'two'),
  chapterDiscovery: 'dynamic',
  fetchReleaseDates: true,
  responses: {
    [`${categories}?path=/2026/01/one.html`]: feed([
      {
        ...post('Ongoing Tale Chapter 1', 'one', 1),
        category: [{ term: 'WN' }, { term: 'Ongoing Tale' }],
      },
    ]),
    [`${categories}/-/Ongoing Tale:1`]: feed([
      post('Ongoing Tale Chapter 3', 'three', 3),
      post('Ongoing Tale Chapter 2', 'two', 2),
      post('Ongoing Tale Chapter 1', 'one', 1),
    ]),
  },
});
assert.deepEqual(
  mergedDynamic.chapters.map(ch => ch.path),
  ['one', 'two', 'three'].map(postPath),
);

// Explicit data-series-label
const explicit = await parse({
  title: 'Example Tale',
  html: `<div data-series-label="Alias"></div>${link('Second', 'second')}${link('First', 'first')}`,
  responses: {
    [`${categories}/-/Alias:1`]: feed(
      [post('Example Tale Chapter 3', 'third', 3)],
      2,
    ),
  },
});
assert.deepEqual(explicit.requests, [
  'feeds/pages/default?path=/p/series.html',
  `${categories}/-/Alias:1`,
  `${categories}/-/Alias:2`,
]);
assert.deepEqual(
  explicit.chapters.map(ch => ch.path),
  ['second', 'first', 'third'].map(postPath),
);

// Cover optimization, lazy missing-cover resolution, and full-res formats
const cdn = 'https://blogger.googleusercontent.com';
for (const [thumbnail, html, cover] of [
  [`${cdn}/img/a/id=s72-c`, '<p>Synopsis</p>', `${cdn}/img/a/id=s0-e365`],
  [
    `${cdn}/img/b/id/s72-w434-h640-c/cover.jpg`,
    `<a href="${cdn}/img/b/id/s1200/cover.jpg"><img src="${cdn}/img/b/id/w434-h640/cover.jpg"></a>`,
    `${cdn}/img/b/id/s0-e365/cover.jpg`,
  ],
  [
    undefined,
    '<img src="/transparent.gif" data-src="//example.com/s72/cover.jpg?w=721">',
    'https://example.com/s72/cover.jpg?w=721',
  ],
  [
    `${cdn}/img/a/different=s72-c`,
    '<img src="../covers/actual.jpg">',
    `${site}covers/actual.jpg`,
  ],
  [
    undefined,
    '<img src="data:image/gif;base64,R0lGODlh"><p>No cover</p>',
    undefined,
  ],
]) {
  const fixture = {
    title: 'Cover Fixture',
    html: html + link('First', 'first') + link('Second', 'second'),
    thumbnail,
    chapterDiscovery: 'static',
    fetchReleaseDates: false,
    webpImages: false, // Legacy setting without imageFormat -> raw (s0-e365)
    responses: {},
  };
  assert.equal((await parse(fixture)).cover, cover);
  if (!thumbnail || html.includes('<img')) {
    assert.equal((await parse({ ...fixture, useFeedApi: false })).cover, cover);
  }
  const {
    popular,
    search: searched,
    requests: listReqs,
  } = await parse({
    ...fixture,
    list: true,
  });
  assert.equal(popular[0]?.name, fixture.title);
  const expectedListCover = thumbnail
    ? thumbnail
        .replace(/=s72-c$/, '=s0-e365')
        .replace(/\/s72[^/]*\//, '/s0-e365/')
    : cover;
  assert.equal(popular[0]?.cover, expectedListCover);
  assert.deepEqual(searched, popular);
  assert.equal(listReqs[0], 'feeds/pages/summary');
}

// Default imageFormat ('webp-q95' -> s0-rw-lo-l95-e365), webp-lossless, imageRequestInit, showLatestNovels
{
  const { plugin } = await loadPlugin({
    settings: {
      cleanChapterStyles: true,
      loadChapterImages: true,
    },
    responses: {
      'feeds/pages/summary': feed([
        {
          title: { $t: '[LN] Alpha' },
          link: [{ rel: 'alternate', href: `${site}p/alpha.html` }],
          media$thumbnail: { url: `${cdn}/img/b/alpha/s72-c/a.png` },
        },
        {
          title: { $t: '[WN] Beta' },
          link: [{ rel: 'alternate', href: `${site}p/beta.html` }],
          media$thumbnail: { url: `${cdn}/img/a/beta=s72-c` },
        },
      ]),
      [`${categories}:1`]: feed([
        post('[WN] Beta Chapter 5', 'b5', 5, site, [{ term: 'Beta' }]),
        post('[LN] Alpha Chapter 2', 'a2', 2, site, [{ term: 'Alpha' }]),
      ]),
      'feeds/posts/default?path=/2026/01/ch.html': feed([
        {
          title: { $t: 'Ch 1' },
          content: {
            $t: '<p dir="ltr" id="docs-internal-guid-123" style="font-size:14pt;text-align:center"><span style="font-family:Arial;font-style:italic">Hello</span></p><div class="separator"><a href="https://blogger.googleusercontent.com/img/b/x/s1600/pic.png"><img src="https://blogger.googleusercontent.com/img/b/x/s1600/pic.png" border="0"></a></div><img src="https://example.com/ext.jpg"><p>&nbsp;</p>',
          },
        },
      ]),
    },
  });

  assert.ok(plugin.imageRequestInit?.headers?.Accept?.includes('image/webp'));

  const latest = await plugin.popularNovels(1, {
    showLatestNovels: true,
    filters: { type: { value: 'all' } },
  });
  assert.deepEqual(
    latest.map(n => n.name),
    ['[WN] Beta', '[LN] Alpha'],
  );
  assert.equal(latest[0].cover, `${cdn}/img/a/beta=s0-rw-lo-l95-e365`);
  assert.equal(latest[1].cover, `${cdn}/img/b/alpha/s0-rw-lo-l95-e365/a.png`);

  const lnOnly = await plugin.popularNovels(1, {
    showLatestNovels: false,
    filters: { type: { value: 'ln' } },
  });
  assert.deepEqual(
    lnOnly.map(n => n.name),
    ['[LN] Alpha'],
  );

  const ch = await plugin.parseChapter('2026/01/ch.html');
  assert.equal(ch.state, 'ready');
  assert.ok(ch.html.includes('<em>Hello</em>'));
  assert.ok(!ch.html.includes('docs-internal-guid'));
  assert.ok(!ch.html.includes('font-family'));
  assert.ok(ch.html.includes('style="text-align:center"'));
  assert.ok(
    ch.html.includes(
      'src="https://blogger.googleusercontent.com/img/b/x/s0-rw-lo-l95-e365/pic.png"',
    ),
  );
  assert.ok(!ch.html.includes('data-hd-src'));
  assert.ok(ch.html.includes('src="https://example.com/ext.jpg"'));
  assert.ok(ch.html.includes('loading="eager"'));
  assert.ok(!ch.html.includes('loading="lazy"'));
  assert.ok(!ch.html.includes('<a '));
}

// webp-lossless (s0-rw-e365) + idempotent composite token rewrite
{
  const { plugin } = await loadPlugin({
    settings: { imageFormat: 'webp-lossless' },
    responses: {
      'feeds/pages/summary': feed([
        {
          title: { $t: 'Lossless' },
          link: [{ rel: 'alternate', href: `${site}p/l.html` }],
          media$thumbnail: {
            url: `${cdn}/img/b/l/s0-rw-lo-l95-e365/cover.png`,
          },
        },
      ]),
    },
  });
  const list = await plugin.popularNovels(1);
  assert.equal(list[0].cover, `${cdn}/img/b/l/s0-rw-e365/cover.png`);
}

// Expired cache refreshes inline before returning (flushing to Nekori storage) and falls back to stale cache if refresh fails
{
  const staleStore = {
    cacheTtlMinutes: '15',
    __cache_catalog_v3: {
      entries: [
        {
          name: 'Cached Novel',
          path: 'p/cached.html',
          rawCover: `${cdn}/img/b/cached/s72-c/c.png`,
          coverChecked: true,
          updatedMs: 1,
        },
      ],
      fetchedAt: Date.now() - 3_600_000,
    },
  };
  const { plugin, requests, store } = await loadPlugin({
    settings: staleStore,
    responses: {
      'feeds/pages/summary': feed([
        {
          title: { $t: 'Cached Novel' },
          link: [{ rel: 'alternate', href: `${site}p/cached.html` }],
        },
        {
          title: { $t: 'Added Novel' },
          link: [{ rel: 'alternate', href: `${site}p/added.html` }],
          media$thumbnail: { url: `${cdn}/img/b/added/s72-c/a.png` },
        },
      ]),
    },
  });
  const refreshed = await plugin.popularNovels(1);
  assert.deepEqual(
    refreshed.map(n => n.name),
    ['Cached Novel', 'Added Novel'],
  );
  assert.equal(
    refreshed[0].cover,
    `${cdn}/img/b/cached/s0-rw-lo-l95-e365/c.png`,
  );
  assert.equal(
    refreshed[1].cover,
    `${cdn}/img/b/added/s0-rw-lo-l95-e365/a.png`,
  );
  assert.deepEqual(requests, ['feeds/pages/summary']);
  assert.equal(store.get('__cache_catalog_v3').entries.length, 2);

  // Subsequent call within TTL hits memory cache with 0 network requests
  const second = await plugin.popularNovels(1);
  assert.equal(second.length, 2);
  assert.equal(requests.length, 1);

  // Offline / failed refresh falls back to stale stored entries
  const { plugin: offlinePlugin } = await loadPlugin({
    settings: staleStore,
    responses: {},
  });
  const fallback = await offlinePlugin.popularNovels(1);
  assert.equal(fallback[0].name, 'Cached Novel');
  assert.equal(
    fallback[0].cover,
    `${cdn}/img/b/cached/s0-rw-lo-l95-e365/c.png`,
  );

  // cacheTtlMinutes='0' bypasses cache completely
  const { plugin: noCachePlugin, requests: noCacheReqs } = await loadPlugin({
    settings: { ...staleStore, cacheTtlMinutes: '0' },
    responses: {
      'feeds/pages/summary': feed([
        {
          title: { $t: 'Fresh Novel' },
          link: [{ rel: 'alternate', href: `${site}p/fresh.html` }],
          media$thumbnail: { url: `${cdn}/img/b/fresh/s72-c/f.png` },
        },
      ]),
    },
  });
  const fresh = await noCachePlugin.popularNovels(1);
  assert.equal(fresh[0].name, 'Fresh Novel');
  assert.deepEqual(noCacheReqs, ['feeds/pages/summary']);
}

// Missing-cover lookup resolves before return, batches storage write once, and persists coverChecked
{
  const sharedSettings = { cacheTtlMinutes: '15' };
  const { plugin, store, getSetCalls } = await loadPlugin({
    settings: sharedSettings,
    responses: {
      'feeds/pages/summary': feed([
        {
          title: { $t: 'Resolved Cover' },
          link: [{ rel: 'alternate', href: `${site}p/resolved.html` }],
        },
        {
          title: { $t: 'No Cover' },
          link: [{ rel: 'alternate', href: `${site}p/nocover.html` }],
        },
      ]),
      'feeds/pages/default?path=/p/resolved.html': async () => {
        await new Promise(r => setTimeout(r, 50));
        return feed([
          {
            title: { $t: 'Resolved Cover' },
            content: {
              $t: `<img src="${cdn}/img/b/res/s1600/r.png"><p>Synopsis</p>`,
            },
          },
        ]);
      },
      'feeds/pages/default?path=/p/nocover.html': async () => {
        await new Promise(r => setTimeout(r, 50));
        return feed([
          {
            title: { $t: 'No Cover' },
            content: { $t: '<p>Text only</p>' },
          },
        ]);
      },
    },
  });
  const list = await plugin.popularNovels(1);
  assert.equal(list[0].name, 'Resolved Cover');
  assert.equal(list[0].cover, `${cdn}/img/b/res/s0-rw-lo-l95-e365/r.png`);
  assert.equal(list[1].name, 'No Cover');
  assert.equal(list[1].cover, undefined);
  // 1 write from refreshCatalog + 1 batched write from resolveMissingCovers
  assert.equal(getSetCalls(), 2);

  // Fresh instance reading persisted storage skips both lookups
  const persisted = Object.fromEntries(store.entries());
  const { plugin: warmPlugin, requests: warmReqs } = await loadPlugin({
    settings: persisted,
    responses: {},
  });
  const warmList = await warmPlugin.popularNovels(1);
  assert.equal(warmList[0].cover, `${cdn}/img/b/res/s0-rw-lo-l95-e365/r.png`);
  assert.equal(warmList[1].cover, undefined);
  assert.deepEqual(warmReqs, []);
}

// loadChapterImages: false strips chapter images

{
  const { plugin } = await loadPlugin({
    settings: { loadChapterImages: false },
    responses: {
      'feeds/posts/default?path=/2026/01/ch.html': feed([
        {
          title: { $t: 'Ch 1' },
          content: {
            $t: '<p>Text</p><div class="separator"><img src="https://blogger.googleusercontent.com/img/b/x/s1600/pic.png"></div>',
          },
        },
      ]),
    },
  });
  const ch = await plugin.parseChapter('2026/01/ch.html');
  assert.ok(!ch.html.includes('<img'));
  assert.ok(ch.html.includes('<p>Text</p>'));
}

// Broken React Native / Hermes URL shim must not leave s72-c thumbnails unrewritten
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
            $t: `<img src="../covers/actual.jpg">${link('Ch 1', 'c1')}`,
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
  'WN Translations chapter-list, optimization, and settings regressions passed.',
);
