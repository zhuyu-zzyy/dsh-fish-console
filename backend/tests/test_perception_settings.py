"""Save screen grants through the settings page and read them back after changing tabs."""

from dataclasses import replace
import os
from pathlib import Path
from urllib.parse import urlsplit

import pytest
from fastapi.testclient import TestClient

from app.bootstrap import create_app
from app.core.config import ROOT
from app.service.agent_settings import AgentSettings
from app.service.chat import ChatService
from test_identity import bind


def test_confirm_screen_grants_and_reopen_settings(database, tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / ".runtime/browser-qa"))
    playwright = pytest.importorskip("playwright.sync_api")
    cfg, sessions = database
    cfg = replace(cfg, qq_app_id="app", settings_token="s" * 32,
                  pet_directory=tmp_path / "pet", dsh_directory=tmp_path / "dsh")
    bind(AgentSettings(sessions, "app"), ChatService(sessions, "app"))
    origin = "http://127.0.0.1"
    endpoint = "/v1/settings/perception"
    headers = {"Authorization": "Bearer " + cfg.settings_token}
    with playwright.sync_playwright() as pw, TestClient(create_app(cfg, start_worker=False), base_url=origin) as api:
        executable = os.environ.get("FISH_TEST_CHROME") or pw.chromium.executable_path
        if not Path(executable).is_file():
            pytest.skip("Set FISH_TEST_CHROME or install Chromium for the browser check")
        browser = pw.chromium.launch(executable_path=executable)
        page = browser.new_page()
        writes = []

        def serve(route):
            request = route.request
            path = urlsplit(request.url).path
            if request.method == "PUT":
                writes.append(path)
            response = api.request(request.method, path, content=request.post_data_buffer, headers=request.headers)
            route.fulfill(status=response.status_code, headers=dict(response.headers), body=response.content)

        page.route("**/*", serve)
        page.goto(origin + "/settings")
        page.locator("#key").fill(cfg.settings_token)
        page.locator("#unlock button").click()
        screen_tab = page.get_by_role("button", name="屏幕感知", exact=True)
        screen_tab.click()
        playwright.expect(page.locator("#scStatus")).to_contain_text("本人会话")
        enabled, paused, external = [page.locator("#" + name) for name in ("scEnabled", "scPaused", "scExternal")]
        purpose = page.locator("#scPurpose")
        status = page.locator("#scSaveStatus")
        save = page.get_by_role("button", name="保存感知设置")
        enabled.check()
        paused.uncheck()
        external.check()
        playwright.expect(purpose).to_have_value("local_preview")

        def cancel_switch(dialog):
            assert "仅本机预览" in dialog.message and "本人会话的看图协助" in dialog.message
            dialog.dismiss()

        page.once("dialog", cancel_switch)
        save.click()
        playwright.expect(status).to_contain_text("未保存")
        assert not writes
        initial = api.get(endpoint, headers=headers).json()["options"]
        assert not initial["enabled"] and initial["paused"] and not initial["external"]

        page.once("dialog", lambda dialog: dialog.accept())
        save.click()
        playwright.expect(status).to_have_text("感知设置已保存")
        page.get_by_role("button", name="角色与身份", exact=True).click()
        with page.expect_response(lambda r: r.url == origin + endpoint):
            screen_tab.click()
        playwright.expect(enabled).to_be_checked()
        playwright.expect(paused).not_to_be_checked()
        playwright.expect(external).to_be_checked()
        playwright.expect(purpose).to_have_value("owner_screen_assistance")
        saved = api.get(endpoint, headers=headers).json()["options"]
        assert saved["enabled"] and saved["external"] and not saved["paused"]
        assert saved["purpose"] == "owner_screen_assistance"

        purpose.select_option("local_preview")
        playwright.expect(external).not_to_be_checked()
        save.click()
        playwright.expect(status).to_have_text("感知设置已保存")
        local = api.get(endpoint, headers=headers).json()["options"]
        assert local["enabled"] and not local["external"] and local["purpose"] == "local_preview"
        assert writes == [endpoint, endpoint]
        browser.close()
