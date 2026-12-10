"""Desktop browser acceptance checks, executed only on the GitHub-hosted runner."""

import contextlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
from urllib.request import urlopen
from http.server import BaseHTTPRequestHandler, SimpleHTTPRequestHandler, ThreadingHTTPServer

if __name__ != "__main__" or os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("RUNNER_OS") != "Linux":
    raise SystemExit("Run this browser check on GitHub Actions.")

from selenium import webdriver
from selenium.common.exceptions import StaleElementReferenceException
from selenium.webdriver import ActionChains, Keys
from selenium.webdriver.chrome.service import Service as ChromeService
from selenium.webdriver.firefox.service import Service as FirefoxService
from selenium.webdriver.common.actions.action_builder import ActionBuilder
from selenium.webdriver.common.actions.pointer_input import PointerInput
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import Select, WebDriverWait

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from server import create_server, read_keybindings


@contextlib.contextmanager
def serve(server):
    with server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            thread.join()


def fixture(path, url, text="First line of text."):
    generator = """
        import { writeFile } from 'node:fs/promises';
        import { makePdf } from './tests/fixtures/interaction-pdf.mjs';
        await writeFile(process.argv[1], makePdf({ webUrl: process.argv[2], firstLine: process.argv[3], samePageY: 30 }));
    """
    subprocess.run(["node", "--input-type=module", "-e", generator, str(path), url, text],
                   cwd=ROOT, timeout=15, check=True)


def open_browser():
    browser = os.environ["PDF_BROWSER"]
    if browser == "chrome":
        options = webdriver.ChromeOptions()
        options.add_argument("--window-size=1040,850")
        service = ChromeService(str(Path(os.environ["CHROMEWEBDRIVER"]) / "chromedriver"))
        return webdriver.Chrome(service=service, options=options)
    if browser == "firefox":
        service = FirefoxService(str(Path(os.environ["GECKOWEBDRIVER"]) / "geckodriver"))
        return webdriver.Firefox(service=service)
    raise ValueError(f"Unknown browser {browser}")


def paste(browser):
    """Paste the system clipboard by keyboard into a temporary plain field."""
    box = browser.execute_script("""
        const box = document.createElement('textarea');
        box.style.cssText = 'position:fixed;top:0;left:0;z-index:100';
        document.body.append(box); box.focus(); return box;
    """)
    box.send_keys(Keys.CONTROL, "v")
    text = box.get_attribute("value")
    browser.execute_script("arguments[0].remove()", box)
    return text


def click_page(browser, canvas, x, y, *, shift=False):
    """Deliver a pointer click relative to the canvas content box."""
    left, top = browser.execute_script("""
        const canvas = arguments[0], rect = canvas.getBoundingClientRect();
        return [rect.left + canvas.clientLeft, rect.top + canvas.clientTop];
    """, canvas)
    screen_x, screen_y = round(left + x), round(top + y)
    actions = ActionChains(browser)
    if shift:
        actions.key_down(Keys.SHIFT)
    actions.w3c_actions.pointer_action.move_to_location(screen_x, screen_y)
    actions.click()
    if shift:
        actions.key_up(Keys.SHIFT)
    actions.perform()
    return screen_x - left, screen_y - top


def centimeters(point, scale):
    return ",".join(f"{coordinate * 2.54 / (72 * scale):.2f}cm" for coordinate in point)


def copy_pdf_text(browser, first="First line of text."):
    """Drag across known fixture text and compare native paste with the PDF."""
    # Read viewport positions from the actual laid-out glyphs; let the browser
    # create the selection using trusted mouse input beginning over a PDF link.
    points = browser.execute_script("""
        const spans = [...document.querySelectorAll('.textLayer span')];
        function edge(span, right) {
          const box = span.getBoundingClientRect();
          return [Math.round(right ? box.right - 1 : box.left + 2), Math.round((box.top + box.bottom)/2)];
        }
        return [edge(spans[0], false), edge(spans[1], false), edge(spans[1], true)];
    """)
    hits = browser.execute_script(
        "return arguments[0].map(([x,y]) => document.elementFromPoint(x,y)?.textContent)", points
    )
    assert hits == [first, "Second line of text.", "Second line of text."], (points, hits)
    drag = ActionChains(browser)
    drag.w3c_actions.pointer_action.move_to_location(*points[0])
    drag.click_and_hold()
    drag.w3c_actions.pointer_action.move_to_location(*points[1])
    drag.w3c_actions.pointer_action.move_to_location(*points[2])
    drag.release().perform()
    selection = browser.execute_script("return getSelection().toString()")
    assert first in selection and "Second line of text." in selection, repr(selection)
    ActionChains(browser).key_down(Keys.CONTROL).send_keys("c").key_up(Keys.CONTROL).perform()
    pasted = paste(browser).replace("\r\n", "\n")
    assert pasted.strip() == first + "\nSecond line of text.", repr(pasted)

    browser.execute_script("getSelection().removeAllRanges()")


