// Browser-side Files tab filter & fold-state persistence helpers.

export interface FilesFilterState {
  value: string;
  selection: readonly [number | null, number | null, "forward" | "backward" | "none" | null] | null;
  expanded: Map<string, boolean>;
}

// Files is local to this session. Only capture user folds outside search;
// opening matching groups temporarily must not change their saved state.
export function captureFiles(
  panel: HTMLElement,
  files: FilesFilterState,
  input: HTMLInputElement,
): void {
  if (!files.value.trim()) {
    for (const group of panel.querySelectorAll<HTMLDetailsElement>("details[data-wave-group]")) {
      const key = group.dataset.waveGroup;
      if (key !== undefined) {
        files.expanded.set(key, group.open);
      }
    }
  }
  files.value = input.value;
  files.selection = [input.selectionStart, input.selectionEnd, input.selectionDirection];
}

export function filterFiles(panel: HTMLElement, files: FilesFilterState): void {
  const query = files.value.trim().toLowerCase();
  let matches = 0;
  let total = 0;
  const visibleByGroup = new Map<HTMLDetailsElement, number>();
  for (const row of panel.querySelectorAll<HTMLElement>(".artifactButton")) {
    total++;
    const pathText = (row.dataset.path ?? "").toLowerCase();
    const labelText = (row.querySelector(".artifactLabel")?.textContent ?? "").toLowerCase();
    const hidden = Boolean(query) && !pathText.includes(query) && !labelText.includes(query);
    row.hidden = hidden;
    if (!hidden) {
      matches++;
      const group = row.closest<HTMLDetailsElement>("[data-wave-group]");
      if (group) {
        visibleByGroup.set(group, (visibleByGroup.get(group) ?? 0) + 1);
      }
    }
  }
  for (const group of panel.querySelectorAll<HTMLDetailsElement>("[data-wave-group]")) {
    const visibleInGroup = visibleByGroup.get(group) ?? 0;
    group.hidden = visibleInGroup === 0;
    const key = group.dataset.waveGroup;
    group.open = Boolean(query) || (key !== undefined ? (files.expanded.get(key) ?? true) : true);
    const groupCount = group.querySelector<HTMLElement>("[data-wave-group-count]");
    if (groupCount) {
      groupCount.textContent = `(${visibleInGroup})`;
    }
  }
  const countEl = panel.querySelector<HTMLElement>("[data-file-filter-count]");
  if (countEl) {
    countEl.textContent = query ? `${matches}/${total}` : `${total}`;
  }
  const clearBtn = panel.querySelector<HTMLButtonElement>("[data-file-filter-clear]");
  if (clearBtn) {
    clearBtn.hidden = !query;
  }
  const empty = panel.querySelector<HTMLElement>("[data-no-matches]");
  if (empty) {
    empty.hidden = matches !== 0;
  }
}
