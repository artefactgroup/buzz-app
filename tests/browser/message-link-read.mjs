export async function holdRead(page, matches) {
  let intercepted;
  const started = new Promise((resolve) => {
    intercepted = resolve;
  });
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  await page.route("**/api/relay/primary/query", async (route) => {
    if (route.request().postDataJSON().some(matches)) {
      intercepted();
      await held;
    }
    await route.continue().catch(() => {});
  });
  return { started, release };
}
