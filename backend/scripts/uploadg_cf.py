#!/usr/bin/env python3
"""Uploadg Cloudflare + free-proxy fallback helper.

Invoked by the Go processor only when a direct Uploadg request hits a
Cloudflare challenge (or when a master download needs a proxy route).

It reuses the fleet's existing Scrapling stealth fetcher and the
scraper/proxy_pool.py free-proxy harvester:

  escalate order for a blocked GET (bootstrap):
    1. curl_cffi Chrome TLS with cached cookies
    2. Scrapling StealthyFetcher (solve_cloudflare) on system Chrome
    3. harvested free proxies from scraper.proxy_pool (curl_cffi TLS)
    4. Scrapling StealthyFetcher through a harvested proxy

It exchanges one JSON request on stdin for one JSON response on stdout.
All diagnostics go to stderr so stdout always stays parseable.
"""

from __future__ import annotations

import base64
import contextlib
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

ROOT = Path(__file__).resolve().parents[1]  # backend/
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
STATE_PATH = Path(
    os.environ.get("UPLOADG_CF_STATE")
    or (ROOT / ".cache" / "uploadg_cf_session.json")
)
CSRF_RE = re.compile(r'csrf_token":"([^"]+)"')
CF_MARKERS = (
    "just a moment",
    "challenge-platform",
    "cf-chl",
    "attention required",
    "checking your browser",
    "enable javascript",
    "cf-mitigated",
)


def is_cf_challenge(status: int, headers: Dict[str, Any], body: bytes) -> bool:
    if status in (429, 503):
        return True
    h = {str(k).lower(): str(v).lower() for k, v in (headers or {}).items()}
    if "challenge" in h.get("cf-mitigated", ""):
        return True
    head = (body[:4096] if isinstance(body, (bytes, bytearray)) else b"").decode(
        "utf-8", "ignore"
    ).lower()
    return any(m in head for m in CF_MARKERS)


def load_state() -> Dict[str, Any]:
    try:
        data = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {"cookies": {}, "user_agent": UA, "csrf": "", "saved_at": 0}


def save_state(state: Dict[str, Any]) -> None:
    try:
        state["saved_at"] = time.time()
        STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = STATE_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(state), encoding="utf-8")
        os.replace(tmp, STATE_PATH)
    except Exception as exc:
        print(f"[uploadg-cf] state save failed: {exc}", file=sys.stderr)


def merge_cookies(state: Dict[str, Any], resp: Any) -> None:
    cookies = dict(state.get("cookies") or {})
    raw = getattr(resp, "cookies", None)
    try:
        if raw is not None and hasattr(raw, "items"):
            for k, v in raw.items():
                if str(k) != "" and str(v) != "":
                    cookies[str(k)] = str(v)
        elif raw:
            for c in raw:
                if isinstance(c, dict) and c.get("name"):
                    cookies[str(c["name"])] = str(c.get("value", ""))
    except Exception:
        pass
    state["cookies"] = cookies


def extract_csrf(html: str) -> str:
    m = CSRF_RE.search(html or "")
    return m.group(1) if m else ""


def find_chrome() -> str:
    env = (os.environ.get("CHROME146_PATH") or "").strip()
    candidates = [
        env,
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        "/usr/bin/google-chrome",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
    ]
    for c in candidates:
        if c and os.path.isfile(c):
            return c
    return ""


def cffi_request(
    method: str,
    url: str,
    headers: Dict[str, str],
    data: Optional[bytes],
    proxy: Optional[str],
    timeout: float,
    state: Dict[str, Any],
) -> Any:
    from curl_cffi import requests as cffi_requests

    h = dict(headers or {})
    h.setdefault("User-Agent", state.get("user_agent") or UA)
    cookies = state.get("cookies") or {}
    kwargs: Dict[str, Any] = {
        "method": method,
        "url": url,
        "headers": h,
        "impersonate": "chrome124",
        "timeout": timeout,
        "allow_redirects": True,
    }
    if data:
        kwargs["data"] = data
    if cookies:
        kwargs["cookies"] = cookies
    if proxy:
        kwargs["proxies"] = {"http": proxy, "https": proxy}
    return cffi_requests.request(**kwargs)


