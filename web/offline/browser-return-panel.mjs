import { applyReturn, inspectReturn, resumeReturn } from "./browser-return-run.mjs";

const labels = {
  update: "Update original", create: "Create browser-only task", conflict: "Conflict — no write",
  skipped: "Skipped — no write", already: "Already returned — no write",
};
const value = input => input === undefined ? "(missing)" : JSON.stringify(input);

export function mountReturnPanel(panel, loadSource) {
  const form = panel.querySelector("form");
  const list = form.elements.listId;
  const previewButton = form.querySelector('button[type="submit"]');
  const applyButton = form.querySelector('button[type="button"]');
  const results = form.querySelector("ul");
  const status = form.querySelector('[role="status"]');
  const resumeButton = document.createElement("button");
  resumeButton.type = "button";
  resumeButton.textContent = "Resume staged return";
  resumeButton.setAttribute("aria-label", "Resume staged return at its exact retained WebDAV path");
  resumeButton.setAttribute("aria-describedby", status.id || "");
  if (!status.id) resumeButton.removeAttribute("aria-describedby");
  form.after(resumeButton);
  let preview = null;
  let busy = false;

  function clearPreview() {
    preview = null;
    results.replaceChildren();
    applyButton.disabled = true;
  }

  async function loadLists(event) {
    if (busy || !panel.open) return;
    previewButton.disabled = true;
    try {
      const { base } = await loadSource();
      const selected = list.value;
      list.replaceChildren(new Option("Select an original list", ""), ...base.lists
        .filter(row => row.id !== "inbox" && !row.archived)
        .map(row => new Option(row.name || row.id, row.id)));
      if ([...list.options].some(option => option.value === selected)) list.value = selected;
      previewButton.disabled = list.options.length < 2;
      if (previewButton.disabled) status.textContent = "No supported list was found in the original file.";
      else if (event?.type === "baseline-imported") status.textContent = "";
    } catch (error) {
      previewButton.disabled = true;
      status.textContent = error.message;
    }
  }

  async function run(work) {
    if (busy) return;
    const options = Object.fromEntries([...new FormData(form)].filter(([key]) => key !== "confirmed"));
    const controls = Array.from(form.elements);
    const disabled = controls.map(control => control.disabled);
    const resumeWasDisabled = resumeButton.disabled;
    busy = true;
    controls.forEach(control => { control.disabled = true; });
    resumeButton.disabled = true;
    try {
      await work(options);
    } catch (error) {
      clearPreview();
      status.textContent = error.message || "Return failed. Preview again before trying to apply.";
    } finally {
      controls.forEach((control, index) => { control.disabled = disabled[index]; });
      resumeButton.disabled = resumeWasDisabled;
      if (!panel.open) clearPreview();
      applyButton.disabled = !preview || !results.querySelector("input:checked");
      busy = false;
    }
  }

  panel.addEventListener("toggle", () => {
    if (!panel.open) {
      form.elements.password.value = "";
      if (form.elements.passphrase) form.elements.passphrase.value = "";
      clearPreview();
    }
    loadLists();
  });
  panel.addEventListener("baseline-imported", loadLists);
  if (panel.open) loadLists();
  form.addEventListener("input", event => {
    if (results.contains(event.target)) {
      applyButton.disabled = !results.querySelector("input:checked");
      return;
    }
    clearPreview();
    status.textContent = "";
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    clearPreview();
    status.textContent = "Reading browser and original Lists data…";
    run(async options => {
      preview = await inspectReturn(options, loadSource);
      for (const row of preview.rows) {
        const li = document.createElement("li");
        const selectable = row.kind === "update" || row.kind === "create";
        const label = document.createElement(selectable ? "label" : "span");
        li.dataset.kind = row.kind;
        li.dataset.taskId = row.taskId;
        if (row.field) li.dataset.field = row.field;
        if (selectable) {
          const checkbox = document.createElement("input");
          checkbox.type = "checkbox";
          checkbox.name = "confirmed";
          checkbox.value = row.key;
          label.append(checkbox);
        }
        const description = row.field ? ` · ${row.field}` : "";
        const detail = row.kind === "create" ? ` · ${row.changes.filter(change => ["title", "notes"].includes(change.f)).map(change => `${change.f}: ${value(change.v)}`).join(" · ")}`
          : (row.kind === "update" || row.kind === "conflict") ? ` · original: ${value(row.base)} · browser: ${value(row.browser)} · current Lists: ${value(row.native)}` : "";
        label.append(`${labels[row.kind]} · ${row.taskId}${description}${detail}${row.reason ? ` · ${row.reason}` : ""}`);
        li.append(label);
        results.append(li);
      }
      status.textContent = preview.rows.length ? "Preview only. Select the changes to apply; conflicts and skipped changes cannot be selected." : "No browser changes to return for this list.";
    });
  });
  applyButton.addEventListener("click", () => {
    const shown = preview;
    const selected = [...results.querySelectorAll("input:checked")].map(input => input.value);
    if (!shown || !selected.length) return;
    run(async options => {
      clearPreview();
      status.textContent = "Rechecking the preview before writing…";
      await applyReturn(options, loadSource, shown, selected);
      status.textContent = "Selected changes returned and verified in WebDAV. Resume sync in original Lists to read them.";
    });
  });
  resumeButton.addEventListener("click", () => {
    clearPreview();
    status.textContent = "Rechecking the retained staged return at its exact path…";
    run(async options => {
      const result = await resumeReturn(options, loadSource);
      status.textContent = result.status === "already-committed"
        ? `Retained staged return ${result.path} was already committed and verified in WebDAV; no new write was sent. Resume sync in original Lists to read it.`
        : `Retained staged return ${result.path} resumed at the same path and verified in WebDAV. Resume sync in original Lists to read it.`;
    });
  });
}
