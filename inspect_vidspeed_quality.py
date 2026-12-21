import urllib.request
import json

filecode = "124d2697b700"
url = "https://vvaassjjav.xyz/api/stream"
data = json.dumps({"filecode": filecode, "device": "web", "codecs": []}).encode('utf-8')
req = urllib.request.Request(url, data=data, headers={
    "User-Agent": "Mozilla/5.0",
    "Referer": f"https://vvaassjjav.xyz/e/{filecode}",
    "Content-Type": "application/json"
})
try:
    with urllib.request.urlopen(req) as resp:
        res = json.loads(resp.read().decode('utf-8'))
        print("VidSpeed API keys:", list(res.keys()))
        print("streaming_url:", res.get("streaming_url"))
        print("qualities:", res.get("qualities"))
        
        stream_url = res.get("streaming_url")
        if stream_url:
            r = urllib.request.Request(stream_url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(r) as r_stream:
                m3u8 = r_stream.read().decode('utf-8')
                print("\nVidSpeed M3U8 content:\n", m3u8[:500])
except Exception as e:
    print("Error:", e)
