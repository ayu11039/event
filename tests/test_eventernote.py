import unittest

from eventernote import _parse_event_page, _parse_profile, normalize_user_id


PROFILE_HTML = '''
<html><head><title>Ayu/ayu_11039の参加イベント一覧 (3) Eventernote</title></head>
<body>
<h2>ayu_11039さんの参加イベント一覧(3件)</h2>
<div class="calendar">
  <a href="/users/ayu_11039/events/?year=2026">2026年</a>
  <a href="/users/ayu_11039/events/?year=2026&amp;month=3">2</a>
  <a href="/users/ayu_11039/events/?year=2025">2025年</a>
</div>
</body></html>
'''

EVENT_HTML = '''
<html><body><ul>
<li>
  <div><span>2026-03-21 (土)</span>
    <h4><a href="/events/12345">テストライブ</a></h4>
    <p>会場: テストホール 開場 17:00 開演 18:00 終演 20:00</p>
    <p>出演者: <a href="/actors/99">テスト声優</a></p>
  </div>
</li>
</ul></body></html>
'''


class ParserTests(unittest.TestCase):
    def test_normalize_id_and_profile_url(self):
        self.assertEqual(normalize_user_id('ayu_11039'), 'ayu_11039')
        self.assertEqual(normalize_user_id('https://www.eventernote.com/users/ayu_11039'), 'ayu_11039')

    def test_profile_calendar(self):
        profile = _parse_profile(PROFILE_HTML, 'ayu_11039')
        self.assertEqual(profile['total'], 3)
        self.assertEqual(profile['years'], [2026, 2025])
        self.assertEqual(profile['months'][(2026, 3)], 2)

    def test_event_fields(self):
        events = _parse_event_page(EVENT_HTML)
        self.assertEqual(len(events), 1)
        event = events[0]
        self.assertEqual(event['id'], '12345')
        self.assertEqual(event['date'], '2026-03-21')
        self.assertEqual(event['title'], 'テストライブ')
        self.assertEqual(event['venue'], 'テストホール')
        self.assertEqual(event['start'], '18:00')
        self.assertEqual(event['who'], ['テスト声優'])


if __name__ == '__main__':
    unittest.main()