def stealth_request(
    url: str, proxy: Optional[str], timeout_ms: int
) -> Optional[Any]:
    try:
        from scrapling.fetchers import StealthyFetcher
    except Exception as exc:
        print(f"[uploadg-cf] scrapling unavailable: {exc}", file=sys.stderr)
        return None
    chrome = find_chrome()
    base: Dict[str, Any] = {
        "solve_cloudflare": True,
        "headless": True,
        "network_idle": True,
        "timeout": timeout_ms,
    }
    if proxy:
        base["proxy"] = proxy
    attempts: List[Dict[str, Any]] = []
    if chrome:
        attempts.append({**base, "executable_path": chrome})
    attempts.append({**base, "real_chrome": True})
    attempts.append(base)
    for idx, kwargs in enumerate(attempts):
        try:
            print(
                f"[uploadg-cf] Scrapling stealth attempt {idx + 1} "
                f"(proxy={'yes' if proxy else 'no'})",
                file=sys.stderr,
            )
            return StealthyFetcher.fetch(url, **kwargs)
        except Exception as exc:
            print(f"[uploadg-cf] stealth attempt failed: {exc}", file=sys.stderr)
    return None


def adopt_stealth_response(state: Dict[str, Any], resp: Any) -> bytes:
    body = bytes(getattr(resp, "body", b"") or b"")
    headers = dict(getattr(resp, "headers", {}) or {})
    merge_cookies(state, resp)
    try:
        req_headers = getattr(resp, "request_headers", {}) or {}
        ua = req_headers.get("user-agent") or req_headers.get("User-Agent")
        if ua:
            state["user_agent"] = str(ua)
    except Exception:
        pass
    html = body.decode(getattr(resp, "encoding", "utf-8") or "utf-8", "ignore")
    csrf = extract_csrf(html)
    if csrf:
        state["csrf"] = csrf
    status = int(getattr(resp, "status", 0) or 0)
    if status != 200 or is_cf_challenge(status, headers, body):
        return b""
    return body


def proxy_pool():
    try:
        from scraper.proxy_pool import GLOBAL_PROXY_POOL

        return GLOBAL_PROXY_POOL
    except Exception as exc:
        print(f"[uploadg-cf] proxy pool unavailable: {exc}", file=sys.stderr)
        return None


def harvest_proxies(target_url: str) -> List[str]:
    pool = proxy_pool()
    if pool is None:
        return []
    try:
        # Load persisted survivors and run a synchronous harvest for this host
        # so the first blocked Uploadg request does not have to wait for a
        # background thread to warm up.
        pool._load_state()  # noqa: SLF001 - internal helper script
        if pool.affinity_count(target_url) < 1:
            max_probes = int(os.environ.get("UPLOADG_PROXY_MAX_PROBES", "180"))
            workers = int(os.environ.get("UPLOADG_PROXY_WORKERS", "60"))
            print(
                f"[uploadg-cf] harvesting free proxies for {target_url} "
                f"(budget {max_probes})",
                file=sys.stderr,
            )
            pool.refresh(targets=[target_url], max_probes=max_probes, workers=workers)
            pool._save_state()  # noqa: SLF001
    except Exception as exc:
        print(f"[uploadg-cf] proxy harvest failed: {exc}", file=sys.stderr)
    return pool


def try_proxied(
    method: str,
    url: str,
    headers: Dict[str, str],
    data: Optional[bytes],
    timeout: float,
    state: Dict[str, Any],
    attempts: int = 4,
) -> Optional[Any]:
    pool = harvest_proxies(url)
    if pool is None:
        return None
    tried: List[str] = []
    for i in range(attempts):
        try:
            proxy = pool.get_proxy(target_url=url, rotate=True, exclude=tried)
        except Exception:
            proxy = None
        if not proxy:
            break
        tried.append(proxy)
        started = time.time()
        try:
            resp = cffi_request(
                method, url, headers, data, proxy, timeout, state
            )
            body = bytes(getattr(resp, "content", b"") or b"")
            hdrs = dict(getattr(resp, "headers", {}) or {})
            status = int(getattr(resp, "status_code", 0) or 0)
            if status and not is_cf_challenge(status, hdrs, body):
                pool.report_success(
                    proxy, url, int((time.time() - started) * 1000)
                )
                pool._save_state()  # noqa: SLF001
                print(
                    f"[uploadg-cf] proxy route ok via {proxy.split('@')[-1]} "
                    f"(HTTP {status})",
                    file=sys.stderr,
                )
                return resp
        except Exception as exc:
            print(f"[uploadg-cf] proxy attempt {i + 1} error: {exc}", file=sys.stderr)
        try:
            pool.report_failure(proxy, url)
        except Exception:
            pass
    try:
        if pool is not None:
            pool._save_state()  # noqa: SLF001
    except Exception:
        pass
    return None


