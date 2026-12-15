export async function openCanvasSource(canvas) {
  await chooseCanvasMode(canvas, "Editing");
  const source = canvas.getByRole("button", {
    name: "Markdown source",
    pressed: false,
  });
  if ((await source.isVisible()) && (await source.isEnabled()))
    await source.click();
}

export async function chooseCanvasMode(canvas, label) {
  const control = canvas.getByRole("combobox", { name: "Canvas mode" });
  if ((await control.textContent()) === label) return;
  await control.click();
  await control
    .page()
    .getByRole("option", { name: label, exact: true })
    .click();
}
export async function openCanvasHistory(canvas) {
  const control = canvas.getByRole("button", {
    name: "Version history",
    exact: true,
  });
  await control.click();
  await control
    .page()
    .getByRole("menuitem", { name: "Open version history", exact: true })
    .click();
}
