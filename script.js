'use strict';

(() => {
  const EVENTERNOTE_ORIGIN = 'https://www.eventernote.com';
  const PAGE_LIMIT = 100;
  const PAGE_DELAY_MS = 280;
  const $ = (selector) => document.querySelector(selector);

  const elements = {
    userId: $('#userId'), year: $('#yearSelect'), fetchButton: $('#fetchButton'), dataFile: $('#dataFile'),
    statusLine: $('#statusLine'), statusText: $('#statusText'), statusSpinner: $('#statusSpinner'),
    resultSection: $('#resultSection'), recapHeading: $('#resultHeading'), toast: $('#toast'),
    monthChart: $('#monthChart'), shareText: $('#shareText'), charCount: $('#charCount')
  };

  let loadedEvents = [];
  let lastResult = null;
  let lastUserId = '';
  let toastTimer = null;

  function initYears() {
    const current = new Date().getFullYear();
    for (let year = current + 2; year >= 2005; year -= 1) {
      const option = document.createElement('option');
      option.value = String(year);
      option.textContent = `${year}年`;
      if (year === current) option.selected = true;
      elements.year.appendChild(option);
    }
  }

  function showToast(message) {
    elements.toast.textContent = message;
    elements.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => elements.toast.classList.remove('show'), 2800);
  }

  function setStatus(message, mode = 'loading') {
    elements.statusLine.hidden = false;
    elements.statusText.textContent = message;
    elements.statusSpinner.classList.toggle('done', mode !== 'loading');
    elements.statusSpinner.style.display = mode === 'loading' ? '' : 'none';
    elements.statusText.style.color = mode === 'error' ? '#b64b69' : mode === 'success' ? '#65752a' : '';
  }

  function clearStatus() {
    elements.statusLine.hidden = true;
  }

  function cleanUserId(input) {
    const raw = String(input || '').trim();
    if (!raw) return '';
    try {
      if (/^https?:\/\//i.test(raw)) {
        const url = new URL(raw);
        const match = url.pathname.match(/\/users\/([^/]+)/);
        if (match) return decodeURIComponent(match[1]);
      }
    } catch (_) { /* Fall through to plain ID parsing. */ }
    return raw.replace(/^\/+|\/+$/g, '').replace(/^users\//i, '').split(/[/?#]/)[0].trim();
  }

  function normalizeText(value) {
    return String(value ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  }

  function normalizeDate(value) {
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
    }
    const text = normalizeText(value);
    if (!text) return '';
    const match = text.match(/(19\d{2}|20\d{2}|21\d{2})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/);
    if (match) {
      const month = Number(match[2]);
      const day = Number(match[3]);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        return `${match[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      }
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
    return '';
  }

  function uniqueStrings(values) {
    const seen = new Set();
    const output = [];
    for (const value of values) {
      const name = normalizeText(value);
      if (!name) continue;
      const key = name.toLocaleLowerCase('ja-JP');
      if (!seen.has(key)) {
        seen.add(key);
        output.push(name);
      }
    }
    return output;
  }

  function parsePeople(value) {
    if (Array.isArray(value)) {
      return uniqueStrings(value.map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') return item.name || item.title || item.label || item.display_name || '';
        return '';
      }));
    }
    if (typeof value === 'string') {
      return uniqueStrings(value.split(/[|;；\n／、]+/).map((part) => part.trim()));
    }
    return [];
  }

  function pickValue(object, keys) {
    for (const key of keys) {
      if (object && Object.prototype.hasOwnProperty.call(object, key) && object[key] !== null && object[key] !== '') return object[key];
    }
    return '';
  }

  function normalizeEvent(raw) {
    const id = normalizeText(pickValue(raw, ['id', 'event_id', 'eventId', 'eventernote_id', 'イベントID']));
    const date = normalizeDate(pickValue(raw, ['date', 'event_date', 'eventDate', 'start_date', '開催日', '日付', '開催日時']));
    const title = normalizeText(pickValue(raw, ['title', 'event_name', 'eventName', 'name', 'event', 'イベント名', 'イベント']));
    const venue = normalizeText(pickValue(raw, ['venue', 'place', 'location', 'hall', '会場', '開催場所']));
    const performers = parsePeople(pickValue(raw, ['performers', 'artists', 'actors', 'cast', '出演者', '出演者名', '共演者']));
    if (!date || !title) return null;
    return { id, date, title, venue, performers };
  }

  function dedupeEvents(events) {
    const map = new Map();
    for (const raw of events) {
      const event = raw && raw.date && raw.title && Array.isArray(raw.performers) ? raw : normalizeEvent(raw || {});
      if (!event) continue;
      const normalizedTitle = normalizeText(event.title).toLocaleLowerCase('ja-JP');
      const normalizedVenue = normalizeText(event.venue).toLocaleLowerCase('ja-JP');
      const key = event.id ? `id:${event.id}` : `fallback:${event.date}|${normalizedTitle}|${normalizedVenue}`;
      if (!map.has(key)) {
        map.set(key, { ...event, performers: uniqueStrings(event.performers || []) });
      } else {
        const current = map.get(key);
        current.performers = uniqueStrings([...(current.performers || []), ...(event.performers || [])]);
        if (!current.venue && event.venue) current.venue = event.venue;
      }
    }
    return [...map.values()].sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title, 'ja'));
  }

  function getNestedEventArray(data) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return null;
    for (const key of ['events', 'data', 'items', 'records', '参加イベント', 'event_list']) {
      if (Array.isArray(data[key])) return data[key];
      if (data[key] && typeof data[key] === 'object') {
        for (const nestedKey of ['events', 'items', 'records']) {
          if (Array.isArray(data[key][nestedKey])) return data[key][nestedKey];
        }
      }
    }
    return null;
  }

  function parseCsv(text) {
    const input = String(text).replace(/^\uFEFF/, '');
    const firstLine = input.split(/\r?\n/, 1)[0] || '';
    const delimiter = firstLine.includes('\t') ? '\t' : firstLine.includes(';') && !firstLine.includes(',') ? ';' : ',';
    const rows = [];
    let row = [];
    let field = '';
    let quoted = false;
    for (let i = 0; i < input.length; i += 1) {
      const char = input[i];
      if (char === '"') {
        if (quoted && input[i + 1] === '"') { field += '"'; i += 1; }
        else quoted = !quoted;
      } else if (char === delimiter && !quoted) {
        row.push(field); field = '';
      } else if ((char === '\n' || char === '\r') && !quoted) {
        if (char === '\r' && input[i + 1] === '\n') i += 1;
        row.push(field); field = '';
        if (row.some((cell) => cell.trim() !== '')) rows.push(row);
        row = [];
      } else {
        field += char;
      }
    }
    row.push(field);
    if (row.some((cell) => cell.trim() !== '')) rows.push(row);
    if (rows.length < 2) throw new Error('CSVにイベント行がありません。');
    const headers = rows.shift().map((header) => normalizeText(header).toLowerCase());
    return rows.map((cells) => {
      const record = {};
      headers.forEach((header, index) => { record[header] = cells[index] ?? ''; });
      return {
        id: pickValue(record, ['id', 'event_id', 'eventid', 'イベントid']),
        date: pickValue(record, ['date', 'event_date', '開催日', '日付']),
        title: pickValue(record, ['title', 'event_name', 'name', 'イベント名']),
        venue: pickValue(record, ['venue', 'place', 'location', '会場']),
        performers: pickValue(record, ['performers', 'artists', 'actors', '出演者'])
      };
    });
  }

  function parseEventernoteHtml(htmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(htmlText, 'text/html');
    const eventAnchors = [...doc.querySelectorAll('a[href]')].filter((anchor) => /\/events\/(\d+)/.test(anchor.getAttribute('href') || ''));
    if (!eventAnchors.length) throw new Error('HTML内にイベント詳細リンクが見つかりません。参加イベント一覧ページを「HTML」で保存してください。');

    const byId = new Map();
    for (const anchor of eventAnchors) {
      const match = (anchor.getAttribute('href') || '').match(/\/events\/(\d+)/);
      if (!match) continue;
      const id = match[1];
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(anchor);
    }

    const results = [];
    for (const [id, anchors] of byId.entries()) {
      const titleAnchor = anchors.find((anchor) => normalizeText(anchor.textContent || anchor.getAttribute('aria-label') || anchor.querySelector('img')?.getAttribute('alt')))
        || anchors[0];
      let card = titleAnchor;
      let fallback = null;
      let node = titleAnchor;
      for (let depth = 0; node && depth < 9; depth += 1, node = node.parentElement) {
        const text = normalizeText(node.innerText || node.textContent || '');
        const hasDate = /(19\d{2}|20\d{2}|21\d{2})\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}/.test(text);
        const eventIds = new Set([...node.querySelectorAll('a[href*="/events/"]')].map((a) => (a.getAttribute('href') || '').match(/\/events\/(\d+)/)?.[1]).filter(Boolean));
        if (hasDate && eventIds.size <= 1) {
          fallback = node;
          if (node.querySelector('a[href*="/actors/"]')) { card = node; break; }
        }
      }
      if (fallback && card === titleAnchor) card = fallback;
      const cardText = card.innerText || card.textContent || '';
      const date = normalizeDate(cardText);
      const title = normalizeText(titleAnchor.textContent || titleAnchor.getAttribute('aria-label') || titleAnchor.querySelector('img')?.getAttribute('alt'))
        .replace(/^Image:\s*/i, '') || normalizeText(anchors.find((a) => normalizeText(a.textContent))?.textContent);
      const performerLinks = [...card.querySelectorAll('a[href*="/actors/"]')].map((a) => a.textContent);
      const venueLink = card.querySelector('a[href*="/venues/"], a[href*="/places/"], a[href*="/halls/"]');
      let venue = normalizeText(venueLink?.textContent || '');
      if (!venue) {
        const lines = String(cardText).split(/\n+/).map(normalizeText).filter(Boolean);
        const index = lines.findIndex((line) => /^(会場|開催場所)\s*[:：]/.test(line));
        if (index >= 0) venue = normalizeText(lines[index].replace(/^(会場|開催場所)\s*[:：]/, '') || lines[index + 1] || '');
      }
      if (date && title) results.push({ id, date, title, venue, performers: uniqueStrings(performerLinks) });
    }
    if (!results.length) throw new Error('HTMLから開催日とイベント名を読み取れませんでした。参加イベント一覧のHTMLか、CSV / JSONをお試しください。');
    return results;
  }

  function parseImportedData(fileName, text) {
    const extension = fileName.toLowerCase().split('.').pop();
    if (extension === 'json' || text.trim().startsWith('{') || text.trim().startsWith('[')) {
      let parsed;
      try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')); }
      catch (_) { throw new Error('JSONの形式を読み取れませんでした。'); }
      const array = getNestedEventArray(parsed);
      if (!array) throw new Error('JSONにイベント配列が見つかりません。events / data / items の配列を含めてください。');
      return array.map(normalizeEvent).filter(Boolean);
    }
    if (extension === 'html' || extension === 'htm' || /<html|<body|\/events\//i.test(text)) return parseEventernoteHtml(text);
    return parseCsv(text).map(normalizeEvent).filter(Boolean);
  }

  function extractPagination(doc, listUrl) {
    let maxPage = 1;
    let pageTwoUrl = '';
    for (const anchor of doc.querySelectorAll('a[href]')) {
      const href = anchor.getAttribute('href') || '';
      if (!href.includes('page=')) continue;
      try {
        const url = new URL(href, listUrl);
        const page = Number(url.searchParams.get('page'));
        if (Number.isFinite(page) && page > maxPage) maxPage = page;
        if (page === 2) pageTwoUrl = url.toString();
      } catch (_) { /* Ignore malformed pagination links. */ }
    }
    return { maxPage: Math.min(Math.max(maxPage, 1), PAGE_LIMIT), pageTwoUrl };
  }

  function extractPageEvents(doc) {
    const anchors = [...doc.querySelectorAll('a[href]')].filter((anchor) => /\/events\/(\d+)/.test(anchor.getAttribute('href') || ''));
    const byId = new Map();
    for (const anchor of anchors) {
      const id = (anchor.getAttribute('href') || '').match(/\/events\/(\d+)/)?.[1];
      if (!id) continue;
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(anchor);
    }
    const events = [];
    for (const [id, sameIdAnchors] of byId.entries()) {
      const titleAnchor = sameIdAnchors.find((a) => normalizeText(a.textContent)) || sameIdAnchors[0];
      let card = titleAnchor;
      let backup = null;
      for (let node = titleAnchor, depth = 0; node && depth < 10; node = node.parentElement, depth += 1) {
        const text = node.innerText || node.textContent || '';
        const hasDate = /(19\d{2}|20\d{2}|21\d{2})\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}/.test(text);
        const relatedIds = new Set([...node.querySelectorAll('a[href*="/events/"]')].map((a) => (a.getAttribute('href') || '').match(/\/events\/(\d+)/)?.[1]).filter(Boolean));
        if (hasDate && relatedIds.size <= 1) {
          backup = node;
          if (node.querySelector('a[href*="/actors/"]')) { card = node; break; }
        }
      }
      if (backup && card === titleAnchor) card = backup;
      const cardText = card.innerText || card.textContent || '';
      const date = normalizeDate(cardText);
      const title = normalizeText(titleAnchor.textContent || titleAnchor.getAttribute('aria-label') || titleAnchor.querySelector('img')?.getAttribute('alt')).replace(/^Image:\s*/i, '')
        || normalizeText(sameIdAnchors.find((a) => normalizeText(a.textContent))?.textContent);
      const performers = uniqueStrings([...card.querySelectorAll('a[href*="/actors/"]')].map((a) => a.textContent));
      const venueAnchor = card.querySelector('a[href*="/venues/"], a[href*="/places/"], a[href*="/halls/"]');
      let venue = normalizeText(venueAnchor?.textContent || '');
      if (!venue) {
        const lines = cardText.split(/\n+/).map(normalizeText).filter(Boolean);
        const venueIndex = lines.findIndex((line) => /^(会場|開催場所)\s*[:：]/.test(line));
        if (venueIndex >= 0) venue = normalizeText(lines[venueIndex].replace(/^(会場|開催場所)\s*[:：]/, '') || lines[venueIndex + 1] || '');
      }
      if (date && title) events.push({ id, date, title, venue, performers });
    }
    return events;
  }

  function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

  async function fetchHtml(url) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 18000);
    try {
      const response = await fetch(url, {
        method: 'GET', mode: 'cors', credentials: 'omit', cache: 'no-store',
        headers: { 'Accept': 'text/html,application/xhtml+xml' }, signal: controller.signal
      });
      if (!response.ok) throw new Error(`EventernoteからHTTP ${response.status}が返されました。ユーザーIDや公開ページを確認してください。`);
      const html = await response.text();
      return new DOMParser().parseFromString(html, 'text/html');
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('取得がタイムアウトしました。時間をおいて再度お試しください。');
      if (error instanceof TypeError) throw new Error('ブラウザからEventernoteのページを読み取れませんでした（CORSまたは通信制限の可能性）。下の「HTML / CSV / JSONを読み込む」方法をご利用ください。');
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function fetchFromEventernote(userId, year) {
    const userUrl = `${EVENTERNOTE_ORIGIN}/users/${encodeURIComponent(userId)}`;
    setStatus('公開プロフィールを確認しています…');
    const profileDoc = await fetchHtml(userUrl);
    const profileText = profileDoc.body?.innerText || profileDoc.body?.textContent || '';
    if (/ページが見つかりません|存在しません|404/i.test(profileText.slice(0, 500))) {
      throw new Error('そのユーザーIDのプロフィールが見つかりませんでした。IDをご確認ください。');
    }
    const moreLink = [...profileDoc.querySelectorAll('a[href]')].find((a) => /参加イベントをもっと見る|参加イベント一覧/.test(a.textContent || ''));
    const listUrl = moreLink ? new URL(moreLink.getAttribute('href'), userUrl).toString() : `${userUrl}/events`;

    setStatus('参加イベント一覧を読み込んでいます…');
    const firstDoc = await fetchHtml(listUrl);
    const pagination = extractPagination(firstDoc, listUrl);
    const firstEvents = extractPageEvents(firstDoc);
    const all = [...firstEvents];
    const targetStart = `${year}-01-01`;
    const ordered = firstEvents.map((event) => event.date).filter(Boolean).sort();
    let maxPage = pagination.maxPage;
    if (maxPage === 1 && pagination.pageTwoUrl) maxPage = 2;
    if (!pagination.pageTwoUrl && maxPage > 1) {
      const url = new URL(listUrl);
      url.searchParams.set('page', '2');
      const sample = url.toString();
      pagination.pageTwoUrl = sample;
    }

    for (let page = 2; page <= maxPage; page += 1) {
      if (ordered.length && ordered[0] < targetStart) break;
      await sleep(PAGE_DELAY_MS);
      setStatus(`参加イベントを読み込み中… ${page} / ${maxPage} ページ`);
      const pageUrl = new URL(pagination.pageTwoUrl || listUrl);
      pageUrl.searchParams.set('page', String(page));
      const doc = await fetchHtml(pageUrl.toString());
      const pageEvents = extractPageEvents(doc);
      if (!pageEvents.length) break;
      all.push(...pageEvents);
      const pageDates = pageEvents.map((event) => event.date).filter(Boolean).sort();
      if (pageDates.length && pageDates[0] < targetStart) break;
    }
    return dedupeEvents(all);
  }

  function summarize(events, year, today = new Date()) {
    const yearly = dedupeEvents(events).filter((event) => event.date.startsWith(`${year}-`));
    const monthCounts = Array(12).fill(0);
    const artistCounts = new Map();
    const todayIso = normalizeDate(today);
    let completed = 0;
    let upcoming = 0;
    for (const event of yearly) {
      const month = Number(event.date.slice(5, 7));
      if (month >= 1 && month <= 12) monthCounts[month - 1] += 1;
      if (event.date < todayIso) completed += 1; else upcoming += 1;
      for (const artist of uniqueStrings(event.performers || [])) {
        artistCounts.set(artist, (artistCounts.get(artist) || 0) + 1);
      }
    }
    const maxMonth = Math.max(0, ...monthCounts);
    const topMonths = maxMonth ? monthCounts.map((count, index) => ({ count, month: index + 1 })).filter((item) => item.count === maxMonth) : [];
    const topArtists = [...artistCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ja'));
    const activeMonths = monthCounts.filter((count) => count > 0).length;
    return {
      year, events: yearly, total: yearly.length, completed, upcoming, monthCounts,
      topMonth: topMonths.length ? topMonths[0] : null, topMonths, topArtist: topArtists[0] || null,
      firstEvent: yearly[0] || null, activeMonths, artistCoverage: artistCounts.size
    };
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
  }

  function formatDate(date) {
    if (!date) return '日付不明';
    const [year, month, day] = date.split('-').map(Number);
    return `${year}年${month}月${day}日`;
  }

  function makeComment(result) {
    if (!result.total) return 'この年のイベント記録は見つかりませんでした。対象年や取り込んだデータを確認してください。';
    const monthNames = result.topMonths.map((item) => `${item.month}月`).join('・');
    if (result.topMonth && result.topMonth.count >= 2) {
      return `${monthNames}がいちばん濃い月。${result.activeMonths}か月にわたって、${result.total}件のイベントが記録されました。`;
    }
    return `${result.activeMonths}か月にわたって、${result.total}件のイベントが記録されました。ひとつひとつが、この年の思い出です。`;
  }

  function renderMonthChart(result) {
    const max = Math.max(1, ...result.monthCounts);
    elements.monthChart.innerHTML = result.monthCounts.map((count, index) => {
      const height = count ? Math.max(5, (count / max) * 86) : 3;
      return `<div class="month-column" title="${index + 1}月：${count}件"><span class="month-val">${count || ''}</span><div class="month-bar ${count ? '' : 'zero'}" style="height:${height}%"></div></div>`;
    }).join('');
  }

  function buildShareText(result, userId) {
    if (!result.total) return `${result.year}年のイベント参戦記録をまとめました！\n#Eventernote #年間参戦記録`;
    const artistLine = result.topArtist ? `いちばん会いに行ったのは「${result.topArtist[0]}」！` : '';
    const monthLine = result.topMonth ? `最多は${result.topMonth.month}月の${result.topMonth.count}件。` : '';
    return `${result.year}年のイベント参戦記録 🎫\n年間 ${result.total}件（開催済み ${result.completed}件／開催予定 ${result.upcoming}件）\n${monthLine}\n${artistLine}\n今年もたくさんの思い出をありがとう！\n#Eventernote #年間参戦記録`;
  }

  function renderResult(result, userId) {
    lastResult = result;
    lastUserId = userId;
    elements.recapHeading.textContent = `${result.year}年の年間振り返り`;
    $('#recapYearTop').textContent = String(result.year);
    $('#recapYearTitle').textContent = String(result.year);
    $('#totalYearInline').textContent = String(result.year);
    $('#recapUser').textContent = `@${userId}`;
    $('#recapFooterUser').textContent = `@${userId}`;
    $('#totalEvents').textContent = String(result.total);
    $('#completedCount').textContent = String(result.completed);
    $('#upcomingCount').textContent = String(result.upcoming);
    $('#activeMonths').textContent = String(result.activeMonths);
    $('#monthHighlight').textContent = result.topMonth
      ? `最多：${result.topMonths.map((item) => `${item.month}月`).join('・')} ／ ${result.topMonth.count}件`
      : '対象年のイベント記録はありません';
    $('#topArtist').textContent = result.topArtist ? result.topArtist[0] : '出演者データなし';
    $('#topArtistCount').textContent = result.topArtist ? String(result.topArtist[1]) : '—';
    $('#firstEvent').textContent = result.firstEvent ? result.firstEvent.title : 'イベント記録なし';
    $('#firstEventDate').textContent = result.firstEvent ? formatDate(result.firstEvent.date) : '—';
    $('#yearComment').textContent = makeComment(result);
    renderMonthChart(result);

    const tableBody = $('#eventTable');
    tableBody.innerHTML = result.events.map((event) => {
      const future = event.date >= normalizeDate(new Date());
      return `<tr><td>${escapeHtml(formatDate(event.date))}</td><td>${escapeHtml(event.title)}</td><td>${escapeHtml(event.venue || '—')}</td><td>${escapeHtml((event.performers || []).join('、') || '—')}</td><td><span class="status-pill ${future ? 'future' : 'past'}">${future ? '開催予定' : '開催済み'}</span></td></tr>`;
    }).join('') || '<tr><td colspan="5">対象年のイベントはありません。</td></tr>';
    $('#dataSummary').textContent = `集計対象：${result.year}年 ／ 重複除外後 ${result.total}件 ／ 出演者情報あり ${result.events.filter((event) => event.performers.length).length}件`;
    elements.shareText.value = buildShareText(result, userId);
    updateCharCount();
    elements.resultSection.hidden = false;
    elements.resultSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function updateCharCount() {
    elements.charCount.textContent = `${elements.shareText.value.length} / 280`;
  }

  function finishImport(events, name) {
    if (!events.length) throw new Error('有効なイベントデータが見つかりませんでした。開催日とイベント名が入っているか確認してください。');
    loadedEvents = dedupeEvents(events);
    if (!elements.userId.value.trim()) elements.userId.value = name || 'imported-data';
    const userId = cleanUserId(elements.userId.value) || 'imported-data';
    elements.userId.value = userId;
    const year = Number(elements.year.value);
    const result = summarize(loadedEvents, year);
    setStatus(`${loadedEvents.length}件のイベントデータを読み込みました。${year}年の記録を表示しています。`, 'success');
    renderResult(result, userId);
  }

  async function onFetch() {
    const userId = cleanUserId(elements.userId.value);
    if (!userId) { showToast('イベンターノートのユーザーIDを入力してください。'); elements.userId.focus(); return; }
    elements.userId.value = userId;
    elements.fetchButton.disabled = true;
    elements.resultSection.hidden = true;
    try {
      const year = Number(elements.year.value);
      const events = await fetchFromEventernote(userId, year);
      if (!events.length) throw new Error('公開ページからイベント情報を読み取れませんでした。HTML / CSV / JSONの取り込みをお試しください。');
      loadedEvents = events;
      const result = summarize(events, year);
      setStatus(`${events.length}件の公開イベントを取得し、重複を除外しました。`, 'success');
      renderResult(result, userId);
    } catch (error) {
      setStatus(error.message || 'データ取得に失敗しました。', 'error');
    } finally {
      elements.fetchButton.disabled = false;
    }
  }

  async function onFileSelected(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setStatus(`${file.name} を読み込んでいます…`);
    try {
      const text = await file.text();
      const events = parseImportedData(file.name, text);
      finishImport(events, file.name.replace(/\.[^.]+$/, ''));
    } catch (error) {
      setStatus(error.message || 'ファイルを読み込めませんでした。', 'error');
    } finally {
      elements.dataFile.value = '';
    }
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

  function wrapCanvasText(ctx, text, x, y, maxWidth, lineHeight, maxLines = 3) {
    const characters = [...String(text || '')];
    let line = '';
    let lines = [];
    for (const character of characters) {
      const test = line + character;
      if (ctx.measureText(test).width > maxWidth && line) {
        lines.push(line); line = character;
      } else line = test;
    }
    if (line) lines.push(line);
    if (lines.length > maxLines) {
      lines = lines.slice(0, maxLines);
      let last = lines[maxLines - 1];
      while (ctx.measureText(last + '…').width > maxWidth && last.length) last = last.slice(0, -1);
      lines[maxLines - 1] = `${last}…`;
    }
    lines.forEach((item, index) => ctx.fillText(item, x, y + index * lineHeight));
    return lines.length;
  }

  function drawShareImage(result, userId) {
    const canvas = document.createElement('canvas');
    canvas.width = 1200; canvas.height = 1600;
    const ctx = canvas.getContext('2d');
    const bg = ctx.createLinearGradient(0, 0, 1200, 1600);
    bg.addColorStop(0, '#101426'); bg.addColorStop(.62, '#171e3a'); bg.addColorStop(1, '#282345');
    ctx.fillStyle = bg; ctx.fillRect(0, 0, 1200, 1600);
    ctx.fillStyle = 'rgba(241,126,157,.13)'; ctx.beginPath(); ctx.arc(1080, 100, 250, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,.08)'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(1080, 100, 355, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = 'rgba(119,103,232,.14)'; ctx.beginPath(); ctx.arc(30, 1400, 300, 0, Math.PI * 2); ctx.fill();

    const left = 82;
    ctx.fillStyle = '#aeb5d0'; ctx.font = '800 20px Arial, sans-serif'; ctx.letterSpacing = '4px';
    ctx.fillText('EVENTERNOTE  /  YEAR IN REVIEW', left, 78);
    ctx.fillStyle = '#dbef80'; ctx.font = '800 26px Arial, sans-serif'; ctx.textAlign = 'right'; ctx.fillText(String(result.year), 1115, 80); ctx.textAlign = 'left';
    ctx.fillStyle = '#f17e9d'; ctx.font = '800 19px Arial, sans-serif'; ctx.fillText('THIS WAS YOUR YEAR', left, 171);
    ctx.fillStyle = '#ffffff'; ctx.font = '900 136px Arial, "Noto Sans JP", sans-serif'; ctx.fillText(String(result.year), left - 8, 310);
    ctx.font = '900 51px Arial, sans-serif'; ctx.fillText('EVENTS.', left + 5, 373);
    ctx.fillStyle = '#bfc5dc'; ctx.font = '600 22px Arial, "Noto Sans JP", sans-serif'; ctx.fillText(`@${userId}`, left + 7, 422);

    roundedRect(ctx, 82, 475, 1036, 315, 25); ctx.fillStyle = 'rgba(255,255,255,.055)'; ctx.fill();
    ctx.strokeStyle = 'rgba(255,255,255,.12)'; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = '#aeb5d0'; ctx.font = '800 20px Arial, sans-serif'; ctx.letterSpacing = '3px'; ctx.fillText('TOTAL EVENTS', 125, 533);
    ctx.fillStyle = '#fff'; ctx.font = '900 198px Arial, sans-serif'; ctx.letterSpacing = '-8px'; ctx.fillText(String(result.total), 112, 725); ctx.letterSpacing = '0px';
    ctx.fillStyle = '#aeb5d0'; ctx.font = '800 17px Arial, sans-serif'; ctx.fillText(`EVENTS IN ${result.year}`, 130, 760);
    ctx.fillStyle = '#dbef80'; ctx.beginPath(); ctx.arc(765, 598, 9, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.font = '800 48px Arial, sans-serif'; ctx.fillText(String(result.completed), 790, 613);
    ctx.fillStyle = '#aeb5d0'; ctx.font = '600 19px Arial, "Noto Sans JP", sans-serif'; ctx.fillText('開催済み', 793, 647);
    ctx.fillStyle = '#f17e9d'; ctx.beginPath(); ctx.arc(765, 695, 9, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.font = '800 48px Arial, sans-serif'; ctx.fillText(String(result.upcoming), 790, 710);
    ctx.fillStyle = '#aeb5d0'; ctx.font = '600 19px Arial, "Noto Sans JP", sans-serif'; ctx.fillText('開催予定', 793, 744);

    ctx.fillStyle = '#aeb5d0'; ctx.font = '800 19px Arial, sans-serif'; ctx.letterSpacing = '3px'; ctx.fillText('01  /  MONTHLY ACTIVITY', left, 862); ctx.letterSpacing = '0px';
    ctx.fillStyle = '#fff'; ctx.font = '900 42px Arial, "Noto Sans JP", sans-serif'; ctx.fillText('イベントに参加した月。', left, 920);
    const chartX = 105, chartY = 1100, chartWidth = 980, chartHeight = 135;
    const max = Math.max(1, ...result.monthCounts);
    const barGap = 28; const barWidth = (chartWidth - barGap * 11) / 12;
    result.monthCounts.forEach((count, index) => {
      const height = count ? Math.max(8, count / max * chartHeight) : 3;
      const x = chartX + index * (barWidth + barGap);
      const gradient = ctx.createLinearGradient(0, chartY - height, 0, chartY);
      gradient.addColorStop(0, '#f17e9d'); gradient.addColorStop(1, '#796be7');
      roundedRect(ctx, x, chartY - height, barWidth, height, 8); ctx.fillStyle = gradient; ctx.fill();
      ctx.fillStyle = '#c4cbe0'; ctx.font = '700 16px Arial, sans-serif'; ctx.textAlign = 'center'; if (count) ctx.fillText(String(count), x + barWidth / 2, chartY - height - 12);
      ctx.fillStyle = '#8f97b5'; ctx.font = '700 14px Arial, sans-serif'; ctx.fillText(String(index + 1).padStart(2, '0'), x + barWidth / 2, chartY + 28);
    });
    ctx.textAlign = 'left';
    if (result.topMonth) {
      ctx.fillStyle = '#dbef80'; ctx.font = '800 19px Arial, "Noto Sans JP", sans-serif';
      ctx.fillText(`MOST ACTIVE  ${result.topMonths.map((item) => `${item.month}月`).join(' / ')}  ·  ${result.topMonth.count}件`, left, 1190);
      ctx.textAlign = 'right'; ctx.fillStyle = '#aeb5d0'; ctx.font = '700 17px Arial, sans-serif';
      ctx.fillText(`${result.activeMonths} / 12 MONTHS ACTIVE`, 1110, 1190); ctx.textAlign = 'left';
    }

    ctx.fillStyle = '#bfc5dc'; ctx.font = '600 16px Arial, \"Noto Sans JP\", sans-serif';
    wrapCanvasText(ctx, makeComment(result), left, 1230, 1020, 24, 1);
    ctx.strokeStyle = 'rgba(255,255,255,.15)'; ctx.beginPath(); ctx.moveTo(left, 1270); ctx.lineTo(1118, 1270); ctx.stroke();
    ctx.fillStyle = '#aeb5d0'; ctx.font = '800 18px Arial, sans-serif'; ctx.letterSpacing = '2px'; ctx.fillText('02  /  YOUR TOP ARTIST', left, 1320); ctx.fillText('03  /  FIRST MEMORY', 640, 1320); ctx.letterSpacing = '0px';
    ctx.fillStyle = '#f17e9d'; ctx.font = '900 42px Arial, \"Noto Sans JP\", sans-serif';
    const artist = result.topArtist ? result.topArtist[0] : '出演者データなし';
    wrapCanvasText(ctx, artist, left, 1385, 480, 49, 2);
    ctx.fillStyle = '#dbef80'; ctx.font = '900 29px Arial, sans-serif';
    ctx.fillText(result.topArtist ? `${result.topArtist[1]} EVENTS` : '—', left, 1480);
    ctx.fillStyle = '#ffffff'; ctx.font = '800 27px Arial, \"Noto Sans JP\", sans-serif';
    wrapCanvasText(ctx, result.firstEvent ? result.firstEvent.title : 'イベント記録なし', 640, 1385, 460, 36, 2);
    ctx.fillStyle = '#dbef80'; ctx.font = '700 18px Arial, \"Noto Sans JP\", sans-serif';
    ctx.fillText(result.firstEvent ? formatDate(result.firstEvent.date) : '—', 640, 1480);
    ctx.strokeStyle = 'rgba(255,255,255,.15)'; ctx.beginPath(); ctx.moveTo(left, 1510); ctx.lineTo(1118, 1510); ctx.stroke();
    ctx.fillStyle = '#8f97b5'; ctx.font = '700 15px Arial, sans-serif'; ctx.fillText('MADE OF LIVE MOMENTS.', left, 1555);
    ctx.textAlign = 'right'; ctx.fillText(`@${userId}  ·  EVENTERNOTE RECAP`, 1110, 1555); ctx.textAlign = 'left';
    return canvas;
  }

  function saveImage() {
    if (!lastResult) { showToast('先に年間記録を作成してください。'); return; }
    const canvas = drawShareImage(lastResult, lastUserId);
    const filename = `eventernote-${lastUserId}-${lastResult.year}-recap.png`.replace(/[^a-zA-Z0-9._-]/g, '_');
    canvas.toBlob((blob) => {
      if (!blob) { showToast('画像を作成できませんでした。'); return; }
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename;
      document.body.appendChild(anchor); anchor.click(); anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast('年間振り返り画像を保存しました。');
    }, 'image/png');
  }

  function downloadText(filename, text, type) {
    const blob = new Blob([text], { type });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename;
    document.body.appendChild(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function downloadJson() {
    if (!lastResult) return;
    const payload = {
      source: 'Eventernote Year in Review', userId: lastUserId, year: lastResult.year,
      exportedAt: new Date().toISOString(), events: lastResult.events
    };
    downloadText(`eventernote-${lastUserId}-${lastResult.year}.json`, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
    showToast('集計対象のJSONを保存しました。');
  }

  function downloadCsvTemplate() {
    const csv = '\uFEFFid,date,title,venue,performers\r\n';
    downloadText('eventernote-events-template.csv', csv, 'text/csv;charset=utf-8');
    showToast('CSVテンプレートを保存しました。');
  }

  async function copyShareText() {
    const text = elements.shareText.value;
    try {
      if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
      else {
        elements.shareText.focus(); elements.shareText.select();
        const copied = document.execCommand('copy');
        if (!copied) throw new Error('copy unavailable');
      }
      showToast('投稿文をコピーしました。');
    } catch (_) { showToast('コピーできませんでした。文章を選択してコピーしてください。'); }
  }

  function openX() {
    const text = elements.shareText.value.trim();
    const url = `https://twitter.com/intent/tweet?text=${encodeURIComponent(text)}`;
    const popup = window.open(url, '_blank', 'noopener,noreferrer');
    if (!popup) showToast('ポップアップがブロックされました。ブラウザの許可設定をご確認ください。');
    else showToast('Xの投稿画面を開きました。保存した画像を添付してください。');
  }

  function reRenderForSelectedYear() {
    if (!loadedEvents.length) return;
    const year = Number(elements.year.value);
    const userId = cleanUserId(elements.userId.value) || lastUserId || 'imported-data';
    renderResult(summarize(loadedEvents, year), userId);
    setStatus(`${loadedEvents.length}件のデータから${year}年の記録を再集計しました。`, 'success');
  }

  function init() {
    initYears();
    elements.fetchButton.addEventListener('click', onFetch);
    elements.dataFile.addEventListener('change', onFileSelected);
    elements.shareText.addEventListener('input', updateCharCount);
    $('#saveImage').addEventListener('click', saveImage);
    $('#downloadJson').addEventListener('click', downloadJson);
    $('#downloadTemplate').addEventListener('click', downloadCsvTemplate);
    $('#copyText').addEventListener('click', copyShareText);
    $('#openX').addEventListener('click', openX);
    elements.year.addEventListener('change', reRenderForSelectedYear);
    elements.userId.addEventListener('keydown', (event) => { if (event.key === 'Enter') onFetch(); });
  }

  init();
})();