def bootstrap(base_url: str, timeout: float, state: Dict[str, Any]) -> Dict[str, Any]:
    """Ensure we hold fresh cookies/UA/csrf for Uploadg."""
    headers = {"Accept": "text/html,application/xhtml+xml,*/*;q=0.8"}
    try:
        resp = cffi_request("GET", base_url, headers, None, None, timeout, state)
        body = bytes(getattr(resp, "content", b"") or b"")
        hdrs = dict(getattr(resp, "headers", {}) or {})
        status = int(getattr(resp, "status_code", 0) or 0)
        if status == 200 and not is_cf_challenge(status, hdrs, body):
            merge_cookies(state, resp)
            state["csrf"] = extract_csrf(body.decode("utf-8", "ignore")) or state.get("csrf", "")
            save_state(state)
            return {"ok": True, "via": "curl_cffi", "status": status}
        print(f"[uploadg-cf] direct bootstrap blocked (HTTP {status})", file=sys.stderr)
    except Exception as exc:
        print(f"[uploadg-cf] direct bootstrap error: {exc}", file=sys.stderr)

    # Scrapling stealth browser directly.
    timed = stealth_request(base_url, None, int(max(30.0, timeout) * 1000))
    if timed is not None:
        body = adopt_stealth_response(state, timed)
        if body:
            save_state(state)
            return {"ok": True, "via": "scrapling", "status": 200}

    # Free-proxy route (curl_cffi TLS through harvested proxies).
    proxied = try_proxied("GET", base_url, headers, None, timeout, state)
    if proxied is not None:
        body = bytes(getattr(proxied, "content", b"") or b"")
        merge_cookies(state, proxied)
        state["csrf"] = extract_csrf(body.decode("utf-8", "ignore")) or state.get("csrf", "")
        state["proxy_until"] = time.time() + 1800
        save_state(state)
        return {"ok": True, "via": "proxy", "status": int(getattr(proxied, "status_code", 200) or 200)}

    # Last resort: stealth browser through a harvested proxy.
    pool = proxy_pool()
    proxy = None
    if pool is not None:
        try:
            proxy = pool.get_proxy(target_url=base_url, rotate=True)
        except Exception:
            proxy = None
    if proxy:
        timed = stealth_request(base_url, proxy, int(max(30.0, timeout) * 1000))
        if timed is not None:
            body = adopt_stealth_response(state, timed)
            if body:
                state["proxy_until"] = time.time() + 1800
                save_state(state)
                return {"ok": True, "via": "stealthy-proxy", "status": 200}
    return {"ok": False, "error": "could not clear Cloudflare for uploadg.com", "status": 0}


def handle_bootstrap(req: Dict[str, Any]) -> Dict[str, Any]:
    state = load_state()
    state["user_agent"] = state.get("user_agent") or UA
    url = str(req.get("url") or "https://uploadg.com/")
    timeout = float(req.get("timeout") or 45)
    res = bootstrap(url, timeout, state)
    if not res.get("ok"):
        return {"ok": False, "error": res.get("error", "bootstrap failed"), "status": 0}
    return {
        "ok": True,
        "status": 200,
        "csrf": state.get("csrf", ""),
        "cookies": state.get("cookies") or {},
        "user_agent": state.get("user_agent") or UA,
        "via": res.get("via", ""),
    }


