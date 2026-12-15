"""Public Eventernote profile reader for the Yearbook app.

Only public, unauthenticated pages are requested. The scraper deliberately
loads the selected year month-by-month and keeps a short in-memory cache.
"""
from __future__ import annotations

import math
import re
import threading
import time
from collections import OrderedDict
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlencode, urljoin, urlparse, urlunparse

import requests
from bs4 import BeautifulSoup

SITE = "https://www.eventernote.com"
USER_AGENT = (
    "Mozilla/5.0 (compatible; EventernoteYearbook/1.0; "
    "+https://github.com/ayu11039/ayu-oshi-note)"
)
REQUEST_TIMEOUT = 18
REQUEST_PAUSE = 0.7
CACHE_TTL = 300
MAX_PAGES_PER_MONTH = 40
MAX_REQUESTS_PER_YEAR = 120
PER_PAGE = 30

DATE_RE = re.compile(r"(20\d{2})-(\d{2})-(\d{2})")
EVENT_ID_RE = re.compile(r"/events/(\d+)")
TOTAL_RE = re.compile(r"参加イベント一覧\s*[\(（]\s*(\d+)")
TIME_RE = re.compile(
    r"開場\s*([^\s]+).*?開演\s*([^\s]+).*?終演\s*([^\s]+)"
)

_cache_lock = threading.Lock()
_request_lock = threading.Lock()
_last_request_at = 0.0
_base_cache: OrderedDict[str, tuple[float, dict]] = OrderedDict()
_year_cache: OrderedDict[tuple[str, int], tuple[float, dict]] = OrderedDict()


class EventernoteError(RuntimeError):
    """A readable error from the Eventernote fetcher."""


def _clean(value: str) -> str:
    return re.sub(r"\s+", " ", value or "").strip()


def normalize_user_id(value: str) -> str:
    """Accept a username or a public Eventernote profile URL."""
    value = (value or "").strip()
    if not value:
        raise EventernoteError("イベンターノートのユーザーIDを入力してください。")

    if value.startswith(("http://", "https://")):
        parsed = urlparse(value)
        if parsed.netloc.lower() not in {"www.eventernote.com", "eventernote.com"}:
            raise EventernoteError("イベンターノートのプロフィールURLを入力してください。")
        match = re.match(r"^/users/([^/]+)", parsed.path)
        if not match:
            raise EventernoteError("プロフィールURLの形式を確認してください。")
        value = match.group(1)

    # The value is inserted into a fixed Eventernote path; reject path/query syntax.
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", value):
        raise EventernoteError("ユーザーIDは半角英数字・_・-・. の64文字以内で入力してください。")
    return value


def _get_html(session: requests.Session, url: str) -> str:
    # A single shared throttle also applies when several people use a hosted copy.
    global _last_request_at
    try:
        with _request_lock:
            wait = REQUEST_PAUSE - (time.time() - _last_request_at)
            if wait > 0:
                time.sleep(wait)
            try:
                response = session.get(url, timeout=REQUEST_TIMEOUT)
            finally:
                _last_request_at = time.time()
    except requests.RequestException as exc:
        raise EventernoteError(
            "イベンターノートに接続できませんでした。通信状況を確認して、少し時間をおいて再度お試しください。"
        ) from exc

    if response.status_code == 404:
        raise EventernoteError("プロフィールが見つかりません。ユーザーIDを確認してください。")
    if response.status_code in (403, 429):
        raise EventernoteError(
            "イベンターノート側から一時的にアクセスが制限されました。時間をおいて再度お試しください。"
        )
    if response.status_code >= 400:
        raise EventernoteError(f"イベンターノートからエラー応答（{response.status_code}）が返されました。")
    response.encoding = response.apparent_encoding or "utf-8"
    return response.text


def _new_session() -> requests.Session:
    session = requests.Session()
    session.headers.update({
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "ja,en-US;q=0.8,en;q=0.6",
    })
    return session


