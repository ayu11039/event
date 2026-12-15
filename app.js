(() => {
  'use strict';

  const SITE = 'https://www.eventernote.com';
  const PROXY = 'https://proxy.cors.dev/';
  const PAGE_SIZE = 15;
  const MAX_PAGES_PER_MONTH = 40;
  const MAX_REQUESTS_PER_YEAR = 120;
  const REQUEST_PAUSE_MS = 420;
  const DATE_PATTERN = /(20\d{2})-(\d{2})-(\d{2})/;

  const state = {
    userId: '',
    year: null,
    displayName: '',
    sourceUrl: '',
    events: [],
    profileTotal: null,
    filter: 'all',
    search: '',
    page: 1,
    loading: false,
    sample: false
  };

  const $ = (id) => document.getElementById(id);
  const form = $('lookup-form');
  const idInput = $('user-id');
  const yearInput = $('year-input');
  const loadButton = $('load-button');
  const statusBox = $('status');
  const results = $('results');
  const progressWrap = $('progress');
  const progressBar = $('progress-bar');
  const progressLabel = $('progress-label');
  const progressValue = $('progress-value');

  function todayInJapan() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  }

  function currentJapanYear() {
    return Number(todayInJapan().slice(0, 4));
  }

  function isAttended(event) {
    return String(event.date || '') < todayInJapan();
  }

  function cleanText(value) {
    return String(value ?? '').replace(/\s+/g, ' ').trim();
  }

  function normalizeUserId(raw) {
    let value = String(raw || '').trim();
    if (!value) throw new Error('イベンターノートのユーザーIDを入力してください。');
    if (/^https?:\/\//i.test(value)) {
      let parsed;
      try { parsed = new URL(value); } catch { throw new Error('プロフィールURLの形式を確認してください。'); }
      if (!['www.eventernote.com', 'eventernote.com'].includes(parsed.hostname.toLowerCase())) {
        throw new Error('イベンターノートのプロフィールURLを入力してください。');
      }
      const match = parsed.pathname.match(/^\/users\/([^/]+)/i);
      if (!match) throw new Error('プロフィールURLの形式を確認してください。');
      value = decodeURIComponent(match[1]);
    }
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(value)) {
      throw new Error('ユーザーIDは半角英数字・_・-・. の64文字以内で入力してください。');
    }
    return value;
  }

  function showStatus(message, kind = '') {
    statusBox.hidden = !message;
    statusBox.className = `status ${kind}`.trim();
    statusBox.textContent = message;
  }

  function setLoading(loading, message = '') {
    state.loading = loading;
    loadButton.disabled = loading;
    loadButton.querySelector('span').textContent = loading ? '取得しています…' : '年間記録をまとめる';
    progressWrap.hidden = !loading;
    if (message) showStatus(message, loading ? '' : 'success');
  }

  function setProgress(done, total, label) {
    const percent = Math.max(0, Math.min(100, Math.round((done / Math.max(1, total)) * 100)));
    progressBar.style.width = `${percent}%`;
    progressValue.textContent = `${percent}%`;
    progressLabel.textContent = label;
  }

  function sleep(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  async function fetchPage(targetUrl) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(`${PROXY}${targetUrl}`, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        headers: { 'Accept': 'text/html,application/xhtml+xml' },
        signal: controller.signal
      });
      const body = await response.text();
      if (!response.ok) {
        if (response.status === 404) throw new Error('プロフィールまたはイベントページが見つかりませんでした。');
        if (response.status === 403 || response.status === 429) throw new Error('アクセスが一時的に制限されています。時間をおいて再度お試しください。');
        throw new Error(`ページの取得に失敗しました（HTTP ${response.status}）。`);
      }
      if (!body || !/eventernote|参加イベント一覧|イベンターノート/i.test(body)) {
        throw new Error('Eventernoteのページを読み取れませんでした。プロキシまたはサイト側の応答を確認してください。');
      }
      return body;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('データ取得がタイムアウトしました。通信状況を確認して再度お試しください。');
      if (error instanceof TypeError) throw new Error('データ取得に失敗しました。CORS中継サービスまたは通信環境を確認してください。');
      throw error;
    } finally {
      window.clearTimeout(timer);
    }
  }

  function parseProfile(html, userId) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const title = cleanText(doc.title?.textContent || '');
    let displayName = userId;
    const titleMatch = title.match(/^(.+?)の参加イベント一覧/);
    if (titleMatch) displayName = cleanText(titleMatch[1]);
    if (displayName === userId) {
      for (const heading of doc.querySelectorAll('h1, h2, h3')) {
        const match = cleanText(heading.textContent).match(/([^\s]+)さんの参加イベント一覧/);
        if (match) { displayName = match[1]; break; }
      }
    }
    const bodyText = cleanText(doc.body?.textContent || '');
    const totalMatch = bodyText.match(/参加イベント一覧\s*[（(]\s*([\d,]+)\s*(?:件)?[）)]/);
    const profileTotal = totalMatch ? Number(totalMatch[1].replace(/,/g, '')) : null;
    return { displayName, profileTotal };
  }

  function parseEventPage(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const headings = [...doc.querySelectorAll('h4 a[href], h3 a[href]')];
    const candidates = headings.length ? headings : [...doc.querySelectorAll('a[href*="/events/"]')];
    const found = [];
    const seen = new Set();

    for (const link of candidates) {
      const href = link.getAttribute('href') || '';
      const absolute = new URL(href, SITE);
      if (absolute.hostname !== 'www.eventernote.com' && absolute.hostname !== 'eventernote.com') continue;
      const idMatch = absolute.pathname.match(/\/events\/(\d+)/);
      const title = cleanText(link.textContent);
      if (!idMatch || !title) continue;
      const eventId = idMatch[1];
      if (seen.has(eventId)) continue;
      seen.add(eventId);

      let block = null;
      let blockText = '';
      let node = link.closest('h3, h4') || link;
      for (let depth = 0; depth < 9 && node; depth += 1) {
        node = node.parentElement;
        if (!node) break;
        const candidateText = cleanText(node.textContent);
        if (DATE_PATTERN.test(candidateText) && /会場|開演/.test(candidateText)) {
          block = node;
          blockText = candidateText;
          break;
        }
      }
      if (!block) continue;
      const dateMatch = blockText.match(DATE_PATTERN);
      if (!dateMatch) continue;
      const date = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`;
      const venueMatch = blockText.match(/会場\s*[:：]\s*(.+?)(?=\s+開場|\s+開演|\s+終演|\s+出演者|$)/);
      const venue = venueMatch ? cleanText(venueMatch[1]) : '';
      const openingMatch = blockText.match(/開場\s*([^\s]+)/);
      const startMatch = blockText.match(/開演\s*([^\s]+)/);
      const endMatch = blockText.match(/終演\s*([^\s]+)/);
      const performers = [];
      for (const performerLink of block.querySelectorAll('a[href]')) {
        const performerHref = performerLink.getAttribute('href') || '';
        if (!/\/(actors|artists)\//.test(performerHref)) continue;
        const name = cleanText(performerLink.textContent);
        if (name && !performers.includes(name)) performers.push(name);
      }
      found.push({
        id: eventId,
        date,
        title,
        venue,
        open: openingMatch ? openingMatch[1] : '',
        start: startMatch ? startMatch[1] : '',
        end: endMatch ? endMatch[1] : '',
        who: performers,
        url: `${SITE}/events/${eventId}`
      });
    }
    return found;
  }

  function getMaxPage(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    let max = 1;
    for (const link of doc.querySelectorAll('a[href]')) {
      try {
        const url = new URL(link.getAttribute('href'), SITE);
        const page = Number(url.searchParams.get('page') || 1);
        if (Number.isInteger(page) && page > max) max = page;
      } catch { /* 無効なリンクは読み飛ばす */ }
    }
    return Math.min(max, MAX_PAGES_PER_MONTH);
  }

  function makeMonthUrl(userId, year, month, page = 1) {
    const url = new URL(`/users/${encodeURIComponent(userId)}/events/`, SITE);
    url.searchParams.set('year', String(year));
    url.searchParams.set('month', String(month));
    if (page > 1) url.searchParams.set('page', String(page));
    return url.toString();
  }

  async function fetchYear(userId, year) {
    const profileUrl = `${SITE}/users/${encodeURIComponent(userId)}/events`;
    const profileHtml = await fetchPage(profileUrl);
    const profile = parseProfile(profileHtml, userId);
    const eventsById = new Map();
    const warnings = [];
    let requestCount = 0;

    for (let month = 1; month <= 12; month += 1) {
      setProgress(month - 1, 12, `${month}月のイベントを確認しています…`);
      if (requestCount >= MAX_REQUESTS_PER_YEAR) {
        warnings.push('取得リクエスト数の上限に達したため、一部の月を省略しました。');
        break;
      }
      await sleep(REQUEST_PAUSE_MS);
      const firstHtml = await fetchPage(makeMonthUrl(userId, year, month, 1));
      requestCount += 1;
      const firstEvents = parseEventPage(firstHtml);
      firstEvents.forEach((event) => eventsById.set(event.id, event));
      const maxPage = getMaxPage(firstHtml);

      for (let page = 2; page <= maxPage; page += 1) {
        if (requestCount >= MAX_REQUESTS_PER_YEAR) {
          warnings.push(`${month}月以降の一部ページを取得上限により省略しました。`);
          break;
        }
        await sleep(REQUEST_PAUSE_MS);
        const pageHtml = await fetchPage(makeMonthUrl(userId, year, month, page));
        requestCount += 1;
        parseEventPage(pageHtml).forEach((event) => eventsById.set(event.id, event));
      }
      setProgress(month, 12, `${month}月まで確認しました`);
    }

    const events = [...eventsById.values()].sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title, 'ja'));
    if (!events.length && profile.profileTotal > 0) {
      warnings.push('この年のイベントが見つかりませんでした。対象年、Eventernote側の公開設定、ページ構成を確認してください。');
    }
    if (events.length && profile.profileTotal != null && events.length > profile.profileTotal) {
      warnings.push('取得件数がプロフィールの登録総数を上回っています。重複やサイト側の表示変更がないか確認してください。');
    }
    return {
      userId,
      year,
      displayName: profile.displayName,
      profileTotal: profile.profileTotal,
      sourceUrl: profileUrl,
      events,
      warnings
    };
  }

  function countsBy(items, getKey) {
    const counts = new Map();
    for (const item of items) {
      const key = cleanText(getKey(item));
      if (!key) continue;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ja'));
  }

  function getBuckets() {
    const all = state.events;
    const attended = all.filter(isAttended);
    const upcoming = all.filter((event) => !isAttended(event));
    return { all, attended, upcoming };
  }

  function renderAll() {
    const { all, attended, upcoming } = getBuckets();
    $('heading-year').textContent = state.year;
    $('profile-year').textContent = state.year;
    $('stat-total').textContent = all.length.toLocaleString('ja-JP');
    $('stat-attended').textContent = attended.length.toLocaleString('ja-JP');
    $('stat-upcoming').textContent = upcoming.length.toLocaleString('ja-JP');
    $('stat-days').textContent = new Set(attended.map((event) => event.date)).size.toLocaleString('ja-JP');
    $('stat-venues').textContent = new Set(all.map((event) => event.venue).filter(Boolean)).size.toLocaleString('ja-JP');
    $('stat-performers').textContent = new Set(all.flatMap((event) => event.who || []).filter(Boolean)).size.toLocaleString('ja-JP');
    $('filter-all-count').textContent = all.length;
    $('filter-attended-count').textContent = attended.length;
    $('filter-upcoming-count').textContent = upcoming.length;
    renderMonthly(all);
    renderTopArtist(all);
    renderArchive();
    renderWarnings(state.warnings || []);
  }

  function renderMonthly(events) {
    const monthly = Array.from({ length: 12 }, () => ({ attended: 0, upcoming: 0 }));
    for (const event of events) {
      const month = Number(event.date.slice(5, 7));
      if (month < 1 || month > 12) continue;
      monthly[month - 1][isAttended(event) ? 'attended' : 'upcoming'] += 1;
    }
    const max = Math.max(1, ...monthly.map((item) => item.attended + item.upcoming));
    const chart = $('monthly-chart');
    chart.replaceChildren();
    monthly.forEach((item, index) => {
      const total = item.attended + item.upcoming;
      const column = document.createElement('div');
      column.className = 'month-column';
      const count = document.createElement('span');
      count.className = 'month-count';
      count.textContent = total ? String(total) : '';
      const stack = document.createElement('div');
      stack.className = 'month-stack';
      stack.title = `${index + 1}月：${item.attended}件（参戦済み）／${item.upcoming}件（予定）`;
      const done = document.createElement('span');
      done.className = 'month-done';
      done.style.height = `${(item.attended / max) * 100}%`;
      const plan = document.createElement('span');
      plan.className = 'month-plan';
      plan.style.height = `${(item.upcoming / max) * 100}%`;
      stack.append(done, plan);
      const label = document.createElement('span');
      label.className = 'month-label';
      label.textContent = String(index + 1);
      column.append(count, stack, label);
      chart.append(column);
    });
  }

  function renderTopArtist(events) {
    const ranking = countsBy(events.flatMap((event) => [...new Set(event.who || [])]), (name) => name);
    $('top-artist').textContent = ranking.length ? ranking[0][0] : '出演者情報なし';
    $('top-artist-count').textContent = ranking.length ? ranking[0][1].toLocaleString('ja-JP') : '—';
  }

  function getVisibleEvents() {
    const { all, attended, upcoming } = getBuckets();
    let items = state.filter === 'attended' ? attended : state.filter === 'upcoming' ? upcoming : all;
    const query = state.search.trim().toLocaleLowerCase('ja-JP');
    if (query) {
      items = items.filter((event) => [event.title, event.venue, ...(event.who || [])].join(' ').toLocaleLowerCase('ja-JP').includes(query));
    }
    return items;
  }

  function renderArchive() {
    const filtered = getVisibleEvents();
    const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
    state.page = Math.min(state.page, pageCount);
    const start = (state.page - 1) * PAGE_SIZE;
    const shown = filtered.slice(start, start + PAGE_SIZE);
    $('archive-count').textContent = `${filtered.length.toLocaleString('ja-JP')}件`;
    $('page-label').textContent = `${state.page} / ${pageCount}`;
    $('prev-page').disabled = state.page <= 1;
    $('next-page').disabled = state.page >= pageCount;
    $('event-list').replaceChildren();
    if (!shown.length) {
      const empty = document.createElement('div');
      empty.className = 'no-events';
      empty.textContent = filtered.length ? '該当するイベントがありません。' : '表示できるイベントがありません。';
      $('event-list').append(empty);
      return;
    }
    shown.forEach((event) => $('event-list').append(buildEventRow(event)));
  }

  function buildEventRow(event) {
    const row = document.createElement('article');
    row.className = 'event-row';
    const date = document.createElement('div');
    date.className = 'event-date';
    date.textContent = event.date.length >= 10 ? event.date.slice(5).replace('-', '/') : event.date;
    const year = document.createElement('small');
    year.textContent = event.date.slice(0, 4);
    date.append(year);

    const info = document.createElement('div');
    info.className = 'event-info';
    const title = document.createElement('a');
    title.className = 'event-title';
    title.textContent = event.title || 'イベント名なし';
    if (/^https:\/\/www\.eventernote\.com\/events\/\d+$/.test(event.url || '')) {
      title.href = event.url;
      title.target = '_blank';
      title.rel = 'noopener noreferrer';
    }
    const meta = document.createElement('div');
    meta.className = 'event-meta';
    const details = [event.venue, (event.who || []).join('・'), event.start && event.start !== '-' ? `開演 ${event.start}` : ''].filter(Boolean);
    details.forEach((value) => {
      const item = document.createElement('span');
      item.textContent = value;
      meta.append(item);
    });
    info.append(title, meta);

    const stateLabel = document.createElement('span');
    const attended = isAttended(event);
    stateLabel.className = `event-state ${attended ? 'done' : 'plan'}`;
    stateLabel.textContent = attended ? '参戦済み' : '予定';
    row.append(date, info, stateLabel);
    return row;
  }

  function renderWarnings(warnings) {
    const box = $('warnings');
    box.replaceChildren();
    if (!warnings?.length) { box.hidden = true; return; }
    box.hidden = false;
    const heading = document.createElement('strong');
    heading.textContent = '確認事項';
    const list = document.createElement('ul');
    warnings.forEach((warning) => {
      const item = document.createElement('li');
      item.textContent = warning;
      list.append(item);
    });
    box.append(heading, list);
  }

  function setActiveFilter(filter) {
    state.filter = filter;
    state.page = 1;
    document.querySelectorAll('.filter-tab').forEach((button) => {
      button.classList.toggle('is-active', button.dataset.filter === filter);
    });
    renderArchive();
  }

  async function load(userId, year) {
    if (state.loading) return;
    state.sample = false;
    setLoading(true, 'Eventernoteの公開情報を読み込んでいます。対象年の1月から12月まで順番に確認します。');
    setProgress(0, 12, 'プロフィールを確認しています…');
    results.hidden = true;
    try {
      const data = await fetchYear(userId, year);
      state.userId = data.userId;
      state.year = data.year;
      state.displayName = data.displayName;
      state.sourceUrl = data.sourceUrl;
      state.events = data.events;
      state.profileTotal = data.profileTotal;
      state.warnings = data.warnings;
      state.filter = 'all';
      state.search = '';
      state.page = 1;
      $('event-search').value = '';
      $('profile-name').textContent = state.displayName || state.userId;
      $('profile-link').href = state.sourceUrl;
      document.querySelectorAll('.filter-tab').forEach((button) => button.classList.toggle('is-active', button.dataset.filter === 'all'));
      renderAll();
      results.hidden = false;
      setLoading(false);
      progressWrap.hidden = true;
      showStatus(`${state.year}年の記録を読み込みました（${state.events.length}件）。`, 'success');
      results.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (error) {
      setLoading(false);
      progressWrap.hidden = true;
      showStatus(error.message || 'データの取得に失敗しました。', 'error');
    }
  }

  function createSampleData() {
    const year = currentJapanYear();
    const samples = [
      ['2026-01-18', 'New Year Live 2026', 'Zepp Nagoya', ['伊藤美来', '小倉唯'], '17:00'],
      ['2026-02-08', '声優トークイベント', '名古屋市公会堂', ['伊藤美来'], '14:00'],
      ['2026-03-14', 'アニメフェスティバル', '幕張メッセ', ['伊藤美来', '鈴木このみ', '東山奈央'], '13:00'],
      ['2026-03-14', 'アニメフェスティバル 夜公演', '幕張メッセ', ['伊藤美来', '小倉唯'], '18:00'],
      ['2026-04-19', 'Spring Special Stage', 'COMTEC PORTBASE', ['伊藤美来'], '16:00'],
      ['2026-05-23', '朗読劇「星降る街」', '大手町三井ホール', ['伊藤美来', '土岐隼一'], '13:00'],
      ['2026-06-07', 'Music Festival 2026', '愛知県芸術劇場', ['小倉唯', '鈴木このみ'], '15:00'],
      ['2026-07-11', 'Animelo Summer Live', '幕張メッセ', ['伊藤美来', '小倉唯', '鈴木このみ'], '15:00'],
      ['2026-08-22', 'Summer Live Tour', '日本特殊陶業市民会館', ['伊藤美来'], '18:00'],
      ['2026-09-13', '公開収録イベント', '名古屋市内某所', ['伊藤美来'], '14:00'],
      ['2026-10-04', 'Autumn Voice Festival', 'パシフィコ横浜', ['東山奈央', '伊藤美来'], '14:00'],
      ['2026-11-28', '10th Anniversary Live Tour in Taipei', 'CLAPPER STUDIO', ['伊藤美来'], '18:00'],
      ['2026-12-12', '10th Anniversary Live Tour 香港公演', 'PORTAL', ['伊藤美来'], '18:00'],
      [`${year}-12-27`, '10th Anniversary Live Tour FINAL', 'LINE CUBE SHIBUYA', ['伊藤美来'], '18:00']
    ].map((item, index) => ({
      id: `sample-${index + 1}`,
      date: item[0].replace(/^2026-/, `${year}-`),
      title: item[1],
      venue: item[2],
      who: item[3],
      open: '', start: item[4], end: '',
      url: 'https://www.eventernote.com/'
    }));
    return samples.sort((a, b) => a.date.localeCompare(b.date));
  }

  function showSample() {
    if (state.loading) return;
    const year = Number(yearInput.value) || currentJapanYear();
    state.userId = 'sample_user';
    state.year = year;
    state.displayName = 'サンプルユーザー';
    state.sourceUrl = 'https://www.eventernote.com/';
    state.events = createSampleData();
    state.profileTotal = state.events.length;
    state.warnings = ['これは画面確認用のサンプルデータです。実際のEventernote情報ではありません。'];
    state.filter = 'all';
    state.search = '';
    state.page = 1;
    state.sample = true;
    $('profile-name').textContent = state.displayName;
    $('profile-link').href = state.sourceUrl;
    $('event-search').value = '';
    document.querySelectorAll('.filter-tab').forEach((button) => button.classList.toggle('is-active', button.dataset.filter === 'all'));
    renderAll();
    results.hidden = false;
    showStatus('サンプルデータを表示しています。実データを読み込むにはIDを入力してください。');
    results.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function csvCell(value) {
    const text = String(value ?? '');
    return `"${text.replace(/"/g, '""')}"`;
  }

  function saveCsv() {
    const rows = [
      ['開催日', '状態', 'イベント名', '会場', '開場', '開演', '終演', '出演者', 'Eventernote URL'],
      ...state.events.map((event) => [event.date, isAttended(event) ? '参戦済み' : '予定', event.title, event.venue, event.open, event.start, event.end, (event.who || []).join(' / '), event.url])
    ];
    const csv = '\uFEFF' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
    downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `yearbook_${state.userId}_${state.year}.csv`);
  }

  function roundedRect(ctx, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + width, y, x + width, y + height, r);
    ctx.arcTo(x + width, y + height, x, y + height, r);
    ctx.arcTo(x, y + height, x, y, r);
    ctx.arcTo(x, y, x + width, y, r);
    ctx.closePath();
  }

  function saveImage() {
    const canvas = document.createElement('canvas');
    canvas.width = 1600;
    canvas.height = 1100;
    const ctx = canvas.getContext('2d');
    if (!ctx) { showStatus('画像を作成できませんでした。', 'error'); return; }
    const { all, attended, upcoming } = getBuckets();
    const topArtist = countsBy(all.flatMap((event) => [...new Set(event.who || [])]), (name) => name)[0];

    const gradient = ctx.createLinearGradient(0, 0, 1600, 1100);
    gradient.addColorStop(0, '#f8f8f3');
    gradient.addColorStop(1, '#e9f0e9');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#345d50';
    ctx.fillRect(0, 0, canvas.width, 17);
    ctx.fillStyle = '#345d50';
    ctx.font = '800 25px sans-serif';
    ctx.fillText('OSHI-KATSU YEARBOOK', 100, 95);
    ctx.fillStyle = '#202725';
    ctx.font = '800 64px sans-serif';
    ctx.fillText(`${state.year}年の参戦記録`, 100, 190);
    ctx.fillStyle = '#7a877d';
    ctx.font = '24px sans-serif';
    ctx.fillText(`${state.displayName || state.userId}  /  Eventernote`, 103, 238);

    const cards = [
      ['年間イベント数', all.length, 'TOTAL'],
      ['参戦済み', attended.length, 'COMPLETED'],
      ['これからの予定', upcoming.length, 'UPCOMING'],
      ['参戦した日数', new Set(attended.map((e) => e.date)).size, 'DAYS']
    ];
    cards.forEach((card, index) => {
      const x = 100 + index * 355;
      ctx.fillStyle = index === 0 ? '#e5eee5' : '#fffefa';
      roundedRect(ctx, x, 300, 320, 175, 22); ctx.fill();
      ctx.fillStyle = '#6f7c72'; ctx.font = '24px sans-serif'; ctx.fillText(card[0], x + 27, 345);
      ctx.fillStyle = index === 0 ? '#345d50' : '#202725'; ctx.font = '800 65px sans-serif'; ctx.fillText(String(card[1]), x + 27, 425);
      ctx.fillStyle = '#a0aaa0'; ctx.font = '15px sans-serif'; ctx.fillText(card[2], x + 29, 454);
    });

    ctx.fillStyle = '#345d50'; ctx.font = '800 26px sans-serif'; ctx.fillText('年間最多出演者', 105, 560);
    ctx.fillStyle = '#202725'; ctx.font = '800 43px sans-serif';
    ctx.fillText(topArtist ? topArtist[0] : '出演者情報なし', 105, 625, 900);
    ctx.fillStyle = '#758278'; ctx.font = '22px sans-serif';
    ctx.fillText(topArtist ? `${topArtist[1]}イベント（予定を含む）` : '出演者データはありません', 108, 670);

    ctx.fillStyle = '#345d50'; ctx.font = '800 26px sans-serif'; ctx.fillText('月別イベント数', 105, 760);
    const monthly = Array.from({ length: 12 }, () => ({ done: 0, plan: 0 }));
    all.forEach((event) => { const m = Number(event.date.slice(5, 7)) - 1; if (monthly[m]) monthly[m][isAttended(event) ? 'done' : 'plan'] += 1; });
    const max = Math.max(1, ...monthly.map((m) => m.done + m.plan));
    const baseY = 980, maxHeight = 155, startX = 115, colWidth = 90, gap = 29;
    monthly.forEach((m, index) => {
      const x = startX + index * (colWidth + gap);
      const doneHeight = (m.done / max) * maxHeight;
      const planHeight = (m.plan / max) * maxHeight;
      ctx.fillStyle = '#dfe6df'; roundedRect(ctx, x, baseY - maxHeight, colWidth, maxHeight, 8); ctx.fill();
      ctx.fillStyle = '#d58b5b'; if (planHeight) ctx.fillRect(x, baseY - doneHeight - planHeight, colWidth, planHeight);
      ctx.fillStyle = '#345d50'; if (doneHeight) ctx.fillRect(x, baseY - doneHeight, colWidth, doneHeight);
      ctx.fillStyle = '#718075'; ctx.font = '18px sans-serif'; ctx.textAlign = 'center'; ctx.fillText(`${index + 1}月`, x + colWidth / 2, 1020);
      if (m.done + m.plan) { ctx.fillStyle = '#405348'; ctx.font = 'bold 17px sans-serif'; ctx.fillText(String(m.done + m.plan), x + colWidth / 2, baseY - doneHeight - planHeight - 12); }
    });
    ctx.textAlign = 'left';
    ctx.fillStyle = '#8c978d'; ctx.font = '17px sans-serif';
    ctx.fillText('参戦済み', 1120, 1065); ctx.fillStyle = '#345d50'; ctx.fillRect(1090, 1050, 17, 17);
    ctx.fillStyle = '#8c978d'; ctx.fillText('予定', 1300, 1065); ctx.fillStyle = '#d58b5b'; ctx.fillRect(1270, 1050, 17, 17);

    canvas.toBlob((blob) => {
      if (!blob) { showStatus('画像の保存に失敗しました。', 'error'); return; }
      downloadBlob(blob, `yearbook_${state.userId}_${state.year}.png`);
    }, 'image/png');
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    let userId;
    const year = Number(yearInput.value);
    try { userId = normalizeUserId(idInput.value); }
    catch (error) { showStatus(error.message, 'error'); return; }
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      showStatus('対象年は2000年から2100年の間で入力してください。', 'error');
      return;
    }
    load(userId, year);
  });

  $('demo-button').addEventListener('click', showSample);
  document.querySelectorAll('.filter-tab').forEach((button) => button.addEventListener('click', () => setActiveFilter(button.dataset.filter)));
  $('event-search').addEventListener('input', (event) => { state.search = event.target.value; state.page = 1; renderArchive(); });
  $('prev-page').addEventListener('click', () => { state.page = Math.max(1, state.page - 1); renderArchive(); });
  $('next-page').addEventListener('click', () => { state.page += 1; renderArchive(); });
  $('save-csv').addEventListener('click', saveCsv);
  $('save-image').addEventListener('click', saveImage);

  yearInput.value = String(currentJapanYear());
})();