def do_request(
    method: str,
    url: str,
    headers: Dict[str, str],
    data: Optional[bytes],
    timeout: float,
    state: Dict[str, Any],
) -> Optional[Any]:
    h = dict(headers or {})
    if state.get("csrf") and not any(k.lower() == "x-csrf-token" for k in h):
        h["X-CSRF-TOKEN"] = state["csrf"]
    if time.time() < float(state.get("proxy_until") or 0):
        resp = try_proxied(method, url, h, data, timeout, state)
        if resp is not None:
            merge_cookies(state, resp)
            save_state(state)
            return resp
        state["proxy_until"] = 0
        save_state(state)
    try:
        resp = cffi_request(method, url, h, data, None, timeout, state)
        body = bytes(getattr(resp, "content", b"") or b"")
        hdrs = dict(getattr(resp, "headers", {}) or {})
        status = int(getattr(resp, "status_code", 0) or 0)
        if status and not is_cf_challenge(status, hdrs, body):
            merge_cookies(state, resp)
            save_state(state)
            return resp
        print(f"[uploadg-cf] request blocked (HTTP {status} {url})", file=sys.stderr)
    except Exception as exc:
        print(f"[uploadg-cf] request error: {exc}", file=sys.stderr)

    boot = bootstrap("https://uploadg.com/", timeout, state)
    if boot.get("ok"):
        h = dict(headers or {})
        if state.get("csrf"):
            h["X-CSRF-TOKEN"] = state["csrf"]
        try:
            resp = cffi_request(method, url, h, data, None, timeout, state)
            body = bytes(getattr(resp, "content", b"") or b"")
            hdrs = dict(getattr(resp, "headers", {}) or {})
            status = int(getattr(resp, "status_code", 0) or 0)
            if status and not is_cf_challenge(status, hdrs, body):
                merge_cookies(state, resp)
                save_state(state)
                return resp
        except Exception as exc:
            print(f"[uploadg-cf] retry after bootstrap error: {exc}", file=sys.stderr)

    resp = try_proxied(method, url, h, data, timeout, state)
    if resp is not None:
        merge_cookies(state, resp)
        state["proxy_until"] = time.time() + 1800
        save_state(state)
        return resp
    return None


def handle_request(req: Dict[str, Any]) -> Dict[str, Any]:
    state = load_state()
    state["user_agent"] = state.get("user_agent") or UA
    method = str(req.get("method") or "GET").upper()
    url = str(req.get("url") or "")
    headers = {str(k): str(v) for k, v in (req.get("headers") or {}).items()}
    body_b64 = req.get("body_b64") or ""
    data = base64.b64decode(body_b64) if body_b64 else None
    timeout = float(req.get("timeout") or 45)
    resp = do_request(method, url, headers, data, timeout, state)
    if resp is None:
        return {"ok": False, "error": "uploadg request blocked by Cloudflare on every route", "status": 0}
    content = bytes(getattr(resp, "content", b"") or b"")
    hdrs = {str(k): str(v) for k, v in (getattr(resp, "headers", {}) or {}).items()}
    status = int(getattr(resp, "status_code", 0) or 0)
    via = "curl_cffi"
    if any(c in hdrs for c in ("cf-ray", "CF-RAY")):
        via = "curl_cffi-cf"
    body_text = content.decode("utf-8", "ignore")
    csrf = extract_csrf(body_text)
    if csrf:
        state["csrf"] = csrf
        save_state(state)
    return {
        "ok": True,
        "status": status,
        "headers": hdrs,
        "body_b64": base64.b64encode(content).decode("ascii"),
        "cookies": state.get("cookies") or {},
        "csrf": state.get("csrf", ""),
        "user_agent": state.get("user_agent") or UA,
        "via": via,
    }


TURNSTILE_API = (
    "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
)
TURNSTILE_RENDER_JS = """
(sitekey) => {
  if (window.__uploadgTs) return window.__uploadgTs;
  const el = document.createElement('div');
  el.id = 'uploadg-ts-mount';
  el.style.cssText = 'position:fixed;left:20px;top:20px;width:320px;height:90px;z-index:2147483647;background:#fff;';
  document.body.appendChild(el);
  const state = { token: '', error: '', rendered: false };
  window.__uploadgTs = state;
  window.turnstile.render(el, {
    sitekey: sitekey,
    callback: (tok) => { state.token = String(tok || ''); },
    'error-callback': (code) => { state.error = 'turnstile error ' + String(code); },
    'expired-callback': () => { state.token = ''; },
    'timeout-callback': () => { state.error = 'turnstile timeout-callback'; },
  });
  state.rendered = true;
  return state;
}
"""


