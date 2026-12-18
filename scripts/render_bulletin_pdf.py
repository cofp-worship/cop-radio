"""주보 종이판(3단 Legal) PDF 만들기.
Apps Script 공개 주소의 종이주보 화면(?v=print)을 크롬으로 열어 그대로 PDF로 저장합니다.
out/ 폴더에 <주일날짜>.pdf 와 index.json 을 만들고, 내용이 바뀐 주만 다시 만듭니다."""
import hashlib, json, os, sys, time, urllib.request
from playwright.sync_api import sync_playwright

API = 'https://script.google.com/macros/s/AKfycbylAEWmowqYw1SfX7Wqqin7gA1swo6O1333ejTQvlErdztQQtS_OpOTp9qS1FwIhRsO/exec'
OUT = sys.argv[1] if len(sys.argv) > 1 else 'out'
KEEP = 12

def api(fn, **kw):
    q = '&'.join(f'{k}={v}' for k, v in kw.items())
    with urllib.request.urlopen(f'{API}?api=1&fn={fn}' + ('&' + q if q else ''), timeout=90) as r:
        return json.loads(r.read().decode())

def day(s):
    s = str(s or '')[:10]
    return s if len(s) == 10 and s[4] == '-' and s[7] == '-' else ''

os.makedirs(OUT, exist_ok=True)
idx_path = os.path.join(OUT, 'index.json')
index = json.load(open(idx_path)) if os.path.exists(idx_path) else {}

dates = []
try:                                            # 홈페이지에 지금 보이는 주 (다음 주 주보는 금요일 오후 5시 공개 뒤에만)
    d = day(api('getPublicData').get('info', {}).get('발행일'))
    if d: dates.append(d)
except Exception as e: print('skip public data', e)
try:                                            # 최근 보관된 주 (아직 PDF가 없는 것만)
    for a in api('getArchiveList')[:6]:
        d = day(a.get('d'))
        if d and not a.get('pdf') and d not in dates and d not in index: dates.append(d)
except Exception as e: print('skip archive list', e)
print('weeks:', dates)

changed = False
with sync_playwright() as pw:
    b = pw.chromium.launch(executable_path=os.environ.get('CHROME') or None)
    for d in dates:
        p = b.new_page(viewport={'width': 1500, 'height': 1000})
        try:
            p.goto(f'{API}?v=print&d={d}', timeout=90000)
            fr = None
            for _ in range(60):
                fr = next((f for f in p.frames if f.evaluate("()=>!!(window.FIT_RESULT && document.querySelector('.sheet'))")), None)
                if fr: break
                time.sleep(1)
            if not fr: print(d, 'not rendered'); continue
            if day(fr.evaluate("()=>DATA.info['발행일']")) != d: print(d, 'date mismatch, skip'); continue
            fr.evaluate("()=>document.fonts.ready")
            body = fr.evaluate("()=>document.getElementById('app').innerHTML")
            # 내용뿐 아니라 디자인(글꼴·색 등 스타일)이 바뀌어도 PDF를 다시 만들도록 스타일도 함께 비교
            style = fr.evaluate("()=>[...document.querySelectorAll('style,link[rel=stylesheet]')]"
                                ".map(s=>s.tagName==='LINK'?s.href:s.textContent).join('\\n')")
            h = hashlib.sha256((body + '\n' + style).encode()).hexdigest()[:16]
            if index.get(d, {}).get('hash') == h and os.path.exists(os.path.join(OUT, d + '.pdf')):
                print(d, 'unchanged'); continue
            html = fr.content()
            q = b.new_page()
            q.set_content(html, wait_until='networkidle', timeout=90000)
            q.wait_for_function("()=>!!window.FIT_RESULT", timeout=60000)
            q.evaluate("()=>document.fonts.ready")
            q.wait_for_timeout(800)
            q.emulate_media(media='print')
            q.pdf(path=os.path.join(OUT, d + '.pdf'), width='14in', height='8.5in', print_background=True,
                  margin={'top': '0', 'right': '0', 'bottom': '0', 'left': '0'}, prefer_css_page_size=True)
            q.close()
            index[d] = {'hash': h, 'file': d + '.pdf', 'updated': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}
            changed = True; print(d, 'pdf made', h)
        finally:
            p.close()
    b.close()

for d in sorted(index)[:-KEEP]:                # 오래된 것은 정리
    try: os.remove(os.path.join(OUT, index[d]['file']))
    except OSError: pass
    del index[d]; changed = True
json.dump(index, open(idx_path, 'w'), ensure_ascii=False, indent=1, sort_keys=True)
print('changed' if changed else 'no change')