def check_screen_paging(browser, wait, node):
    """Read through a zoomed portrait page, then return to its last screen."""
    zoom = node("zoomSelect")
    Select(zoom).select_by_value("6.0")
    wait.until(lambda _: node("pdfCanvas").size["height"] == 1804)
    browser.execute_script("window.scrollTo(0, 0); arguments[0].focus({preventScroll:true})", zoom)

    def page_bottom():
        return browser.execute_script("""
            const canvas = document.getElementById('pdfCanvas');
            return canvas.getBoundingClientRect().top + canvas.clientTop + canvas.clientHeight
                   - document.documentElement.clientHeight;
        """)

    def current_page():
        return node("pageNumber").get_attribute("value")

    height = browser.execute_script("return document.documentElement.clientHeight")
    before = page_bottom()
    assert before > height, (before, height)
    ActionChains(browser).send_keys(Keys.PAGE_DOWN).perform()
    wait.until(lambda _: page_bottom() < before)
    moved = before - page_bottom()
    assert 0.85 * height < moved < 0.95 * height and current_page() == "1", (moved, height)
    while page_bottom() > 1:
        before = page_bottom()
        ActionChains(browser).send_keys(Keys.PAGE_DOWN).perform()
        wait.until(lambda _: page_bottom() < before)
        assert current_page() == "1"
    assert abs(page_bottom()) <= 1
    ActionChains(browser).send_keys(Keys.PAGE_DOWN).perform()
    wait.until(lambda _: current_page() == "2")
    top = browser.execute_script("const c = arguments[0]; return c.getBoundingClientRect().top + c.clientTop", node("pdfCanvas"))
    assert -1 <= top < height, top
    ActionChains(browser).send_keys(Keys.PAGE_UP).perform()
    wait.until(lambda _: current_page() == "1")
    assert abs(page_bottom()) <= 1
    ActionChains(browser).send_keys(Keys.PAGE_UP).perform()
    wait.until(lambda _: page_bottom() > 1)
    assert current_page() == "1" and browser.switch_to.active_element == zoom
    Select(zoom).select_by_value("1.5")
    wait.until(lambda _: node("pdfCanvas").size["height"] == 454)
    browser.execute_script("window.scrollTo(0, 0)")