def _turnstile_click_checkbox(page: Any, log: Any) -> bool:
    """Click the interactive Turnstile checkbox inside its challenge iframe."""
    for fr in page.frames:
        if "challenges.cloudflare.com" not in (fr.url or ""):
            continue
        for sel in ("input[type='checkbox']", "#cf-chl-widget-input", "label"):
            try:
                loc = fr.locator(sel).first
                if loc.count() > 0:
                    loc.click(timeout=3000)
                    log(f"clicked turnstile checkbox via {sel}")
                    return True
            except Exception as exc:
                log(f"turnstile selector click failed ({sel}): {exc}")
        try:
            box = fr.frame_element().bounding_box()
            if box and box.get("width") and box.get("height"):
                x = box["x"] + 30
                y = box["y"] + box["height"] / 2
                page.mouse.move(x, y, steps=6)
                page.mouse.click(x, y)
                log("clicked turnstile widget checkbox area")
                return True
        except Exception as exc:
            log(f"turnstile area click failed: {exc}")
    return False


def handle_turnstile(req: Dict[str, Any]) -> Dict[str, Any]:
    """Mint a Cloudflare Turnstile token for Uploadg's share gate.

    Uploadg's share-gate verify now answers 422 turnstile_required without a
    token. The widget must run in a real Chrome window (plain Playwright):
    patchright's isolated world silently drops injected script tags, and a
    headless browser is left spinning on 'Verifying...' forever.
    """
    sitekey = str(req.get("sitekey") or "").strip()
    if not sitekey:
        return {"ok": False, "error": "missing turnstile sitekey", "status": 0}
    url = str(req.get("url") or "https://uploadg.com/")
    timeout = float(req.get("timeout") or 90)
    proxy = str(req.get("proxy") or "").strip() or None
    try:
        from playwright.sync_api import sync_playwright
    except Exception as exc:
        return {"ok": False, "error": f"playwright unavailable: {exc}", "status": 0}

    def log(msg: str) -> None:
        print(f"[uploadg-turnstile] {msg}", file=sys.stderr)

    token = ""
    error = ""
    ua = UA
    cookies: Dict[str, str] = {}
    try:
        with sync_playwright() as pw:
            browser = None
            launch_err = ""
            variants: List[Dict[str, Any]] = [{"channel": "chrome"}, {"channel": "msedge"}]
            chrome = find_chrome()
            if chrome:
                variants.insert(1, {"executable_path": chrome})
            args = [
                "--disable-blink-features=AutomationControlled",
                "--no-sandbox",
                "--disable-dev-shm-usage",
            ]
            for variant in variants:
                try:
                    # Headed on purpose: headless Chrome is detected by
                    # Turnstile and the widget never leaves 'Verifying...'.
                    browser = pw.chromium.launch(headless=False, args=args, **variant)
                    log(f"launched browser via {next(iter(variant.items()))}")
                    break
                except Exception as exc:
                    launch_err = str(exc)
            if browser is None:
                return {
                    "ok": False,
                    "error": f"could not launch browser: {launch_err[:200]}",
                    "status": 0,
                }
            try:
                ctx_kwargs: Dict[str, Any] = {
                    "viewport": {"width": 1280, "height": 800},
                    "locale": "en-US",
                }
                if proxy:
                    ctx_kwargs["proxy"] = {"server": proxy}
                ctx = browser.new_context(**ctx_kwargs)
                page = ctx.new_page()
                page.set_default_timeout(int(max(20.0, timeout) * 1000))
                page.goto(
                    url,
                    wait_until="domcontentloaded",
                    timeout=int(max(20.0, timeout) * 1000),
                )
                page.wait_for_timeout(800)
                try:
                    page.wait_for_function(
                        "() => typeof window.turnstile !== 'undefined'", timeout=3000
                    )
                except Exception:
                    page.add_script_tag(url=TURNSTILE_API)
                    page.wait_for_function(
                        "() => typeof window.turnstile !== 'undefined'", timeout=15000
                    )
                page.evaluate(TURNSTILE_RENDER_JS, sitekey)

                started = time.time()
                deadline = started + max(30.0, timeout)
                clicks = 0
                while time.time() < deadline:
                    state = page.evaluate("() => window.__uploadgTs || {}")
                    if state.get("token"):
                        token = str(state["token"])
                        break
                    if state.get("error"):
                        error = str(state["error"])
                        break
                    if clicks < 3 and time.time() - started > 4 + clicks * 7:
                        if _turnstile_click_checkbox(page, log):
                            clicks += 1
                    page.wait_for_timeout(1000)
                if not token and not error:
                    error = "turnstile token not issued before deadline"
                try:
                    ua = page.evaluate("() => navigator.userAgent") or UA
                except Exception:
                    pass
                try:
                    cookies = {
                        str(c["name"]): str(c["value"]) for c in ctx.cookies()
                    }
                except Exception:
                    cookies = {}
                if not token:
                    try:
                        page.screenshot(
                            path=str(STATE_PATH.with_name("uploadg_turnstile_fail.png"))
                        )
                    except Exception:
                        pass
            finally:
                try:
                    browser.close()
                except Exception:
                    pass
    except Exception as exc:
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}", "status": 0}

    if not token:
        return {
            "ok": False,
            "error": error or "turnstile failed",
            "status": 0,
            "cookies": cookies,
            "user_agent": ua,
        }
    return {
        "ok": True,
        "status": 200,
        "token": token,
        "cookies": cookies,
        "user_agent": ua,
        "via": "playwright",
    }


