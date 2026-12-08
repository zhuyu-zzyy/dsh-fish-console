"""Exercise the shipped settings page with a real browser and deliberately late responses.

All URLs resolve in the in-process fixture. Run with Playwright and its Chromium browser,
or provide FISH_TEST_CHROME for an installed browser.
"""
import asyncio
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.path.append(str(ROOT / ".runtime/browser-qa"))
from playwright.async_api import async_playwright, expect


async def main():
    files = ROOT / "app/api"
    origin = "http://127.0.0.1:19606"
    a = {"id": "entry-a", "kind": "food", "value": "样例甲", "state": "confirmed", "version": 2}
    b = {"id": "entry-b", "kind": "habit", "value": "样例乙", "state": "confirmed", "version": 3}
    records = [a, b]
    permissions = {"extract": False, "store": True, "recall": False, "automatic": False, "tokens": 128}
    granted = {"room_id": 1, "grant": "test", "revision": 1, "permissions": permissions, "records": records}
    config = {
        "agent": {"id": "demo", "name": "demo", "enabled": True, "role_id": "test"},
        "roles": [{"id": "test", "revision": 1, "content": {"label": "测试"}}],
        "home": {"id": "demo", "session_id": 1, "name": "测试", "enabled": True}, "owner_bound": True,
    }
    api = {
        "/health": {"build": "test", "schema_revision": "test"},
        "/v1/settings": config, "/v1/settings/desktop": {"options": {}, "window": {}},
        "/v1/settings/dsh": {"tasks": [], "enabled": False},
        "/v1/settings/memory": granted,
        "/v1/settings/memory/backups": {"history": [], "revision": 1, "days": 0},
    }
    seen, release = asyncio.Event(), asyncio.Event()
    write_started, write_release = asyncio.Event(), asyncio.Event()
    preview_started, preview_release = asyncio.Event(), asyncio.Event()
    writes = []

    async def route(req):
        url = req.request.url
        if not url.startswith(origin + "/"):
            await req.abort()
            return
        path = urlsplit(url).path
        if path == "/settings":
            await req.fulfill(path=files / "settings.html", content_type="text/html; charset=utf-8")
        elif path in ("/assets/memory-settings.js", "/assets/companion-settings.js", "/assets/browser-session.js"):
            await req.fulfill(path=files / Path(path).name, content_type="text/javascript; charset=utf-8")
        elif path in api:
            await req.fulfill(json=api[path])
        elif path in ("/v1/settings/memory/records/entry-a", "/v1/settings/memory/records/entry-b"):
            row = a if path.endswith("entry-a") else b
            if req.request.method == "PATCH":
                fields = req.request.post_data_json
                writes.append((row["id"], fields))
                if row is a:
                    write_started.set()
                    await write_release.wait()
                row.update(kind=fields["kind"], value=fields["value"], version=row["version"] + 1)
            elif row is a:
                seen.set()
                await release.wait()
            await req.fulfill(json={**row, "source": {"sample": row["id"]}})
        elif path == "/v1/settings/memory/restore/preview":
            preview_started.set()
            await preview_release.wait()
            await req.fulfill(json={"records": 1, "writes": 0, "retained_or_blocked": 1,
                                    "delete_missing": 0, "conflicts": [], "preview": "test-plan"})
        else:
            await req.fulfill(status=404)

    async with async_playwright() as pw:
        chrome = await pw.chromium.launch(executable_path=os.environ.get("FISH_TEST_CHROME"),
                                          args=["--disable-background-networking", "--disable-sync", "--no-first-run"])
        try:
            page = await chrome.new_page()
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("dialog", lambda dialog: dialog.accept())
            await page.route("**/*", route)
            await page.goto(origin + "/settings")
            await page.locator("#key").fill("local-test")
            await page.locator("#unlock button").click()
            await page.get_by_role("button", name="陪伴记忆", exact=True).click()
            pick = page.locator("#memId")
            field = page.locator("#memValue")
            await expect(pick).to_have_value(a["id"])
            await page.locator("#memShow").click()
            await asyncio.wait_for(seen.wait(), 5)
            await pick.select_option(b["id"])
            await page.locator("#memShow").click()
            await expect(page.locator("#memEvidence")).to_contain_text(b["id"])
            await field.fill("已编辑的乙")
            async with page.expect_response(lambda res: res.url.endswith("/records/entry-a")):
                release.set()
            await page.evaluate("() => new Promise(requestAnimationFrame)")
            await expect(field).to_have_value("已编辑的乙")
            await expect(page.locator("#memEvidence")).to_contain_text(b["id"])
            await page.locator("#memEdit").click()
            await expect(pick.locator("option", has_text="已编辑的乙")).to_have_count(1)
            assert writes == [(b["id"], {"version": 3, "action": "edit", "kind": "habit", "value": "已编辑的乙"})]
            await pick.select_option(a["id"])
            await field.fill("旧的草稿")
            await pick.select_option(b["id"])
            await expect(field).to_have_value("已编辑的乙")

            await pick.select_option(a["id"])
            await field.fill("已保存的甲")
            await page.locator("#memEdit").click()
            await asyncio.wait_for(write_started.wait(), 5)
            await pick.select_option(b["id"])
            await field.fill("乙的未保存草稿")
            write_release.set()
            await expect(pick.locator("option", has_text="已保存的甲")).to_have_count(1)
            await expect(field).to_have_value("乙的未保存草稿")
            assert writes[-1] == (a["id"], {"version": 2, "action": "edit", "kind": "food", "value": "已保存的甲"})

            await page.get_by_text("加密备份与恢复", exact=True).click()
            upload = page.locator("#restoreFile")
            await upload.set_input_files({"name": "demo-a.fishmemory", "mimeType": "application/octet-stream", "buffer": b"fixture-a"})
            await page.locator("#backupPass").fill("test-passphrase")
            await page.locator("#restoreCheck").click()
            await asyncio.wait_for(preview_started.wait(), 5)
            await upload.set_input_files({"name": "demo-b.fishmemory", "mimeType": "application/octet-stream", "buffer": b"fixture-b"})
            async with page.expect_response(lambda res: res.url.endswith("/restore/preview")):
                preview_release.set()
            await page.evaluate("() => new Promise(requestAnimationFrame)")
            await expect(page.locator("#restoreApply")).to_be_disabled()
            await page.locator("#restoreCheck").click()
            await expect(page.locator("#restoreApply")).to_be_enabled()
            await page.locator("#restoreMode").select_option("full")
            await expect(page.locator("#restoreApply")).to_be_disabled()
            assert not errors, errors
            print("PASS selected preference, edit version, pending save and backup preview in Chromium")
        finally:
            release.set()
            write_release.set()
            preview_release.set()
            await chrome.close()


if __name__ == "__main__":
    asyncio.run(main())
