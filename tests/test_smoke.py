"""End-to-end API and WebSocket smoke test for Sherex."""

from pathlib import Path
import sys
import unittest

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from fastapi.testclient import TestClient
from backend import db
from backend.main import app


class SherexSmokeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.test_db = ROOT_DIR / "test_sherex.db"
        if cls.test_db.exists():
            cls.test_db.unlink()
        db.DB_PATH = cls.test_db
        cls.client_cm = TestClient(app)
        cls.client = cls.client_cm.__enter__()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.client_cm.__exit__(None, None, None)
        if cls.test_db.exists():
            cls.test_db.unlink()

    def test_full_flow(self) -> None:
        # 1. Register Alice & Bob
        r1 = self.client.post(
            "/api/auth/register",
            json={
                "username": "alice",
                "display_name": "Alice",
                "email": "alice@test.local",
                "password": "Secret123!",
            },
        )
        self.assertEqual(r1.status_code, 200, r1.text)
        self.assertEqual(r1.headers.get("x-frame-options"), "DENY")
        self.assertEqual(r1.headers.get("x-content-type-options"), "nosniff")
        alice_token = r1.json()["token"]
        alice_id = r1.json()["user"]["id"]

        r2 = self.client.post(
            "/api/auth/register",
            json={
                "username": "bob",
                "display_name": "Bob",
                "email": "bob@test.local",
                "password": "Secret123!",
            },
        )
        self.assertEqual(r2.status_code, 200, r2.text)
        bob_token = r2.json()["token"]
        bob_id = r2.json()["user"]["id"]

        h_alice = {"Authorization": f"Bearer {alice_token}"}
        h_bob = {"Authorization": f"Bearer {bob_token}"}

        # 2. Non-friend DM blocked (IDOR check) & friend request/accept
        blocked_dm = self.client.post(
            f"/api/dms/{bob_id}/messages", json={"content": "oi"}, headers=h_alice
        )
        self.assertEqual(blocked_dm.status_code, 403)

        fr = self.client.post(
            "/api/friends/request", json={"username": "bob"}, headers=h_alice
        )
        self.assertEqual(fr.status_code, 200)
        self.assertNotIn("email", fr.json()["target"])
        acc = self.client.post(f"/api/friends/{alice_id}/accept", headers=h_bob)
        self.assertEqual(acc.status_code, 200)

        friends_list = self.client.get("/api/friends", headers=h_alice).json()["friends"]
        self.assertEqual(len(friends_list), 1)
        self.assertEqual(friends_list[0]["username"], "bob")

        # 3. Direct message
        dm = self.client.post(
            f"/api/dms/{bob_id}/messages", json={"content": "Salve Bob!"}, headers=h_alice
        )
        self.assertEqual(dm.status_code, 200)
        dm_hist = self.client.get(f"/api/dms/{alice_id}/messages", headers=h_bob).json()
        self.assertEqual(dm_hist[-1]["content"], "Salve Bob!")

        dm_search = self.client.get(
            f"/api/dms/{alice_id}/messages/search?q=Salve", headers=h_bob
        )
        self.assertEqual(dm_search.status_code, 200)
        self.assertEqual(len(dm_search.json()), 1)

        # 4. Create server, join by invite, create channel, send message
        srv = self.client.post(
            "/api/servers", json={"name": "Squad", "icon_color": "#23A55A"}, headers=h_alice
        ).json()
        invite = srv["invite_code"]
        joined = self.client.post(
            "/api/servers/join", json={"invite_code": invite}, headers=h_bob
        )
        self.assertEqual(joined.status_code, 200)

        ch = self.client.post(
            f"/api/servers/{srv['id']}/channels",
            json={"name": "clips", "type": "text"},
            headers=h_alice,
        ).json()
        msg = self.client.post(
            f"/api/channels/{ch['id']}/messages",
            json={"content": "Primeiro clip!"},
            headers=h_bob,
        )
        self.assertEqual(msg.status_code, 200)
        msg_id = msg.json()["id"]

        # Reply, edit, react, delete
        reply = self.client.post(
            f"/api/channels/{ch['id']}/messages",
            json={"content": "Top!", "reply_to_id": msg_id},
            headers=h_alice,
        )
        self.assertEqual(reply.status_code, 200)
        self.assertEqual(reply.json()["reply_to"]["content"], "Primeiro clip!")

        edited = self.client.patch(
            f"/api/channels/{ch['id']}/messages/{msg_id}",
            json={"content": "Primeiro clip editado!"},
            headers=h_bob,
        )
        self.assertEqual(edited.status_code, 200)

        react = self.client.post(
            f"/api/messages/{msg_id}/reactions",
            json={"emoji": "🔥"},
            headers=h_alice,
        )
        self.assertEqual(react.status_code, 200)
        self.assertEqual(react.json()["reactions"][0]["count"], 1)

        hist = self.client.get(f"/api/channels/{ch['id']}/messages", headers=h_alice).json()
        self.assertEqual(hist[0]["content"], "Primeiro clip editado!")

        # Pin & fetch pins
        pinned = self.client.post(
            f"/api/channels/{ch['id']}/messages/{msg_id}/pin", headers=h_alice
        )
        self.assertEqual(pinned.status_code, 200)
        self.assertEqual(pinned.json()["is_pinned"], 1)
        pins = self.client.get(f"/api/channels/{ch['id']}/pins", headers=h_bob).json()
        self.assertEqual(len(pins), 1)

        deleted = self.client.delete(
            f"/api/channels/{ch['id']}/messages/{msg_id}", headers=h_bob
        )
        self.assertEqual(deleted.status_code, 200)

        # Rename & delete channel (owner only)
        ch_upd = self.client.patch(
            f"/api/servers/{srv['id']}/channels/{ch['id']}",
            json={"name": "melhores-clips"},
            headers=h_alice,
        )
        self.assertEqual(ch_upd.status_code, 200)
        self.assertEqual(ch_upd.json()["name"], "melhores-clips")

        ch_del = self.client.delete(
            f"/api/servers/{srv['id']}/channels/{ch['id']}", headers=h_alice
        )
        self.assertEqual(ch_del.status_code, 200)

        # Update server name (owner only)
        srv_upd = self.client.patch(
            f"/api/servers/{srv['id']}",
            json={"name": "Squad Pro"},
            headers=h_alice,
        )
        self.assertEqual(srv_upd.status_code, 200)
        self.assertEqual(srv_upd.json()["name"], "Squad Pro")

        # Update member role & color, kick, rejoin, transfer ownership, and leave
        role_upd = self.client.patch(
            f"/api/servers/{srv['id']}/members/{bob_id}",
            json={"role_name": "VIP", "role_color": "#EB459E"},
            headers=h_alice,
        )
        self.assertEqual(role_upd.status_code, 200)

        kicked = self.client.delete(
            f"/api/servers/{srv['id']}/members/{bob_id}", headers=h_alice
        )
        self.assertEqual(kicked.status_code, 200)
        self.client.post("/api/servers/join", json={"invite_code": invite}, headers=h_bob)

        xfer = self.client.post(
            f"/api/servers/{srv['id']}/transfer",
            json={"new_owner_id": bob_id},
            headers=h_alice,
        )
        self.assertEqual(xfer.status_code, 200)
        left = self.client.post(f"/api/servers/{srv['id']}/leave", headers=h_alice)
        self.assertEqual(left.status_code, 200)
        # Rejoin so remaining voice tests have Alice in the server
        self.client.post("/api/servers/join", json={"invite_code": invite}, headers=h_alice)

        # Verify RTC / TURN config endpoint
        rtc_cfg = self.client.get("/api/rtc/config", headers=h_alice)
        self.assertEqual(rtc_cfg.status_code, 200)
        self.assertTrue(len(rtc_cfg.json()["iceServers"]) >= 2)

        # 5. WebSocket voice join/leave (server voice & private DM call)
        voice_ch = next(c for c in srv["channels"] if c["type"] == "voice")
        dm_voice_id = f"dm:{':'.join(sorted([alice_id, bob_id]))}"
        with self.client.websocket_connect(f"/ws?token={alice_token}") as ws:
            init_ev = ws.receive_json()
            self.assertEqual(init_ev["type"], "presence_update")
            self.assertEqual(init_ev["user"]["effective_status"], "online")
            ws.send_json({"type": "voice_join", "channel_id": voice_ch["id"]})
            ev = ws.receive_json()
            self.assertEqual(ev["type"], "voice_channel_update")
            self.assertEqual(len(ev["participants"]), 1)
            ws.send_json({"type": "voice_join", "channel_id": dm_voice_id})
            ev_dm = ws.receive_json()
            # First event may be leaving previous room or joining dm room; drain until dm room
            if ev_dm["channel_id"] != dm_voice_id:
                ev_dm = ws.receive_json()
            self.assertEqual(ev_dm["channel_id"], dm_voice_id)
            self.assertEqual(len(ev_dm["participants"]), 1)
            ws.send_json({"type": "voice_leave"})
            ev2 = ws.receive_json()
            self.assertEqual(len(ev2["participants"]), 0)


    def test_security_guards(self) -> None:
        # Weak password rejected
        weak = self.client.post(
            "/api/auth/register",
            json={
                "username": "charlie",
                "email": "charlie@test.local",
                "password": "123",
            },
        )
        self.assertEqual(weak.status_code, 422)

        # Register valid user for upload/attachment checks
        reg = self.client.post(
            "/api/auth/register",
            json={
                "username": "charlie",
                "email": "charlie@test.local",
                "password": "Password123!",
            },
        )
        self.assertEqual(reg.status_code, 200)
        headers = {"Authorization": f"Bearer {reg.json()['token']}"}

        # Dangerous upload extension (.html) rejected
        bad_upload = self.client.post(
            "/api/upload",
            files={"file": ("evil.html", b"<script>alert(1)</script>", "text/html")},
            headers=headers,
        )
        self.assertEqual(bad_upload.status_code, 400)

        # Profile bio/pronouns & security update (password verification)
        prof_upd = self.client.patch(
            "/api/auth/me",
            json={"about_me": "Bio teste", "pronouns": "ele/dele"},
            headers=headers,
        )
        self.assertEqual(prof_upd.status_code, 200)
        me_check = self.client.get("/api/auth/me", headers=headers).json()
        self.assertEqual(me_check["about_me"], "Bio teste")
        self.assertEqual(me_check["pronouns"], "ele/dele")
        self.assertNotIn("password_hash", me_check)
        sec_bad = self.client.post(
            "/api/auth/security",
            json={"current_password": "wrongpass", "new_email": "x@y.com"},
            headers=headers,
        )
        self.assertEqual(sec_bad.status_code, 403)

        # Fake image magic bytes must be rejected
        fake_png = self.client.post(
            "/api/upload",
            files={"file": ("fake.png", b"NOT_A_PNG", "image/png")},
            headers=headers,
        )
        self.assertEqual(fake_png.status_code, 400)

        # Old avatar file is removed when replaced
        up1 = self.client.post(
            "/api/upload",
            files={"file": ("a1.png", b"\x89PNG\r\n\x1a\nPNGDATA1", "image/png")},
            headers=headers,
        ).json()
        up2 = self.client.post(
            "/api/upload",
            files={"file": ("a2.png", b"\x89PNG\r\n\x1a\nPNGDATA2", "image/png")},
            headers=headers,
        ).json()
        self.client.patch("/api/auth/me", json={"avatar_url": up1["url"]}, headers=headers)
        f1 = ROOT_DIR / "uploads" / Path(up1["url"]).name
        f2 = ROOT_DIR / "uploads" / Path(up2["url"]).name
        self.assertTrue(f1.exists())
        self.client.patch("/api/auth/me", json={"avatar_url": up2["url"]}, headers=headers)
        self.assertFalse(f1.exists())
        self.assertTrue(f2.exists())
        f2.unlink(missing_ok=True)

    def test_postgres_sql_adapter(self) -> None:
        sql = "INSERT OR IGNORE INTO server_members (server_id, user_id) VALUES (?, ?)"
        adapted = db._adapt_sql_for_postgres(sql)
        self.assertEqual(
            adapted,
            "INSERT INTO server_members (server_id, user_id) VALUES (%s, %s) ON CONFLICT DO NOTHING",
        )


if __name__ == "__main__":
    unittest.main()