def handle_proxy(req: Dict[str, Any]) -> Dict[str, Any]:
    target = str(req.get("url") or "https://uploadg.com/")
    pool = harvest_proxies(target)
    if pool is None:
        return {"ok": False, "error": "proxy pool unavailable", "status": 0}
    proxy = None
    try:
        proxy = pool.get_proxy(target_url=target, rotate=True)
    except Exception as exc:
        return {"ok": False, "error": f"proxy lookup failed: {exc}", "status": 0}
    if not proxy:
        return {"ok": False, "error": "no working free proxy available", "status": 0}
    return {"ok": True, "proxy": proxy, "via": "proxy-pool", "status": 200}


def handle_report(req: Dict[str, Any]) -> Dict[str, Any]:
    pool = proxy_pool()
    proxy = str(req.get("proxy") or "")
    target = str(req.get("url") or "https://uploadg.com/")
    if pool is not None and proxy:
        if req.get("ok"):
            pool.report_success(proxy, target, int(req.get("latency_ms") or 0))
        else:
            pool.report_failure(proxy, target)
        pool._save_state()  # noqa: SLF001
    return {"ok": True, "status": 200}


def main() -> int:
    real_stdout = sys.stdout
    json_out = real_stdout
    # Keep fd 1 free of stray output from C extensions / child processes:
    # duplicate the real stdout pipe, then point fd 1 at stderr so anything
    # printed outside Python's redirect_stdout lands in diagnostics instead
    # of corrupting the one-line JSON response Go reads from stdout.
    try:
        real_fd = os.dup(real_stdout.fileno())
        try:
            os.dup2(sys.stderr.fileno(), real_stdout.fileno())
            json_out = os.fdopen(real_fd, "w", encoding="utf-8", buffering=1)
        except Exception:
            os.close(real_fd)
            json_out = real_stdout
    except Exception:
        json_out = real_stdout
    try:
        raw = sys.stdin.read() or "{}"
        req = json.loads(raw)
        action = str(req.get("action") or "request").lower()
        with contextlib.redirect_stdout(sys.stderr):
            if action == "bootstrap":
                out = handle_bootstrap(req)
            elif action == "turnstile":
                out = handle_turnstile(req)
            elif action == "proxy":
                out = handle_proxy(req)
            elif action == "report":
                out = handle_report(req)
            else:
                out = handle_request(req)
    except Exception as exc:
        out = {"ok": False, "error": f"{type(exc).__name__}: {exc}", "status": 0}
    json_out.write(json.dumps(out) + chr(10))
    json_out.flush()
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
