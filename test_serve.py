"""Tests for serve.py:  python -m unittest test_serve.py   (uses a temporary folder only)"""
import http.client
import json
import socket
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.parse import urlencode

import serve


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / "data"
        self.root.mkdir()
        (Path(self.temp.name) / "secret.txt").write_text("secret")
        self.start(self.root)

    def start(self, root):
        self.httpd = serve.make_server(0, root, ["Tiger.example.ts.net"])
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.temp.cleanup()

    def call(self, method, address, body=None, headers=None, host=None, **query):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        c.request(method, address + ("?" + urlencode(query) if query else ""), body,
                  {"Host": host or f"localhost:{self.port}", **({"X-Odisea": "1"} if headers is None else headers)})
        r = c.getresponse()
        data = r.read()
        c.close()
        return r, data

    def put(self, path, data, rev="new"):
        r, body = self.call("PUT", "/api/file", data, path=path, rev=rev)
        return r.status, json.loads(body)

    def test_write_read_and_versions(self):
        status, first = self.put("trips/a/trip.json", b"one")
        self.assertEqual(status, 200)
        self.assertEqual(self.put("trips/a/trip.json", b"x")[0], 409)
        status, second = self.put("trips/a/trip.json", b"second", first["rev"])
        self.assertEqual(status, 200)
        self.assertEqual(self.put("trips/a/trip.json", b"x", first["rev"])[0], 409)
        self.assertEqual(self.put("trips/a/trip.json", b"x", "")[0], 409)  # no version given: never overwrite
        r, data = self.call("GET", "/api/file", path="trips/a/trip.json")
        self.assertEqual((data, r.getheader("X-Rev")), (b"second", second["rev"]))
        r, data = self.call("GET", "/api/trips")
        self.assertEqual(json.loads(data), [{"dir": "a", "rev": second["rev"], "conflicts": []}])
        self.assertEqual([p.name for p in (self.root / "trips/a").iterdir()], ["trip.json"])  # no temp files left

    def test_paths_outside_the_layout_are_refused(self):
        for path in ("", "secret.txt", "../secret.txt", "trips/../../secret.txt", "trips/a/../../../secret.txt",
                     "trips/a/attachments/..", "trips/a/attachments/../trip.json", "trips\\a\\trip.json",
                     "trips/a/attachments/..\\..\\x", "C:/Windows/win.ini", "trips/C:/trip.json", "trips/a/attachments/x:stream",
                     "trips/a/attachments/nul.txt", "trips/a/attachments/x.", "trips/a/attachments/x\0y", "trips/a/other.txt",
                     "trips/.git/trip.json", "/trips/a/trip.json", "trips//trip.json", ".trash/../x"):
            with self.subTest(path):
                self.assertEqual(self.call("GET", "/api/file", path=path)[0].status, 400)
                self.assertEqual(self.put(path, b"x", "any")[0], 400)
        for path in ("trips", "trips/..", "trips/", ".trash", "trips/a/trip.json", ".."):
            with self.subTest(trash=path):
                self.assertEqual(self.call("POST", "/api/trash", "", path=path, name="x")[0].status, 400)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_other_sites_and_names_are_refused(self):
        for target in ("/api/info", "/api/trips"):
            self.assertEqual(self.call("GET", target, headers={})[0].status, 403)  # a page of another site
            self.assertEqual(self.call("GET", target, host="evil.example")[0].status, 403)
            self.assertEqual(self.call("GET", target, host="tiger.example.ts.net:8443")[0].status, 200)
        self.assertEqual(self.call("GET", "/", host="evil.example")[0].status, 403)
        self.assertEqual(self.call("OPTIONS", "/api/trips")[0].status, 501)  # so browsers never send the header for them
        r, _ = self.call("GET", "/api/trips", headers={"X-Odisea": "1", "Origin": "https://evil.example"})
        self.assertIsNone(r.getheader("Access-Control-Allow-Origin"))

    def test_trash_keeps_everything(self):
        self.put("trips/a/trip.json", b"1")
        self.put("trips/a/attachments/x_é.pdf", b"pdf")
        for expected in ("a", "2-a"):
            self.put("trips/a/trip.json", b"1")
            self.assertEqual(self.call("POST", "/api/trash", "", path="trips/a", name="a")[0].status, 200)
            self.assertTrue((self.root / ".trash" / expected / "trip.json").is_file())
        self.assertEqual((self.root / ".trash/a/attachments/x_é.pdf").read_bytes(), b"pdf")
        self.assertEqual(self.call("POST", "/api/trash", "", path="trips/a", name="a")[0].status, 200)  # already gone

    def test_too_large(self):
        r, _ = self.call("PUT", "/api/file", headers={"X-Odisea": "1", "Content-Length": str(serve.MAX_BODY + 1)}, path="trips/a/trip.json", rev="new")
        self.assertEqual(r.status, 413)

    def test_only_one_of_many_simultaneous_saves_wins(self):
        rev = self.put("trips/a/trip.json", b"0")[1]["rev"]
        results = []
        threads = [threading.Thread(target=lambda i=i: results.append(self.put("trips/a/trip.json", b"%d" % i * (i + 2), rev)[0])) for i in range(8)]
        [t.start() for t in threads]
        [t.join() for t in threads]
        self.assertEqual(sorted(results), [200] + [409] * 7)

    def test_missing_folder_is_not_an_empty_one(self):
        self.root.rename(self.root.with_name("moved"))
        self.assertEqual(self.call("GET", "/api/trips")[0].status, 503)
        self.assertEqual(self.put("trips/a/trip.json", b"x")[0], 503)

    def test_without_a_root_only_the_app_is_served(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.start(None)
        self.assertEqual(self.call("GET", "/api/info")[0].status, 404)
        self.assertIn(b"<title>Odisea</title>", self.call("GET", "/")[1])

    def test_many_connections_at_once_wait_their_turn(self):
        # Tailscale gives up at the first refusal, so a page load must fit in the waiting line.
        busy = serve.make_server(0)  # listens, but does not answer yet
        waiting = []
        try:
            for _ in range(50):
                waiting.append(socket.create_connection(busy.server_address, timeout=1))
        finally:
            for s in waiting:
                s.close()
            busy.server_close()

    def test_a_restart_waits_for_the_old_server(self):
        with self.assertRaises(OSError):
            serve.make_server_when_free(0, self.port)
        old = serve.make_server(0)
        port = old.server_address[1]
        threading.Timer(1, old.server_close).start()
        serve.make_server_when_free(10, port).server_close()


if __name__ == "__main__":
    unittest.main()
