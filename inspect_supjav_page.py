import urllib.request
from bs4 import BeautifulSoup
from curl_cffi import requests

# Fetch a real SupJav page
session = requests.Session(impersonate="chrome124")
headers = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Referer": "https://supjav.com/"
}

res = session.get("https://supjav.com/category/uncensored-jav", headers=headers)
print("Listing status:", res.status_code)
soup = BeautifulSoup(res.text, "html.parser")
posts = soup.select(".post a[href*='/']")
sample_url = None
for p in posts:
    href = p.get('href', '')
    if '/uncensored-jav/' in href or '/category/' not in href and len(href) > 25:
        sample_url = href
        break

print("Sample video URL:", sample_url)
if sample_url:
    res2 = session.get(sample_url, headers=headers)
    print("Detail status:", res2.status_code)
    soup2 = BeautifulSoup(res2.text, "html.parser")
    
    cd_servers = soup2.select(".cd-server")
    print("cd-server count:", len(cd_servers))
    all_btns = soup2.select(".btn-server")
    print("btn-server count:", len(all_btns))
    for b in all_btns:
        print(f"  btn: text='{b.get_text().strip()}', class='{b.get('class')}', data-link='{b.get('data-link')[:25] if b.get('data-link') else None}'")
