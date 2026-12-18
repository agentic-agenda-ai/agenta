const signedReport = /^\/artifacts\/[\da-f-]{36}\/workspace\/\.preview\/[\w-]{43}\/[\w-]+\/[^/]+\.html?$/i;

function reportScope(address, port) {
  try {
    const url = new URL(address);
    if (port && url.origin === `http://127.0.0.1:${port}` && !url.username && !url.password &&
        !url.search && signedReport.test(url.pathname)) return new URL(".", url).href;
  } catch {
    // A frame being torn down may have no URL.
  }
}

function isArtifactFrameNavigation(event, port, mainFrame) {
  return event.initiator === mainFrame && Boolean(reportScope(event.url, port));
}

// Chromium treats an opaque sandbox as cross-site even for its own sibling
// resources. Only relax CORP inside Electron for a signed report loading
// its own static resources. Keep the network response, CSP and nosniff intact.
function registerArtifactResources(session, getPort) {
  session.webRequest.onHeadersReceived({ urls: ["http://127.0.0.1/artifacts/*"] }, (details, done) => {
    const { frame, resourceType, responseHeaders } = details;
    if (!frame?.parent || !responseHeaders || !["image", "stylesheet", "script"].includes(resourceType)) return done({});
    const scope = reportScope(frame.url, getPort());
    if (!scope || !details.url.startsWith(scope)) return done({});
    const headers = Object.fromEntries(Object.entries(responseHeaders)
      .filter(([name]) => name.toLowerCase() !== "cross-origin-resource-policy"));
    done({ responseHeaders: headers });
  });
}

module.exports = { isArtifactFrameNavigation, registerArtifactResources };
