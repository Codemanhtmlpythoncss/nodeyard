"""Regression tests for yardcode's web User-Agent and search behavior."""
import importlib
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "yardcode" / "src"))

config = importlib.import_module("yardcode.config")
base = importlib.import_module("yardcode.tools.base")
web = importlib.import_module("yardcode.tools.web")


def make_context():
    settings = config.Settings(
        "/", overrides={"web": {"allow_private": False, "timeout": 5}}, environ={}
    )
    return base.Context(settings, "/")


class _FakeResponse:
    status = 200

    def getheaders(self):
        return [("content-type", "text/html")]

    def read(self, _n):
        return b"<html>ok</html>"


class _FakeConnection:
    def __init__(self, seen_headers):
        self.seen_headers = seen_headers

    def request(self, _method, _path, body=None, headers=None):
        self.seen_headers.append(dict(headers or {}))

    def getresponse(self):
        return _FakeResponse()

    def close(self):
        pass


class WebUserAgentTests(unittest.TestCase):
    def test_user_agents(self):
        self.assertTrue(web.UA.startswith("yardcode/"))
        for browser_name in ("Mozilla", "Chrome", "Safari"):
            self.assertNotIn(browser_name.casefold(), web.UA.casefold())
        self.assertTrue(web.BROWSER_UA.startswith("Mozilla/5.0"))

    def test_http_fetch_user_agent_default_and_override(self):
        seen_headers = []

        def make_connection(*_args):
            return _FakeConnection(seen_headers)

        with patch.object(web, "resolve_public", return_value="93.184.216.34"), patch.object(
            web._Pinned, "make", side_effect=make_connection
        ):
            web.http_fetch("https://example.com/")
            web.http_fetch("https://example.com/", headers={"User-Agent": "x"})

        self.assertEqual(seen_headers[0]["User-Agent"], web.UA)
        self.assertEqual(seen_headers[1]["User-Agent"], "x")

    def test_web_fetch_retries_with_browser_user_agent_after_403(self):
        calls = []
        url = "https://example.com/x"

        def fake_fetch(*args, **kwargs):
            headers = dict(kwargs.get("headers") or {})
            calls.append((args, headers))
            if headers.get("User-Agent") != web.BROWSER_UA:
                return 403, {"content-type": "text/html"}, b"blocked", url
            return (
                200,
                {"content-type": "text/html"},
                b"<html><title>T</title><body><p>hello world</p></body></html>",
                url,
            )

        with patch.object(web, "http_fetch", side_effect=fake_fetch):
            result = web.WebFetch().run({"url": url}, make_context())

        self.assertIn("hello world", result.text)
        self.assertEqual(len(calls), 2)
        self.assertNotIn("User-Agent", calls[0][1])
        self.assertEqual(calls[1][1], {"User-Agent": web.BROWSER_UA})

    def test_web_fetch_does_not_retry_success(self):
        calls = []
        url = "https://example.com/x"

        def fake_fetch(*args, **kwargs):
            calls.append((args, kwargs))
            return (
                200,
                {"content-type": "text/html"},
                b"<html><body><p>hello world</p></body></html>",
                url,
            )

        with patch.object(web, "http_fetch", side_effect=fake_fetch):
            result = web.WebFetch().run({"url": url}, make_context())

        self.assertIn("hello world", result.text)
        self.assertEqual(len(calls), 1)

    def test_web_search_uses_duckduckgo_results(self):
        ddg_html = b"""
            <a class="result__a" href="https://a.example/">A</a>
            <a class="result__snippet">Snippet A</a>
            <a class="result__a" href="https://b.example/">B</a>
            <a class="result__snippet">Snippet B</a>
        """

        def fake_fetch(url, *args, **kwargs):
            self.assertIn("html.duckduckgo.com", url)
            return 200, {"content-type": "text/html"}, ddg_html, url

        with patch.object(web, "http_fetch", side_effect=fake_fetch):
            results, engine = web.web_search("q", 5, make_context())

        self.assertEqual(engine, "duckduckgo")
        self.assertEqual(
            [result["url"] for result in results],
            ["https://a.example/", "https://b.example/"],
        )

    def test_web_search_falls_back_to_bing_after_duckduckgo_challenge(self):
        url_a = "https://html.duckduckgo.com/html/"
        bing_url = "https://www.bing.com/search?"
        bing_html = (
            b'<li class="b_algo"><h2><a href="https://b.example/">B</a>'
            b"</h2><p>snip</p></li>"
        )

        def fake_fetch(url, *args, **kwargs):
            if url.startswith(url_a):
                return 202, {"content-type": "text/html"}, b"anomaly", url
            if url.startswith(bing_url):
                return 200, {"content-type": "text/html"}, bing_html, url
            self.fail("Unexpected search URL: %s" % url)

        with patch.object(web, "http_fetch", side_effect=fake_fetch):
            results, engine = web.web_search("q", 5, make_context())

        self.assertEqual(engine, "bing")
        self.assertEqual([result["url"] for result in results], ["https://b.example/"])



class RelevanceTests(unittest.TestCase):
    def test_unrelated_results_fall_through_to_next_engine(self):
        junk = b'<li class="b_algo"><h2><a href="https://shop.example/">Matalan</a></h2><p>clothes and homeware</p></li>'
        wiki = b'{"query": {"search": [{"title": "Vigen\\u00e8re cipher", "snippet": "a method of encrypting"}]}}'

        def fake_fetch(url, *args, **kwargs):
            if "duckduckgo.com" in url:
                return 202, {"content-type": "text/html"}, b"anomaly", url
            if "bing.com" in url:
                return 200, {"content-type": "text/html"}, junk, url
            if "wikipedia.org" in url:
                return 200, {"content-type": "application/json"}, wiki, url
            self.fail("Unexpected search URL: %s" % url)

        with patch.object(web, "http_fetch", side_effect=fake_fetch):
            results, engine = web.web_search("vigenere cipher brute force", 5, make_context())
        self.assertEqual(engine, "wikipedia")
        self.assertIn("Vigen", results[0]["title"])

    def test_relevant_keeps_matches_and_ignores_accents(self):
        res = [{"title": "Vigen\u00e8re solver", "url": "https://dcode.fr/v", "snippet": ""},
               {"title": "Speedos", "url": "https://other.example/", "snippet": "photos"}]
        self.assertEqual([r["url"] for r in web.relevant("vigenere cipher", res)], ["https://dcode.fr/v"])

if __name__ == "__main__":
    unittest.main()
