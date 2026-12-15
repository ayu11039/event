(() => {
  'use strict';

  const PAGE_SIZE = 15;
  const state = {
    userId: '',
    year: new Date().getFullYear(),
    data: null,
    filter: 'attended',
    search: '',
    page: 1,
    loading: false
  };

  const $ = (id) => document.getElementById(id);
  const form = $('lookup-form');
  const idInput = $('user-id');
  const button = $('load-button');
  const statusBox = $('status');
  const results = $('results');
  const yearSelect = $('year-select');

  function todayInJapan() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  }

  function isAttended(event) {
    return String(event.date || '') < todayInJapan();
  }

  function safeText(value, fallback = '—') {
    const text = String(value ?? '').trim();
    return text || fallback;
  }

  function normalizeInput(value) {
    let input = String(value || '').trim();
    const match = input.match(/^https?:\/\/(?:www\.)?eventernote\.com\/users\/([^/?#]+)/i);
    if (match) input = match[1];
    return input;
  }

  function showStatus(message, kind = '') {
    statusBox.hidden = !message;
    statusBox.className = `status ${kind}`.trim();
    statusBox.textContent = message;
  }

  function setLoading(loading, message = '') {
    state.loading = loading;
    button.disabled = loading;
    button.querySelector('span').textContent = loading ? '取得しています…' : '年間記録をまとめる';
    showStatus(message, loading ? 'loading' : '');
  }

  const EVENTERNOTE = 'https://www.eventernote.com';
  const CORS_PROXY = 'https://proxy.cors.dev/';
  const requestCache = new Map();
  let lastRequestAt = 0;

  const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();

  async function fetchPage(url) {
    const cached = requestCache.get(url);
    if (cached) return cached;
    const wait = Math.max(0, 750 - (Date.now() - lastRequestAt));
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    lastRequestAt = Date.now();
    let response;
    try {
      response = await fetch(CORS_PROXY + url, { credentials: 'omit', cache: 'no-store' });
    } catch {
      throw new Error('データ取得用の中継サービスに接続できませんでした。時間をおいて再度お試しください。');
    }
    if (!response.ok) {
      if (response.status === 404) throw new Error('プロフィールまたはイベントページが見つかりません。');
      if (response.status === 403 || response.status === 429) throw new Error('イベンターノートまたは中継サービスから一時的にアクセスが制限されました。時間をおいてください。');
      throw new Error(`イベンターノートの読み込みに失敗しました（HTTP ${response.status}）。`);
    }
    const html = await response.text();
    if (!html || html.length < 100) throw new Error('取得したページの内容が空でした。');
    requestCache.set(url, html);
    return html;
  }

  function parseProfile(html, userId) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const title = clean(doc.title?.textContent);
    let displayName = userId;
    const titleMatch = title.match(/^(.+?)の参加イベント一覧/);
    if (titleMatch) displayName = clean(titleMatch[1]);
    if (displayName === userId) {
      for (const heading of doc.querySelectorAll('h1,h2,h3')) {
        const match = clean(heading.textContent).match(/([^\\s]+)さんの参加イベント一覧/);
        if (match) { displayName = match[1]; break; }
      }
    }
    const pageText = clean(doc.body?.textContent);
    const totalMatch = pageText.match(/参加イベント一覧\\s*[（(]\\s*(\\d+)/);
    const months = {};
    const years = new Set();
    for (const anchor of doc.querySelectorAll('a[href]')) {
      const href = anchor.getAttribute('href') || '';
      if (!href.includes('year=')) continue;
      const parsed = new URL(href, EVENTERNOTE);
      const year = Number(parsed.searchParams.get('year'));
      if (!Number.isInteger(year) || year < 2000 || year > 2100) continue;
      years.add(year);
      if (parsed.searchParams.has('month')) {
        const month = Number(parsed.searchParams.get('month'));
        const count = clean(anchor.textContent).match(/\\d+/);
        if (month >= 1 && month <= 12 && count) months[`${year}-${month}`] = Number(count[0]);
      }
    }
    return { display_name: displayName, total: totalMatch ? Number(totalMatch[1]) : null, years: [...years].sort((a,b) => b-a), months };
  }

  function parseEventPage(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const found = [];
    for (const heading of doc.querySelectorAll('h4 a[href], h3 a[href]')) {
      const href = new URL(heading.getAttribute('href'), EVENTERNOTE).href;
      const idMatch = href.match(/\\/events\\/(\\d+)/);
      const title = clean(heading.textContent);
      if (!idMatch || !title) continue;
      let node = heading;
      let blockText = '';
      for (let depth = 0; depth < 8; depth++) {
        node = node.parentElement;
        if (!node) break;
        const candidate = clean(node.textContent);
        if (/20\\d{2}-\\d{2}-\\d{2}/.test(candidate) && (candidate.includes('会場') || candidate.includes('開演'))) {
          blockText = candidate;
          break;
        }
      }
      if (!blockText || !node) continue;
      const dateMatch = blockText.match(/(20\\d{2})-(\\d{2})-(\\d{2})/);
      if (!dateMatch) continue;
      const date = dateMatch.slice(1).join('-');
      const venueMatch = blockText.match(/会場\\s*[:：]\\s*(.+?)(?=\\s+開場|\\s+開演|\\s+終演|\\s+出演者|$)/);
      const timeMatch = blockText.match(/開場\\s*([^\\s]+).*?開演\\s*([^\\s]+).*?終演\\s*([^\\s]+)/);
      const performers = [];
      for (const link of node.querySelectorAll('a[href]')) {
        const path = new URL(link.getAttribute('href'), EVENTERNOTE).pathname;
        if (!path.includes('/actors/') && !path.includes('/artists/')) continue;
        const name = clean(link.textContent);
        if (name && !performers.includes(name)) performers.push(name);
      }
      const id = idMatch[1];
      found.push({ id, date, title, venue: venueMatch ? clean(venueMatch[1]) : '', open: timeMatch ? timeMatch[1] : '', start: timeMatch ? timeMatch[2] : '', end: timeMatch ? timeMatch[3] : '', who: performers, url: `${EVENTERNOTE}/events/${id}` });
    }
    return found;
  }

  function maxPage(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    let max = 1;
    for (const anchor of doc.querySelectorAll('a[href]')) {
      const url = new URL(anchor.getAttribute('href'), EVENTERNOTE);
      const page = Number(url.searchParams.get('page') || 1);
      if (Number.isInteger(page)) max = Math.max(max, page);
    }
    return Math.min(max, 40);
  }

  async function fetchYear(userId, year) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(userId)) throw new Error('ユーザーIDの形式を確認してください。');
    const profileUrl = `${EVENTERNOTE}/users/${encodeURIComponent(userId)}/events`;
    const profile = parseProfile(await fetchPage(profileUrl), userId);
    if (!profile.years.length) profile.years = [new Date().getFullYear()];
    const availableYears = profile.years;
    if (availableYears.length && !availableYears.includes(Number(year)) &&
        (Number(year) < Math.min(...availableYears) || Number(year) > Math.max(...availableYears))) {
      return { user_id: userId, display_name: profile.display_name, year, available_years: availableYears,
        profile_total: profile.total, events: [], warnings: [], source_url: profileUrl };
    }

    const eventsById = new Map();
    const warnings = [];
    let requestCount = 0;
    const months = Array.from({ length: 12 }, (_, i) => i + 1)
      .filter((month) => (profile.months[`${year}-${month}`] || 0) > 0);
    for (const month of months) {
      if (requestCount >= 120) {
        warnings.push('取得ページ数の安全上限に達したため、一部の月を省略しました。');
        break;
      }
      const makeUrl = (page) => {
        const url = new URL(`${EVENTERNOTE}/users/${encodeURIComponent(userId)}/events/`);
        url.searchParams.set('year', year);
        url.searchParams.set('month', month);
        if (page > 1) url.searchParams.set('page', page);
        return url.href;
      };
      const firstHtml = await fetchPage(makeUrl(1));
      requestCount++;
      parseEventPage(firstHtml).forEach((event) => eventsById.set(event.id, event));
      const expected = profile.months[`${year}-${month}`] || 0;
      const pages = Math.min(40, Math.max(maxPage(firstHtml), Math.ceil(expected / 30)));
      if (Math.ceil(expected / 30) > 40) warnings.push(`${month}月は件数が非常に多いため、先頭40ページまで取得します。`);
      for (let page = 2; page <= pages; page++) {
        if (requestCount >= 120) {
          warnings.push('取得ページ数の安全上限に達したため、残りのページを省略しました。');
          break;
        }
        const html = await fetchPage(makeUrl(page));
        requestCount++;
        const pageEvents = parseEventPage(html);
        const before = eventsById.size;
        pageEvents.forEach((event) => eventsById.set(event.id, event));
        if (!pageEvents.length || eventsById.size === before) break;
      }
      const monthCount = [...eventsById.values()].filter((event) => event.date.startsWith(`${year}-${String(month).padStart(2,'0')}-`)).length;
      if (monthCount !== expected) warnings.push(`${month}月はサイト表示の件数（${expected}件）と取得件数（${monthCount}件）が一致しません。`);
    }
    const events = [...eventsById.values()].sort((a,b) => (b.date + b.title).localeCompare(a.date + a.title));
    return { user_id: userId, display_name: profile.display_name, year: Number(year), available_years: availableYears,
      profile_total: profile.total, events, event_count: events.length, warnings: [...new Set(warnings)],
      source_url: profileUrl, updated_at: new Date().toISOString(), request_count: requestCount };
  }
  async function load(userId, year) {
    if (state.loading) return;
    setLoading(true, 'イベンターノートの公開記録を確認しています。年内のイベントを月ごとに取得します…');
    try {
      let data = await fetchYear(userId, year);
      // If the current calendar year has no events yet, open the latest year that does.
      if (!data.events.length && !(data.available_years || []).map(Number).includes(Number(year))) {
        const fallbackYear = (data.available_years || []).map(Number).filter((item) => item <= Number(year)).sort((a, b) => b - a)[0];
        if (fallbackYear) data = await fetchYear(userId, fallbackYear);
      }
      state.userId = data.user_id || userId;
      state.year = Number(data.year) || year;
      state.data = data;
      state.page = 1;
      state.search = '';
      $('event-search').value = '';
      $('profile-name').textContent = safeText(data.display_name, data.user_id);
      $('profile-link').href = data.source_url || `https://www.eventernote.com/users/${encodeURIComponent(state.userId)}`;
      populateYears(data.available_years || [], state.year);
      renderAll();
      results.hidden = false;
      setLoading(false, `${state.year}年のデータを取得しました。`);
      setTimeout(() => { if (statusBox.textContent.includes('データを取得しました')) statusBox.hidden = true; }, 3500);
      if (window.location.hash !== '#summary') {
        $('summary').scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } catch (error) {
      setLoading(false, error.message || '取得に失敗しました。');
      statusBox.classList.add('error');
    }
  }

  function populateYears(years, selectedYear) {
    const cleanYears = [...new Set(years.map(Number).filter((year) => year >= 2000 && year <= 2100))].sort((a, b) => b - a);
    if (!cleanYears.includes(Number(selectedYear))) cleanYears.unshift(Number(selectedYear));
    yearSelect.replaceChildren();
    cleanYears.forEach((year) => {
      const option = document.createElement('option');
      option.value = String(year);
      option.textContent = `${year}年`;
      option.selected = year === Number(selectedYear);
      yearSelect.append(option);
    });
  }

  function getBuckets() {
    const all = state.data?.events || [];
    const attended = all.filter(isAttended);
    const upcoming = all.filter((event) => !isAttended(event));
    return { all, attended, upcoming };
  }

  function countBy(items, keyFn) {
    const counts = new Map();
    items.forEach((item) => {
      const key = keyFn(item);
      if (!key) return;
      counts.set(key, (counts.get(key) || 0) + 1);
    });
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), 'ja'));
  }

  function renderAll() {
    const { all, attended, upcoming } = getBuckets();
    $('heading-year').textContent = state.year;
    $('stat-attended').textContent = attended.length.toLocaleString('ja-JP');
    $('stat-days').textContent = new Set(attended.map((event) => event.date).filter(Boolean)).size.toLocaleString('ja-JP');
    $('stat-venues').textContent = new Set(attended.map((event) => event.venue).filter(Boolean)).size.toLocaleString('ja-JP');
    const performers = new Set(attended.flatMap((event) => Array.isArray(event.who) ? event.who : []).filter(Boolean));
    $('stat-performers').textContent = performers.size.toLocaleString('ja-JP');
    $('stat-upcoming').textContent = upcoming.length.toLocaleString('ja-JP');
    $('stat-total').textContent = state.data.profile_total == null ? '—' : Number(state.data.profile_total).toLocaleString('ja-JP');
    $('stat-fetched').textContent = all.length.toLocaleString('ja-JP');
    renderMonthly(attended);
    renderHighlights(attended);
    renderRanking(attended);
    renderArchive();
    renderWarnings(state.data.warnings || []);
  }

  function renderMonthly(attended) {
    const counts = Array(12).fill(0);
    attended.forEach((event) => {
      const month = Number(String(event.date || '').slice(5, 7));
      if (month >= 1 && month <= 12) counts[month - 1] += 1;
    });
    const max = Math.max(1, ...counts);
    const chart = $('monthly-chart');
    chart.replaceChildren();
    counts.forEach((count, index) => {
      const column = document.createElement('div');
      column.className = 'month-column';
      const countLabel = document.createElement('span');
      countLabel.className = 'month-count';
      countLabel.textContent = count ? String(count) : '';
      const wrap = document.createElement('div');
      wrap.className = 'month-bar-wrap';
      const bar = document.createElement('span');
      bar.className = 'month-bar';
      bar.style.height = `${Math.max(count ? 4 : 2, (count / max) * 100)}%`;
      bar.title = `${index + 1}月：${count}件`;
      wrap.append(bar);
      const label = document.createElement('span');
      label.className = 'month-label';
      label.textContent = `${index + 1}`;
      column.append(countLabel, wrap, label);
      chart.append(column);
    });
  }

  function renderHighlights(attended) {
    const monthCounts = countBy(attended, (event) => {
      const match = String(event.date || '').match(/^\d{4}-(\d{2})-/);
      return match ? `${Number(match[1])}月` : '';
    });
    const venueCounts = countBy(attended, (event) => event.venue);
    const artistCounts = countBy(attended.flatMap((event) => (event.who || []).map((name) => ({ name }))), (item) => item.name);
    $('highlight-month').textContent = monthCounts.length ? `${monthCounts[0][0]}（${monthCounts[0][1]}件）` : 'データなし';
    $('highlight-venue').textContent = venueCounts.length ? `${venueCounts[0][0]}（${venueCounts[0][1]}件）` : 'データなし';
    $('highlight-artist').textContent = artistCounts.length ? `${artistCounts[0][0]}（${artistCounts[0][1]}件）` : 'データなし';
  }

  function renderRanking(attended) {
    const artists = countBy(attended.flatMap((event) => (event.who || []).map((name) => ({ name }))), (item) => item.name);
    const venues = countBy(attended, (event) => event.venue);
    drawRanking('artist-ranking', artists);
    drawRanking('venue-ranking', venues);
  }

  function drawRanking(elementId, entries) {
    const list = $(elementId);
    list.replaceChildren();
    if (!entries.length) {
      const empty = document.createElement('li');
      empty.className = 'empty-rank';
      empty.textContent = 'この年のデータはありません。';
      list.append(empty);
      return;
    }
    const top = entries.slice(0, 5);
    const max = top[0][1] || 1;
    top.forEach(([name, count], index) => {
      const li = document.createElement('li');
      const no = document.createElement('span');
      no.className = 'rank-no';
      no.textContent = String(index + 1).padStart(2, '0');
      const info = document.createElement('div');
      info.className = 'rank-info';
      const label = document.createElement('span');
      label.className = 'rank-name';
      label.textContent = name;
      const track = document.createElement('span');
      track.className = 'rank-track';
      const fill = document.createElement('i');
      fill.className = 'rank-fill';
      fill.style.width = `${Math.max(7, (count / max) * 100)}%`;
      track.append(fill);
      info.append(label, track);
      const value = document.createElement('span');
      value.className = 'rank-count';
      value.textContent = `${count}件`;
      li.append(no, info, value);
      list.append(li);
    });
  }

  function visibleEvents() {
    const { all, attended, upcoming } = getBuckets();
    let source = state.filter === 'attended' ? attended : state.filter === 'upcoming' ? upcoming : all;
    const q = state.search.trim().toLocaleLowerCase('ja-JP');
    if (q) {
      source = source.filter((event) => [event.title, event.venue, ...(event.who || [])].join(' ').toLocaleLowerCase('ja-JP').includes(q));
    }
    return source;
  }

  function renderArchive() {
    const filtered = visibleEvents();
    const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    if (state.page > pages) state.page = pages;
    const start = (state.page - 1) * PAGE_SIZE;
    const pageItems = filtered.slice(start, start + PAGE_SIZE);
    $('archive-count').textContent = `${filtered.length.toLocaleString('ja-JP')}件`;
    $('page-label').textContent = `${state.page} / ${pages}`;
    $('prev-page').disabled = state.page <= 1;
    $('next-page').disabled = state.page >= pages;
    const list = $('event-list');
    list.replaceChildren();
    if (!pageItems.length) {
      const empty = document.createElement('div');
      empty.className = 'no-events';
      empty.textContent = '該当するイベントがありません。検索条件を変えてみてください。';
      list.append(empty);
      return;
    }
    pageItems.forEach((event) => list.append(buildEventRow(event)));
  }

  function buildEventRow(event) {
    const row = document.createElement('article');
    row.className = 'event-row';
    const date = document.createElement('div');
    date.className = 'event-date';
    const dateValue = String(event.date || '');
    date.textContent = dateValue.length >= 10 ? dateValue.slice(5).replace('-', '/') : dateValue || '—';
    const year = document.createElement('small');
    year.textContent = dateValue.slice(0, 4);
    date.append(year);

    const details = document.createElement('div');
    details.className = 'event-details';
    const title = document.createElement('a');
    title.className = 'event-title';
    title.textContent = safeText(event.title);
    const eventUrl = String(event.url || '');
    title.href = /^https:\/\/www\.eventernote\.com\/events\/\d+$/.test(eventUrl) ? eventUrl : '#';
    title.target = '_blank';
    title.rel = 'noopener';
    const meta = document.createElement('div');
    meta.className = 'event-meta';
    const pieces = [event.venue, (event.who || []).join('・'), event.start ? `開演 ${event.start}` : ''].filter(Boolean);
    meta.textContent = pieces.join('　·　') || '会場・出演者情報なし';
    details.append(title, meta);

    const status = document.createElement('span');
    const upcoming = !isAttended(event);
    status.className = `event-status${upcoming ? ' future' : ''}`;
    status.textContent = upcoming ? '予定' : '参戦済';
    row.append(date, details, status);
    return row;
  }

  function renderWarnings(warnings) {
    const box = $('warnings');
    box.replaceChildren();
    if (!warnings.length) {
      box.hidden = true;
      return;
    }
    const heading = document.createElement('strong');
    heading.textContent = '取得時の確認事項';
    const list = document.createElement('ul');
    warnings.forEach((warning) => {
      const item = document.createElement('li');
      item.textContent = warning;
      list.append(item);
    });
    box.append(heading, list);
    box.hidden = false;
  }

  function setFilter(filter) {
    state.filter = filter;
    state.page = 1;
    document.querySelectorAll('.filter-tab').forEach((tab) => {
      const active = tab.dataset.filter === filter;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-pressed', String(active));
    });
    renderArchive();
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function csvCell(value) {
    let text = Array.isArray(value) ? value.join(' / ') : String(value ?? '');
    // Guard against spreadsheet formula injection in externally supplied event text.
    if (/^[\s]*[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }

  function saveCsv() {
    const events = state.data?.events || [];
    const headers = ['開催日', 'イベント名', '会場', '開場', '開演', '終演', '出演者', 'Eventernote URL'];
    const rows = events.map((event) => [event.date, event.title, event.venue, event.open, event.start, event.end, event.who || [], event.url].map(csvCell).join(','));
    const csv = '\ufeff' + [headers.map(csvCell).join(','), ...rows].join('\r\n');
    downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `eventernote-${state.userId}-${state.year}.csv`);
  }

  function saveImage() {
    const { attended, upcoming } = getBuckets();
    const canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 630;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const gradient = ctx.createLinearGradient(0, 0, 1200, 630);
    gradient.addColorStop(0, '#101b36');
    gradient.addColorStop(.55, '#080f22');
    gradient.addColorStop(1, '#171438');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const glow = ctx.createRadialGradient(970, 55, 0, 970, 55, 460);
    glow.addColorStop(0, 'rgba(76,195,240,.28)');
    glow.addColorStop(1, 'rgba(76,195,240,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, 1200, 630);
    ctx.strokeStyle = 'rgba(205,222,255,.2)';
    ctx.lineWidth = 2;
    ctx.strokeRect(34, 34, 1132, 562);

    ctx.fillStyle = '#4cc3f0';
    ctx.font = '700 20px sans-serif';
    ctx.letterSpacing = '5px';
    ctx.fillText('OSHI-KATSU YEARBOOK', 78, 96);
    ctx.fillStyle = '#edf5ff';
    ctx.font = '700 54px serif';
    ctx.letterSpacing = '0px';
    ctx.fillText(`${state.year}年の参戦記録`, 76, 180);
    ctx.fillStyle = '#b4c3d8';
    ctx.font = '26px sans-serif';
    ctx.fillText(`${safeText(state.data.display_name, state.userId)}  /  @${state.userId}`, 80, 226);

    const metrics = [
      ['参戦済み', attended.length, 'EVENTS'],
      ['開催日数', new Set(attended.map((event) => event.date).filter(Boolean)).size, 'DAYS'],
      ['会場数', new Set(attended.map((event) => event.venue).filter(Boolean)).size, 'VENUES'],
      ['これからの予定', upcoming.length, 'UPCOMING']
    ];
    metrics.forEach(([label, value, unit], index) => {
      const x = 80 + index * 270;
      ctx.fillStyle = 'rgba(20,31,53,.78)';
      ctx.fillRect(x, 290, 235, 132);
      ctx.strokeStyle = 'rgba(155,140,255,.3)';
      ctx.strokeRect(x, 290, 235, 132);
      ctx.fillStyle = '#b4c3d8';
      ctx.font = '21px sans-serif';
      ctx.fillText(label, x + 20, 326);
      ctx.fillStyle = '#edf5ff';
      ctx.font = '700 48px serif';
      ctx.fillText(Number(value).toLocaleString('ja-JP'), x + 20, 382);
      ctx.fillStyle = '#7d93b3';
      ctx.font = '14px sans-serif';
      ctx.fillText(unit, x + 20, 406);
    });

    const monthly = Array(12).fill(0);
    attended.forEach((event) => {
      const month = Number(String(event.date || '').slice(5, 7));
      if (month >= 1 && month <= 12) monthly[month - 1]++;
    });
    const max = Math.max(1, ...monthly);
    ctx.fillStyle = '#b4c3d8';
    ctx.font = '18px sans-serif';
    ctx.fillText('MONTHLY ACTIVITY', 80, 479);
    monthly.forEach((count, index) => {
      const x = 82 + index * 86;
      const height = (count / max) * 70;
      ctx.fillStyle = 'rgba(205,222,255,.13)';
      ctx.fillRect(x, 565 - 70, 34, 70);
      const barGradient = ctx.createLinearGradient(x, 500, x, 565);
      barGradient.addColorStop(0, '#4cc3f0');
      barGradient.addColorStop(1, '#9b8cff');
      ctx.fillStyle = barGradient;
      ctx.fillRect(x, 565 - height, 34, height);
      ctx.fillStyle = '#91a4c4';
      ctx.font = '14px sans-serif';
      ctx.fillText(String(index + 1), x + 12, 586);
    });
    ctx.fillStyle = 'rgba(180,195,216,.8)';
    ctx.font = '14px sans-serif';
    ctx.fillText('Unofficial Eventernote recap', 875, 570);

    canvas.toBlob((blob) => {
      if (blob) downloadBlob(blob, `eventernote-${state.userId}-${state.year}-yearbook.png`);
    }, 'image/png');
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const userId = normalizeInput(idInput.value);
    if (!userId) {
      showStatus('ユーザーIDを入力してください。', 'error');
      return;
    }
    const nowYear = new Date().getFullYear();
    load(userId, nowYear);
  });

  yearSelect.addEventListener('change', () => {
    if (state.userId && yearSelect.value) load(state.userId, Number(yearSelect.value));
  });

  document.querySelectorAll('.filter-tab').forEach((tab) => {
    tab.addEventListener('click', () => setFilter(tab.dataset.filter));
  });
  $('event-search').addEventListener('input', (event) => {
    state.search = event.target.value || '';
    state.page = 1;
    renderArchive();
  });
  $('prev-page').addEventListener('click', () => {
    state.page = Math.max(1, state.page - 1);
    renderArchive();
  });
  $('next-page').addEventListener('click', () => {
    state.page += 1;
    renderArchive();
  });
  $('save-csv').addEventListener('click', saveCsv);
  $('save-image').addEventListener('click', saveImage);

  // Small progressive enhancement: allow a profile ID in the URL for shared links.
  const params = new URLSearchParams(window.location.search);
  const prefilledId = params.get('user');
  if (prefilledId) {
    idInput.value = prefilledId;
    form.requestSubmit();
  }
})();