def check(browser, viewer_url, pdf, external_url, requests, *, fixed):
    wait = WebDriverWait(browser, 12, poll_frequency=0.1)
    browser.set_window_size(1040, 850)
    browser.get(viewer_url)
    def node(element_id):
        return browser.find_element(By.ID, element_id)
    if not fixed:
        # The HTML input exists before the dynamically imported viewer binds it.
        wait.until(lambda _: node("startupStatus").text == "Choose or drop a PDF to get started.")
        node("fileInput").send_keys(str(pdf))
    wait.until(lambda _: node("pageIndicator").get_attribute("textContent") == "Page 1 / 2")
    mode = Select(node("modeSelect"))
    assert mode.first_selected_option.get_attribute("value") == "read"
    if fixed:
        check_screen_paging(browser, wait, node)
    browser.execute_script("arguments[0].focus({preventScroll: true})", node("goPage"))
    for key, position in [(Keys.RIGHT, 2), (Keys.LEFT, 1), (Keys.END, 2), (Keys.HOME, 1)]:
        action = ActionChains(browser)
        if key in (Keys.END, Keys.HOME):
            action.key_down(Keys.CONTROL).send_keys(key).key_up(Keys.CONTROL)
        else:
            action.send_keys(key)
        action.perform()
        wait.until(lambda _: node("pageIndicator").get_attribute("textContent") == f"Page {position} / 2")
    page_field = node("pageNumber")
    assert page_field.get_attribute("value") == "1"
    page_field.clear()
    page_field.send_keys("2", Keys.ENTER)
    wait.until(lambda _: page_field.get_attribute("value") == "2" and browser.switch_to.active_element == node("goPage"))
    wait.until(lambda _: node("pageIndicator").get_attribute("textContent") == "Page 2 / 2")
    ActionChains(browser).send_keys("b").perform()
    wait.until(lambda _: page_field.get_attribute("value") == "1")
    ActionChains(browser).send_keys("f").perform()
    wait.until(lambda _: page_field.get_attribute("value") == "2")
    page_field.clear()
    page_field.send_keys("1")
    node("goPage").click()
    wait.until(lambda _: node("pageIndicator").get_attribute("textContent") == "Page 1 / 2")
    mode.select_by_value("coordinates")
    assert mode.first_selected_option.get_attribute("value") == "coordinates"
    assert not browser.find_elements(By.CSS_SELECTOR, "#pageSurface .pageLink")
    print("Checking Coordinates, native selection and paste", viewer_url, flush=True)
    point = click_page(browser, node("pdfCanvas"), 24, 54)
    expected_coordinates = f"({centimeters(point, 1.5)})"
    wait.until(lambda _: node("tooltip").text.startswith("Copied:"))
    assert paste(browser) == expected_coordinates
    Select(node("zoomSelect")).select_by_value("2.0")
    wait.until(lambda _: node("pdfCanvas").size["width"] == 404)
    node("autoCopy").click()
    click_page(browser, node("pdfCanvas"), 46, 76)
    assert paste(browser) == expected_coordinates
    point = click_page(browser, node("pdfCanvas"), 32, 72, shift=True)
    wait.until(lambda _: node("tooltip").text.startswith("Copied:"))
    assert paste(browser) == centimeters(point, 2)
    node("autoCopy").click()
    Select(node("zoomSelect")).select_by_value("1.5")
    wait.until(lambda _: node("pdfCanvas").size["width"] == 304)
    browser.execute_script("arguments[0].focus()", node("zoomSelect"))
    ActionChains(browser).send_keys("m").perform()
    assert mode.first_selected_option.get_attribute("value") == "read"
    assert browser.switch_to.active_element == node("zoomSelect")
    wait.until(lambda _: len(browser.find_elements(By.CSS_SELECTOR, ".textLayer span")) >= 2)

    copy_pdf_text(browser)
    assert node("pageIndicator").get_attribute("textContent") == "Page 1 / 2"
    assert wait.until(lambda _: len(browser.find_elements(By.CSS_SELECTOR, ".pageLink")) == 6)
    first_link = browser.find_element(By.CSS_SELECTOR, '.pageLink[aria-label="PDF reference 1"]')
    click_page(browser, node("pdfCanvas"), 45, 75)
    assert browser.execute_script("return arguments[0].isConnected", first_link)
    assert node("pageIndicator").get_attribute("textContent") == "Page 1 / 2"

    # Keyboard link activation should reach the real modal and keep the PDF tab.
    print("Checking keyboard and external confirmation", flush=True)
    controls = browser.find_elements(By.CSS_SELECTOR, ".pageLink")
    assert len(controls) == 6, len(controls)
    web = browser.find_element(By.CSS_SELECTOR, '.pageLink[aria-label="Example HTTPS link"]')
    original = browser.current_window_handle
    initial_requests = len(requests)
    node("modeSelect").send_keys(Keys.TAB)
    for _ in range(25):
        if browser.switch_to.active_element == web:
            break
        ActionChains(browser).send_keys(Keys.TAB).perform()
    assert browser.switch_to.active_element == web
    assert browser.execute_script("return arguments[0].matches(':focus-visible')", web)
    web.send_keys(Keys.ENTER)
    wait.until(lambda _: node("externalLinkDialog").get_attribute("open"))
    assert node("externalLinkUrl").text == external_url
    assert browser.switch_to.active_element == node("externalLinkCancel")
    ActionChains(browser).send_keys("n").perform()
    ActionChains(browser).send_keys(Keys.END).perform()
    assert node("pageIndicator").get_attribute("textContent") == "Page 1 / 2"
    assert node("externalLinkDialog").get_attribute("open")
    assert browser.window_handles == [original] and len(requests) == initial_requests
    node("externalLinkCancel").send_keys(Keys.ESCAPE)
    wait.until(lambda _: not node("externalLinkDialog").get_attribute("open"))
    assert browser.switch_to.active_element == web
    assert browser.window_handles == [original] and len(requests) == initial_requests
    # The positive pointer case exercises a different dispatch path from Enter.
    left, top = browser.execute_script("""
        const canvas = arguments[0], rect = canvas.getBoundingClientRect();
        return [rect.left + canvas.clientLeft, rect.top + canvas.clientTop];
    """, node("pdfCanvas"))
    x, y = round(left + 55), round(top + 288)
    if os.environ["PDF_BROWSER"] == "chrome":
        tap = ActionBuilder(browser, mouse=PointerInput("touch", "pdf-link-tap"))
        tap.pointer_action.move_to_location(x, y)
        tap.pointer_action.pointer_down()
        tap.pointer_action.pointer_up()
        tap.perform()
        wait.until(lambda _: node("externalLinkDialog").get_attribute("open"))
        assert node("externalLinkUrl").text == external_url
        assert browser.window_handles == [original] and len(requests) == initial_requests
        node("externalLinkCancel").click()
    hover = ActionChains(browser)
    hover.w3c_actions.pointer_action.move_to_location(x, y)
    hover.perform()
    assert browser.execute_script("""
        return getComputedStyle(document.elementFromPoint(arguments[0], arguments[1])).cursor;
    """, x, y) == "pointer"
    click_page(browser, node("pdfCanvas"), 55, 288)
    wait.until(lambda _: node("externalLinkDialog").get_attribute("open"))
    assert node("externalLinkUrl").text == external_url
    assert browser.window_handles == [original] and len(requests) == initial_requests
    node("externalLinkOpen").click()
    wait.until(lambda _: len(browser.window_handles) == 2)
    browser.switch_to.window(next(handle for handle in browser.window_handles if handle != original))
    wait.until(lambda _: browser.current_url == external_url)
    assert browser.execute_script("return window.opener === null")
    assert requests[initial_requests:] == [None], requests[initial_requests:]
    browser.close()
    browser.switch_to.window(original)

    print("Checking internal destinations in a narrow window", flush=True)
    browser.set_window_size(760, 560)
    node("thumbnailsToggle").click()
    node("bookmarksToggle").click()
    Select(node("zoomSelect")).select_by_value("2.0")
    wait.until(lambda _: node("pdfCanvas").size["width"] == 404)
    visible_target = """
        const canvas = document.querySelector('#pdfCanvas');
        const rect = canvas.getBoundingClientRect();
        const x = rect.left + canvas.clientLeft + arguments[0];
        const y = rect.top + canvas.clientTop + arguments[1];
        const hit = document.elementFromPoint(x, y);
        return hit !== null && document.querySelector('#canvasWrapper').contains(hit);
    """
    assert not browser.execute_script(visible_target, 60, 580)
    browser.find_element(By.CSS_SELECTOR, '.pageLink[aria-label="PDF reference 1"]').send_keys(Keys.ENTER)
    wait.until(lambda _: browser.execute_script(visible_target, 60, 580))
    assert node("pageIndicator").get_attribute("textContent") == "Page 1 / 2"
    assert Select(node("zoomSelect")).first_selected_option.get_attribute("value") == "2.0"
    browser.find_element(By.CSS_SELECTOR, '.pageLink[aria-label="PDF reference 2"]').send_keys(Keys.ENTER)
    wait.until(lambda _: node("pageIndicator").get_attribute("textContent") == "Page 2 / 2")
    assert Select(node("zoomSelect")).first_selected_option.get_attribute("value") == "2.0"
    assert node("pdfCanvas").size["width"] == 604
    # The named destination's PDF y=260 projects to x=(260-50)*2 on the 90° page.
    assert browser.execute_script(visible_target, 420, 10)
    assert browser.find_elements(By.CSS_SELECTOR, ".textLayer span") == []
    bookmark = browser.find_element(By.CSS_SELECTOR, "#bookmarksList button")
    bookmark.send_keys(Keys.ENTER)
    wait.until(lambda _: node("pageIndicator").get_attribute("textContent") == "Page 1 / 2")
    assert Select(node("zoomSelect")).first_selected_option.get_attribute("value") == "2.0"
    node("nextPage").click()
    wait.until(lambda _: node("pageIndicator").get_attribute("textContent") == "Page 2 / 2")
    if not fixed:
        return

    print("Checking corrupt reload and recovery", flush=True)

    def source_version():
        with urlopen(viewer_url + "/api/source", timeout=2) as response:
            state = json.load(response)
        return state.get("version") if state.get("ready") else None

    node("autoRefresh").click()
    original_version = source_version()
    pdf.write_bytes(b"%PDF-1.7\ntruncated")
    wait.until(lambda _: (version := source_version()) and version != original_version)
    corrupt_version = source_version()
    node("nextPage").send_keys("r")
    wait.until(lambda _: node("reloadStatus").text.startswith("Reload failed"))
    assert node("pageIndicator").get_attribute("textContent") == "Page 2 / 2"
    node("prevPage").click()
    wait.until(lambda _: "First line of text." in node("pageSurface").get_attribute("textContent"))
    staged = pdf.with_suffix(".updated")
    browser.execute_script("window.scrollTo(0, 0)")
    copy_pdf_text(browser)
    assert node("reloadStatus").text.startswith("Reload failed")
    Select(node("zoomSelect")).select_by_value("3.0")
    wait.until(lambda _: node("pdfCanvas").size["width"] == 604)
    old_web = wait.until(lambda _: browser.find_element(
        By.CSS_SELECTOR, '.pageLink[aria-label="Example HTTPS link"]'))
    browser.execute_script("""
        window.scrollTo(0, 120);
        document.querySelector('#canvasContainer').scrollLeft = 32;
    """)
    scroll = "return [window.scrollY, document.querySelector('#canvasContainer').scrollLeft]"
    before = browser.execute_script(scroll)
    assert all(value > 0 for value in before), before
    replacement_url = external_url + "?edition=2"
    fixture(staged, replacement_url, text="Updated line of text.")
    staged.replace(pdf)
    wait.until(lambda _: (version := source_version()) and version != corrupt_version)
    browser.execute_script("arguments[0].focus({preventScroll: true})", node("prevPage"))
    ActionChains(browser).send_keys("r").perform()
    wait.until(lambda _: "Updated line of text." in node("pageSurface").get_attribute("textContent"))
    assert not node("reloadStatus").text
    assert mode.first_selected_option.get_attribute("value") == "read"
    assert Select(node("zoomSelect")).first_selected_option.get_attribute("value") == "3.0"
    assert node("pageIndicator").get_attribute("textContent") == "Page 1 / 2"
    assert browser.execute_script(scroll) == before
    assert wait.until(lambda _: browser.find_elements(By.CSS_SELECTOR, ".pageLink"))
    try:
        old_web.is_enabled()
    except StaleElementReferenceException:
        pass
    else:
        raise AssertionError("The old external-link control is still connected")
    web = browser.find_element(By.CSS_SELECTOR, '.pageLink[aria-label="Example HTTPS link"]')
    web.send_keys(Keys.ENTER)
    assert node("externalLinkUrl").text == replacement_url
    node("externalLinkCancel").click()


