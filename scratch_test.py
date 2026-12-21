import urllib.request
import re

def fetch(url, ref):
    req = urllib.request.Request(url, headers={
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': ref
    })
    try:
        with urllib.request.urlopen(req) as resp:
            return resp.read().decode('utf-8', errors='ignore')
    except Exception as e:
        return f"Error: {e}"

html = fetch('https://luminscdn.xyz/e/fqdiiikrk5ct', 'https://supjav.com/')
print('Luminscdn length:', len(html))
open('scratch_lulu.html', 'w', encoding='utf-8').write(html)
print('Saved scratch_lulu.html')

earn_html = fetch('https://evsishere.xyz/embed/l9kh0qjgszwj', 'https://supjav.com/')
print('Earnvids length:', len(earn_html))
open('scratch_earn.html', 'w', encoding='utf-8').write(earn_html)
print('Saved scratch_earn.html')
