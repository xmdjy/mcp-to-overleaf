globalThis.fetch = async (url, init) => {
  const request = new Request(url, init);
  if (
    url.origin !== "https://overleaf.test" ||
    request.headers.get("Cookie") !== "overleaf_session2=private-test-value"
  ) {
    return new Response(null, { status: 401 });
  }
  if (url.pathname === "/project") {
    return new Response('<meta name="ol-csrfToken" content="test-csrf"><meta name="ol-user_id" content="42">');
  }
  if (
    url.pathname === "/api/project" &&
    request.method === "POST" &&
    request.headers.get("x-csrf-token") === "test-csrf"
  ) {
    return Response.json({ projects: [{ id: "abc123abc123abc123abc123", name: "Local fixture" }], totalSize: 1 });
  }
  throw new Error("Unexpected request");
};