requests = []


class Destination(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/reference":
            self.send_error(404)
            return
        requests.append(self.headers.get("Referer"))
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.end_headers()
        self.wfile.write(b"PDF link verification target")


with tempfile.TemporaryDirectory() as work, contextlib.ExitStack() as stack:
    pdf = Path(work) / "interaction.pdf"
    destination = stack.enter_context(serve(ThreadingHTTPServer(("127.0.0.1", 0), Destination)))
    external_url = destination + "/reference"
    fixture(pdf, external_url)
    fixed_url = stack.enter_context(serve(create_server(pdf, port=0)))
    static_url = stack.enter_context(serve(ThreadingHTTPServer(("127.0.0.1", 0), SimpleHTTPRequestHandler)))
    config = Path(work) / "viewer.json"
    config.write_text('{"keybindings":{"nextPage":["J"],"mode":[]}}', encoding="utf-8")
    configured_url = stack.enter_context(serve(create_server(port=0, keybindings=read_keybindings(config))))
    browser = stack.enter_context(open_browser())
    try:
        for url, fixed in [(static_url, False), (fixed_url, True)]:
            check(browser, url, pdf, external_url, requests, fixed=fixed)
        browser.get(configured_url)
        wait = WebDriverWait(browser, 12, poll_frequency=0.1)
        next_button = browser.find_element(By.ID, "nextPage")
        wait.until(lambda _: next_button.get_attribute("title") == "Next page (J)")
        browser.find_element(By.ID, "fileInput").send_keys(str(pdf))
        indicator = browser.find_element(By.ID, "pageIndicator")
        wait.until(lambda _: indicator.get_attribute("textContent") == "Page 1 / 2")
        browser.execute_script("arguments[0].focus({preventScroll: true})", next_button)
        ActionChains(browser).send_keys(Keys.RIGHT, "m").perform()
        assert indicator.get_attribute("textContent") == "Page 1 / 2"
        assert Select(browser.find_element(By.ID, "modeSelect")).first_selected_option.get_attribute("value") == "read"
        ActionChains(browser).send_keys("j").perform()
        wait.until(lambda _: indicator.get_attribute("textContent") == "Page 2 / 2")
    except Exception:
        print("Browser failure at", browser.current_url, file=sys.stderr)
        directory = Path(os.environ["RUNNER_TEMP"]) / "pdf-browser-failure"
        directory.mkdir(exist_ok=True)
        with contextlib.suppress(Exception):
            browser.save_screenshot(str(directory / "screen.png"))
        raise
    print(json.dumps({key: browser.capabilities[key] for key in ("browserName", "browserVersion", "platformName")}))