def _parse_profile(html: str, user_id: str) -> dict:
    soup = BeautifulSoup(html, "html.parser")
    title = _clean(soup.title.get_text(" ", strip=True)) if soup.title else ""
    display_name = user_id
    if title:
        m = re.match(r"(.+?)の参加イベント一覧", title)
        if m:
            display_name = _clean(m.group(1))
    if display_name == user_id:
        for heading in soup.find_all(["h1", "h2", "h3"]):
            txt = _clean(heading.get_text(" ", strip=True))
            m = re.search(r"([^\s]+)さんの参加イベント一覧", txt)
            if m:
                display_name = m.group(1)
                break

    if soup.title:
        soup.title.decompose()
    page_text = _clean(soup.get_text(" ", strip=True))
    total_match = TOTAL_RE.search(page_text)
    total = int(total_match.group(1)) if total_match else None

    months: dict[tuple[int, int], int] = {}
    years: set[int] = set()
    for anchor in soup.find_all("a", href=True):
        href = anchor.get("href", "")
        if "year=" not in href:
            continue
        query = parse_qs(urlparse(urljoin(SITE, href)).query)
        try:
            year = int(query.get("year", [""])[0])
        except (ValueError, TypeError):
            continue
        if not 2000 <= year <= 2100:
            continue
        years.add(year)
        if "month" in query:
            try:
                month = int(query["month"][0])
            except (ValueError, TypeError):
                continue
            if 1 <= month <= 12:
                label = _clean(anchor.get_text(" ", strip=True))
                count_match = re.search(r"\d+", label)
                if count_match:
                    months[(year, month)] = int(count_match.group())

    # Some profiles omit a year-only calendar link but include month links.
    years.update(y for y, _m in months)
    return {
        "display_name": display_name,
        "total": total,
        "years": sorted(years, reverse=True),
        "months": months,
    }


def _parse_event_page(html: str) -> list[dict]:
    soup = BeautifulSoup(html, "html.parser")
    found: list[dict] = []

    for heading in soup.find_all(["h4", "h3"]):
        link = heading.find("a", href=True)
        if link is None:
            continue
        href = urljoin(SITE, link.get("href", ""))
        id_match = EVENT_ID_RE.search(href)
        title = _clean(link.get_text(" ", strip=True))
        if not id_match or not title:
            continue

        block_node = None
        block_text = ""
        node = heading
        for _ in range(8):
            node = node.parent
            if node is None:
                break
            candidate = _clean(node.get_text(" ", strip=True))
            if DATE_RE.search(candidate) and ("会場" in candidate or "開演" in candidate):
                block_node, block_text = node, candidate
                break
        if block_node is None:
            continue

        date_match = DATE_RE.search(block_text)
        if not date_match:
            continue
        date = "-".join(date_match.groups())

        venue_match = re.search(
            r"会場\s*[:：]\s*(.+?)(?=\s+開場|\s+開演|\s+終演|\s+出演者|$)",
            block_text,
        )
        venue = _clean(venue_match.group(1)) if venue_match else ""
        time_match = TIME_RE.search(block_text)
        opening = time_match.group(1) if time_match else ""
        start = time_match.group(2) if time_match else ""
        end = time_match.group(3) if time_match else ""

        performers: list[str] = []
        for performer_link in block_node.find_all("a", href=True):
            performer_href = performer_link.get("href", "")
            if "/actors/" not in performer_href and "/artists/" not in performer_href:
                continue
            name = _clean(performer_link.get_text(" ", strip=True))
            if name and name not in performers:
                performers.append(name)

        event_id = id_match.group(1)
        found.append({
            "id": event_id,
            "date": date,
            "title": title,
            "venue": venue,
            "open": opening,
            "start": start,
            "end": end,
            "who": performers,
            "url": f"{SITE}/events/{event_id}",
        })
    return found


def _max_page(html: str) -> int:
    soup = BeautifulSoup(html, "html.parser")
    max_page = 1
    for anchor in soup.find_all("a", href=True):
        query = parse_qs(urlparse(urljoin(SITE, anchor.get("href", ""))).query)
        try:
            page = int(query.get("page", ["1"])[0])
        except (ValueError, TypeError):
            continue
        max_page = max(max_page, page)
    return min(max_page, MAX_PAGES_PER_MONTH)


def _month_url(user_id: str, year: int, month: int, page: int = 1) -> str:
    params = {"year": year, "month": month}
    if page > 1:
        params["page"] = page
    return f"{SITE}/users/{user_id}/events/?{urlencode(params)}"


