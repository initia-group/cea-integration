// Test browser for the CEA MCP server's sign-in seam (CEA_MCP_BROWSER): follows
// the authorization request's redirects until the loopback callback answered,
// as a browser does after the person signed in at the identity provider.
let location = process.argv[2];
for (let step = 0; step < 10 && location !== undefined; step++) {
  const response = await fetch(location, { redirect: 'manual' });
  await response.body?.cancel();
  const next = response.headers.get('location');
  location = next === null ? undefined : new URL(next, location).href;
}
