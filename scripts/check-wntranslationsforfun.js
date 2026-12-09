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

async function loadPlugin({ settings = {}, responses = {}, defaultPage } = {}) {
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
        return { NovelStatus: { Ongoing: 'Ongoing' } };
      if (name === '@libs/filterInputs')
        return { FilterTypes: { Picker: 'Picker' } };
      return require(name);
    },
    module,
    module.exports,
  );
  return { plugin: module.exports.default, requests, store };
}

async function parse({
  title,
  html,
  useFeedApi = true,
  fetchReleaseDates = true,
  chapterDiscovery = 'dynamic',
  lowResOnly = false,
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
      lowResOnly,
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

// Cover optimization, lazy missing-cover resolution, and progressive low-res -> full-res
const cdn = 'https://blogger.googleusercontent.com';
for (const [thumbnail, html, cover] of [
  [`${cdn}/img/a/id=s72-c`, '<p>Synopsis</p>', `${cdn}/img/a/id=s0`],
  [
    `${cdn}/img/b/id/s72-w434-h640-c/cover.jpg`,
    `<a href="${cdn}/img/b/id/s1200/cover.jpg"><img src="${cdn}/img/b/id/w434-h640/cover.jpg"></a>`,
    `${cdn}/img/b/id/s0/cover.jpg`,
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
    lowResOnly: false,
    webpImages: false,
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
    ? thumbnail.replace(/=s72-c$/, '=s0').replace(/\/s72[^/]*\//, '/s0/')
    : cover;
  assert.equal(popular[0]?.cover, expectedListCover);
  assert.deepEqual(searched, popular);
  assert.equal(listReqs[0], 'feeds/pages/summary');
}

// Default direct full-res WebP + showLatestNovels + parseChapter style/image controls
{
  const { plugin } = await loadPlugin({
    settings: {
      lowResOnly: false,
      webpImages: true,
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
          media$thumbnail: { url: `${cdn}/img/b/beta/s72-c/b.png` },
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

  const latest = await plugin.popularNovels(1, {
    showLatestNovels: true,
    filters: { type: { value: 'all' } },
  });
  assert.deepEqual(
    latest.map(n => n.name),
    ['[WN] Beta', '[LN] Alpha'],
  );
  assert.equal(latest[0].cover, `${cdn}/img/b/beta/s0-rw/b.png`);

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
      'src="https://blogger.googleusercontent.com/img/b/x/s0-rw/pic.png"',
    ),
  );
  assert.ok(!ch.html.includes('data-hd-src'));
  assert.ok(ch.html.includes('src="https://example.com/ext.jpg"'));
  assert.ok(ch.html.includes('loading="lazy"'));
  assert.ok(!ch.html.includes('<a '));
}

// Data saver (lowResOnly: true) stays at s360-rw list / s480-rw detail & chapter
{
  const { plugin } = await loadPlugin({
    settings: {
      lowResOnly: true,
      webpImages: true,
      chapterDiscovery: 'static',
      fetchReleaseDates: false,
    },
    responses: {
      'feeds/pages/summary': feed([
        {
          title: { $t: 'Series' },
          link: [{ rel: 'alternate', href: `${site}p/series.html` }],
          media$thumbnail: { url: `${cdn}/img/b/x/s72-c/cover.png` },
        },
      ]),
      'feeds/pages/default?path=/p/series.html': feed([
        {
          title: { $t: 'Series' },
          content: {
            $t: `<img src="${cdn}/img/b/x/s1600/cover.png">${link('Ch 1', 'c1')}`,
          },
        },
      ]),
      'feeds/posts/default?path=/2026/01/ch.html': feed([
        {
          title: { $t: 'Ch 1' },
          content: {
            $t: `<img src="${cdn}/img/b/x/s1600/pic.png">`,
          },
        },
      ]),
    },
  });
  const list = await plugin.popularNovels(1);
  assert.equal(list[0]?.cover, `${cdn}/img/b/x/s360-rw/cover.png`);
  const novel = await plugin.parseNovel('p/series.html');
  assert.equal(novel.cover, `${cdn}/img/b/x/s480-rw/cover.png`);
  const ch = await plugin.parseChapter('2026/01/ch.html');
  assert.ok(ch.html.includes('s480-rw/pic.png'));
  assert.ok(!ch.html.includes('data-hd-src'));
}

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

console.log(
  'WN Translations chapter-list, optimization, and settings regressions passed.',
);
