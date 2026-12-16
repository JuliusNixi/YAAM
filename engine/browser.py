import atexit
import json
import threading

_LOCK = threading.Lock()
_DRIVER = None
_HEADLESS = False

_BY_MAP = {
    "css": "css selector",
    "css selector": "css selector",
    "xpath": "xpath",
    "id": "id",
    "name": "name",
    "class": "class name",
    "class name": "class name",
    "tag": "tag name",
    "link": "partial link text",
    "link text": "link text",
    "partial link text": "partial link text",
    "text": "xpath",
}

_ACTIONS = (
    "open",
    "goto",
    "click",
    "type",
    "clear",
    "text",
    "html",
    "attr",
    "screenshot",
    "script",
    "wait",
    "title",
    "url",
    "back",
    "forward",
    "refresh",
    "tabs",
    "new_tab",
    "switch_tab",
    "close_tab",
    "find",
    "quit",
)


def run_browser(
    action,
    url=None,
    selector=None,
    by="css",
    text=None,
    value=None,
    timeout=10,
    tab=None,
    headless=False,
    clear=True,
):
    name = str(action or "").strip().lower().replace("-", "_").replace(" ", "_")
    if name in ("start", "launch"):
        name = "open"
    if name == "navigate":
        name = "goto"
    if name not in _ACTIONS:
        raise ValueError(
            "Unknown action. Use: " + ", ".join(_ACTIONS) + "."
        )
    with _LOCK:
        if name == "quit":
            return _quit()
        driver = _driver(headless=bool(headless), restart=(name == "open"))
        seconds = _timeout(timeout)
        if name == "open":
            if url:
                driver.get(str(url))
            mode = "headless" if _HEADLESS else "windowed"
            return _status(driver, f"Browser ready ({mode}).")
        if name == "goto":
            if not url:
                raise ValueError("url is required for goto.")
            driver.get(str(url))
            return _status(driver, "Opened URL.")
        if name == "back":
            driver.back()
            return _status(driver, "Went back.")
        if name == "forward":
            driver.forward()
            return _status(driver, "Went forward.")
        if name == "refresh":
            driver.refresh()
            return _status(driver, "Refreshed.")
        if name == "title":
            return {"text": driver.title or ""}
        if name == "url":
            return {"text": driver.current_url or ""}
        if name == "html":
            if selector:
                element = _find(driver, selector, by, seconds)
                html = element.get_attribute("outerHTML") or ""
                return {"text": _clip(html)}
            return {"text": _clip(driver.page_source or "")}
        if name == "script":
            script = value if value is not None else text
            if not script:
                raise ValueError("value (JavaScript) is required for script.")
            result = driver.execute_script(str(script))
            return {"text": _format_result(result)}
        if name == "screenshot":
            if selector:
                element = _find(driver, selector, by, seconds)
                png = element.screenshot_as_png
            else:
                png = driver.get_screenshot_as_png()
            return {
                "text": _status(driver, "Captured page screenshot.")["text"],
                "images": [png] if png else [],
            }
        if name == "tabs":
            handles = list(driver.window_handles)
            current = driver.current_window_handle
            lines = []
            for index, handle in enumerate(handles, start=1):
                mark = " (current)" if handle == current else ""
                lines.append(f"{index}{mark}")
            return {"text": "\n".join(lines) or "No tabs."}
        if name == "new_tab":
            driver.switch_to.new_window("tab")
            if url:
                driver.get(str(url))
            return _status(driver, "Opened a new tab.")
        if name == "switch_tab":
            handles = list(driver.window_handles)
            if not handles:
                raise RuntimeError("No tabs are open.")
            index = 1 if tab is None else int(tab)
            if index < 1 or index > len(handles):
                raise ValueError(f"Tab {index} does not exist. Open tabs: {len(handles)}.")
            driver.switch_to.window(handles[index - 1])
            return _status(driver, f"Switched to tab {index}.")
        if name == "close_tab":
            handles = list(driver.window_handles)
            driver.close()
            left = [item for item in handles if item != driver.current_window_handle]
            # after close, current handle may be invalid
            remaining = list(driver.window_handles)
            if remaining:
                driver.switch_to.window(remaining[-1])
                return _status(driver, "Closed tab.")
            return _quit()
        if name == "wait":
            if not selector:
                raise ValueError("selector is required for wait.")
            _find(driver, selector, by, seconds)
            return _status(driver, "Element is present.")
        if name == "find":
            if not selector:
                raise ValueError("selector is required for find.")
            elements = _find_all(driver, selector, by, seconds)
            lines = [f"{len(elements)} match(es)."]
            for index, element in enumerate(elements[:20], start=1):
                snippet = (element.text or "").strip().replace("\n", " ")
                tag = element.tag_name
                lines.append(f"{index}. <{tag}> {_clip(snippet, 120)}")
            return {"text": "\n".join(lines)}
        if name in ("click", "type", "clear", "text", "attr"):
            if not selector:
                raise ValueError(f"selector is required for {name}.")
            element = _find(driver, selector, by, seconds)
            if name == "click":
                element.click()
                return _status(driver, "Clicked.")
            if name == "clear":
                element.clear()
                return _status(driver, "Cleared.")
            if name == "type":
                if text is None:
                    raise ValueError("text is required for type.")
                if clear:
                    element.clear()
                element.send_keys(str(text))
                return _status(driver, "Typed text.")
            if name == "text":
                return {"text": element.text or ""}
            attr = value if value is not None else "value"
            return {"text": element.get_attribute(str(attr)) or ""}
        raise ValueError("Unknown action.")


