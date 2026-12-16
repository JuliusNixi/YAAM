// One reachability check for the whole application. The OS can report a
// working interface even when the router has lost its Internet connection.
// Check only headers, never send credentials or follow a portal's redirect.
const CHECK_URLS = ["https://www.gstatic.com/generate_204", "https://www.cloudflare.com/"];

async function reachable(net, signal) {
  for (const url of CHECK_URLS) {
    if (signal.aborted) return false;
    const request = new AbortController();
    const cancel = () => request.abort();
    signal.addEventListener("abort", cancel, { once: true });
    const timeout = setTimeout(cancel, 2500);
    try {
      const response = await net.fetch(url, {
        method: "HEAD", credentials: "omit", cache: "no-store", redirect: "manual", signal: request.signal,
      });
      // Even an HTTP error received over HTTPS proves we reached the host.
      if (response.status >= 200 && (response.status < 300 || response.status >= 400)) return true;
    } catch { /* A single blocked host does not mean the network is down. */ }
    finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
    }
  }
  return false;
}

function createInternetMonitor({ net, active, changed }) {
  let offline = !net.isOnline();
  let revision = 0, pending, timer, stopped = false;
  let retryMs = 3000;

  function schedule() {
    clearTimeout(timer);
    if (stopped) return;
    // No HTTP polling for an idle app or when the interface itself is down.
    timer = setTimeout(() => {
      if (offline || active()) void check();
      else schedule();
    }, offline ? retryMs : 60000);
    timer.unref?.();
    retryMs = offline ? Math.min(15000, retryMs * 2) : 3000;
  }

  function publish(value) {
    if (offline !== value) {
      offline = value;
      revision++;
      retryMs = 3000;
      changed(offline);
    }
    schedule();
    return !offline;
  }

  function cancel() {
    pending?.controller.abort();
    pending = null;
    clearTimeout(timer);
  }

  function linkDown() {
    cancel();
    return publish(true);
  }

  function check() {
    if (stopped) return Promise.resolve(false);
    if (!net.isOnline()) return Promise.resolve(linkDown());
    if (pending) return pending.promise;
    const controller = new AbortController();
    const promise = reachable(net, controller.signal).then(online => {
      if (controller.signal.aborted) return false;
      pending = null;
      return publish(!online || !net.isOnline());
    });
    pending = { promise, controller };
    return promise;
  }

  schedule();
  return {
    get offline() { return offline; },
    get revision() { return revision; },
    // Delivery can race Chromium's offline event. The local interface flag
    // is synchronous and never starts an HTTP request on a successful send.
    canRequest() {
      if (stopped || offline) return false;
      if (!net.isOnline()) return linkDown();
      return true;
    },
    check,
    linkChanged(online) {
      if (stopped) return;
      if (!online) return linkDown();
      // Wi-Fi association may precede usable DNS. Restart the short retry
      // interval even if the device has spent hours with no interface.
      retryMs = 3000;
      void check();
    },
    stop() { stopped = true; cancel(); },
  };
}

module.exports = { createInternetMonitor };