def _get_base(user_id: str) -> dict:
    now = time.time()
    with _cache_lock:
        cached = _base_cache.get(user_id)
        if cached and cached[0] > now:
            _base_cache.move_to_end(user_id)
            return cached[1]

    session = _new_session()
    html = _get_html(session, f"{SITE}/users/{user_id}/events")
    profile = _parse_profile(html, user_id)
    if not profile["years"]:
        # The user page can still be valid even if Eventernote changes its calendar markup.
        current_year = datetime.now(timezone.utc).year
        profile["years"] = [current_year]
    profile["source_url"] = f"{SITE}/users/{user_id}/events"

    with _cache_lock:
        _base_cache[user_id] = (now + CACHE_TTL, profile)
        _base_cache.move_to_end(user_id)
        while len(_base_cache) > 100:
            _base_cache.popitem(last=False)
    return profile


def get_year_events(raw_user_id: str, year: int) -> dict:
    user_id = normalize_user_id(raw_user_id)
    if not 2000 <= int(year) <= 2100:
        raise EventernoteError("年の指定が正しくありません。")
    year = int(year)

    cache_key = (user_id, year)
    now = time.time()
    with _cache_lock:
        cached = _year_cache.get(cache_key)
        if cached and cached[0] > now:
            _year_cache.move_to_end(cache_key)
            return cached[1]

    profile = _get_base(user_id)
    if profile["years"] and year not in profile["years"]:
        # Permit years outside the calendar list to produce an empty year rather than fail.
        if year < min(profile["years"]) or year > max(profile["years"]):
            return {
                "user_id": user_id,
                "display_name": profile["display_name"],
                "year": year,
                "available_years": profile["years"],
                "profile_total": profile["total"],
                "events": [],
                "warnings": [],
                "source_url": profile["source_url"],
                "updated_at": datetime.now().astimezone().isoformat(timespec="minutes"),
            }

    session = _new_session()
    events_by_id: dict[str, dict] = {}
    warnings: list[str] = []
    request_count = 0
    months_with_events = [
        (month, profile["months"].get((year, month)))
        for month in range(1, 13)
        if profile["months"].get((year, month), 0) > 0
    ]

    for month, expected_count in months_with_events:
        if request_count >= MAX_REQUESTS_PER_YEAR:
            warnings.append("取得ページ数の安全上限に達したため、一部の月を省略しました。")
            break

        first_url = _month_url(user_id, year, month, 1)
        html = _get_html(session, first_url)
        request_count += 1
        first_page_events = _parse_event_page(html)
        for event in first_page_events:
            events_by_id[event["id"]] = event

        inferred_pages = math.ceil((expected_count or 0) / PER_PAGE) if expected_count else 1
        last_page = max(_max_page(html), inferred_pages)
        last_page = min(last_page, MAX_PAGES_PER_MONTH)
        if expected_count and inferred_pages > MAX_PAGES_PER_MONTH:
            warnings.append(f"{month}月は件数が非常に多いため、先頭{MAX_PAGES_PER_MONTH}ページまで取得しました。")

        pages_fetched = 1
        for page in range(2, last_page + 1):
            if request_count >= MAX_REQUESTS_PER_YEAR:
                warnings.append("取得ページ数の安全上限に達したため、残りのページを省略しました。")
                break
            page_html = _get_html(session, _month_url(user_id, year, month, page))
            request_count += 1
            pages_fetched += 1
            page_events = _parse_event_page(page_html)
            before = len(events_by_id)
            for event in page_events:
                events_by_id[event["id"]] = event
            # A blank/duplicate-only page is a reliable end marker.
            if not page_events or len(events_by_id) == before:
                break

        month_items = [e for e in events_by_id.values() if e["date"].startswith(f"{year}-{month:02d}-")]
        if expected_count is not None and len(month_items) != expected_count:
            warnings.append(
                f"{month}月はサイト表示の件数（{expected_count}件）と取得件数（{len(month_items)}件）が一致しません。"
            )

    events = sorted(
        events_by_id.values(),
        key=lambda item: (item.get("date", ""), item.get("title", "")),
        reverse=True,
    )
    result = {
        "user_id": user_id,
        "display_name": profile["display_name"],
        "year": year,
        "available_years": profile["years"],
        "profile_total": profile["total"],
        "events": events,
        "event_count": len(events),
        "warnings": list(dict.fromkeys(warnings)),
        "source_url": profile["source_url"],
        "updated_at": datetime.now().astimezone().isoformat(timespec="minutes"),
        "request_count": request_count,
    }

    with _cache_lock:
        _year_cache[cache_key] = (now + CACHE_TTL, result)
        _year_cache.move_to_end(cache_key)
        while len(_year_cache) > 200:
            _year_cache.popitem(last=False)
    return result