def _timeout(value):
    try:
        seconds = float(value)
    except (TypeError, ValueError):
        seconds = 10
    if seconds < 0:
        seconds = 0
    if seconds > 120:
        seconds = 120
    return seconds


def _locator(selector, by):
    from selenium.webdriver.common.by import By

    kind = str(by or "css").strip().lower()
    mapped = _BY_MAP.get(kind, "css selector")
    text = str(selector or "")
    if kind == "text":
        safe = text.replace('"', '\\"')
        return (
            By.XPATH,
            f'//*[contains(normalize-space(.), "{safe}")]',
        )
    by_const = {
        "css selector": By.CSS_SELECTOR,
        "xpath": By.XPATH,
        "id": By.ID,
        "name": By.NAME,
        "class name": By.CLASS_NAME,
        "tag name": By.TAG_NAME,
        "link text": By.LINK_TEXT,
        "partial link text": By.PARTIAL_LINK_TEXT,
    }[mapped]
    return by_const, text


def _find(driver, selector, by, timeout):
    from selenium.webdriver.support import expected_conditions as EC
    from selenium.webdriver.support.ui import WebDriverWait

    locator = _locator(selector, by)
    wait = WebDriverWait(driver, timeout)
    return wait.until(EC.presence_of_element_located(locator))


def _find_all(driver, selector, by, timeout):
    from selenium.webdriver.support import expected_conditions as EC
    from selenium.webdriver.support.ui import WebDriverWait

    locator = _locator(selector, by)
    wait = WebDriverWait(driver, timeout)
    wait.until(EC.presence_of_element_located(locator))
    return driver.find_elements(*locator)


def _status(driver, prefix):
    title = driver.title or ""
    url = driver.current_url or ""
    return {"text": f"{prefix}\nTitle: {title}\nURL: {url}"}


def _clip(text, limit=8000):
    value = text if isinstance(text, str) else str(text)
    if len(value) <= limit:
        return value
    return value[:limit] + "\n…(truncated)…"


def _format_result(result):
    if result is None:
        return "null"
    if isinstance(result, (str, int, float, bool)):
        return str(result)
    try:
        return _clip(json.dumps(result, ensure_ascii=False, default=str, indent=2))
    except TypeError:
        return _clip(str(result))


def _quit():
    global _DRIVER, _HEADLESS
    driver = _DRIVER
    _DRIVER = None
    _HEADLESS = False
    if driver is None:
        return {"text": "Browser was not running."}
    try:
        driver.quit()
    except Exception:
        pass
    return {"text": "Browser closed."}


def _driver(headless=False, restart=False):
    global _DRIVER, _HEADLESS
    want = bool(headless)
    alive = False
    if _DRIVER is not None:
        try:
            _DRIVER.title
            alive = True
        except Exception:
            try:
                _DRIVER.quit()
            except Exception:
                pass
            _DRIVER = None
            _HEADLESS = False
    if alive and not (restart and want != _HEADLESS):
        return _DRIVER
    if alive:
        _quit()
    _HEADLESS = want
    _DRIVER = _launch(headless=want)
    return _DRIVER


def _launch(headless=False):
    try:
        from selenium import webdriver
        from selenium.webdriver.chrome.options import Options
    except ImportError as error:
        raise RuntimeError(
            "Python package selenium is required. Install with: pip install 'selenium>=4.26,<5'"
        ) from error

    errors = []
    for use_managed in (True, False):
        options = Options()
        options.add_argument("--disable-dev-shm-usage")
        options.add_argument("--no-first-run")
        options.add_argument("--no-default-browser-check")
        options.add_argument("--disable-search-engine-choice-screen")
        options.add_argument("--disable-blink-features=AutomationControlled")
        options.add_argument("--window-size=1280,800")
        if headless:
            options.add_argument("--headless=new")
        if use_managed:
            try:
                options.browser_version = "stable"
            except Exception:
                options.set_capability("browserVersion", "stable")
        try:
            driver = webdriver.Chrome(options=options)
            driver.set_page_load_timeout(60)
            return driver
        except Exception as error:
            errors.append(str(error))
            continue
    raise RuntimeError(
        "Could not start Chrome/Chromium. Selenium Manager could not provision "
        "the browser. Last error: " + (errors[-1] if errors else "unknown")
    )


def _cleanup():
    with _LOCK:
        _quit()


atexit.register(_cleanup)
