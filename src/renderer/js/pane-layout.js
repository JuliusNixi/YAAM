/* Split panels shared by the Chat and Code workspaces. A binary tree describes
 * the layout: every leaf shows one record (an object owning a `root` element),
 * every branch splits its area along one axis. Records are created, focused
 * and destroyed by the workspace; this module only arranges them. */
(() => {
  function create({ view, layout, minWidth = 320, minHeight = 448, dividerSize = 6, onRender, onResizeEnd }) {
    let tree = null;
    let previewPane = null;
    const preview = document.createElement("div");
    preview.className = "chat-drop-preview hidden";
    preview.setAttribute("aria-hidden", "true");
    const previewLabel = document.createElement("span");
    preview.append(previewLabel);

    const leaves = (node = tree) => !node ? [] : node.record ? [node] : [...leaves(node.first), ...leaves(node.second)];
    const leafFor = record => leaves().find(leaf => leaf.record === record);

    function dimensions(node) {
      if (node.record) return { width: minWidth, height: minHeight };
      const a = dimensions(node.first), b = dimensions(node.second);
      return node.axis === "horizontal" ? { width: a.width + b.width + dividerSize, height: Math.max(a.height, b.height) }
        : { width: Math.max(a.width, b.width), height: a.height + b.height + dividerSize };
    }

    function applyRatio(node) {
      const ratio = node.ratio ?? 0.5;
      node.divider.previousElementSibling.style.flexGrow = ratio;
      node.divider.nextElementSibling.style.flexGrow = 1 - ratio;
      node.divider.setAttribute("aria-valuenow", Math.round(ratio * 100));
    }

    // Workspaces that save pane sizes opt in with onResizeEnd. Measure the
    // two subtrees once per gesture; moving the handle only changes flex weights.
    function makeDivider(node) {
      const divider = document.createElement("div");
      divider.className = "chat-pane-divider";
      if (!onResizeEnd) {
        divider.setAttribute("aria-hidden", "true");
        return divider;
      }
      const horizontal = node.axis === "horizontal";
      const size = horizontal ? "width" : "height";
      const coordinate = horizontal ? "clientX" : "clientY";
      divider.tabIndex = 0;
      divider.setAttribute("role", "separator");
      divider.setAttribute("aria-orientation", horizontal ? "vertical" : "horizontal");
      divider.dataset.i18nAria = "Resize panels";
      divider.setAttribute("aria-label", t("Resize panels"));

      function measure() {
        const first = divider.previousElementSibling.getBoundingClientRect()[size];
        const total = first + divider.nextElementSibling.getBoundingClientRect()[size];
        return { first, total, min: dimensions(node.first)[size], max: total - dimensions(node.second)[size] };
      }
      function resize(bounds, delta) {
        if (bounds.max <= bounds.min) return;
        const next = Math.max(bounds.min, Math.min(bounds.first + delta, bounds.max));
        node.ratio = next / bounds.total;
        applyRatio(node);
      }

      let drag = null;
      divider.addEventListener("pointerdown", event => {
        if (event.button !== 0 || drag) return;
        drag = { bounds: measure(), start: event[coordinate], ratio: node.ratio, id: event.pointerId };
        divider.setPointerCapture(event.pointerId);
        divider.classList.add("is-dragging");
        event.preventDefault();
      });
      divider.addEventListener("pointermove", event => {
        if (drag && event.pointerId === drag.id) resize(drag.bounds, event[coordinate] - drag.start);
      });
      function finish(event) {
        if (!drag || event.pointerId !== drag.id) return;
        if (node.ratio !== drag.ratio) onResizeEnd();
        drag = null;
        divider.classList.remove("is-dragging");
      }
      divider.addEventListener("pointerup", finish);
      divider.addEventListener("pointercancel", finish);
      divider.addEventListener("lostpointercapture", finish);
      divider.addEventListener("keydown", event => {
        const back = horizontal ? "ArrowLeft" : "ArrowUp";
        const forward = horizontal ? "ArrowRight" : "ArrowDown";
        if (event.key !== back && event.key !== forward) return;
        event.preventDefault();
        event.stopPropagation();
        resize(measure(), event.key === back ? -16 : 16);
        onResizeEnd();
      });
      return divider;
    }

    function place(node, parent, before = null) {
      const element = node.record?.root || (node.element ||= document.createElement("div"));
      if (element.parentNode !== parent || element.nextSibling !== before) {
        // Move connected panes without restarting embedded previews or losing
        // textarea focus. Older Electron versions retain the standard fallback.
        if (element.isConnected && parent.isConnected && typeof parent.moveBefore === "function") parent.moveBefore(element, before);
        else parent.insertBefore(element, before);
      }
      const size = dimensions(node);
      element.style.minWidth = `${size.width}px`;
      element.style.minHeight = `${size.height}px`;
      if (!node.record) {
        element.className = "chat-split";
        element.dataset.axis = node.axis;
        const divider = node.divider ||= makeDivider(node);
        if (divider.parentNode !== element) element.append(divider);
        const first = place(node.first, element, divider);
        const second = place(node.second, element);
        for (const child of [...element.children]) if (child !== first && child !== divider && child !== second) child.remove();
        if (onResizeEnd) applyRatio(node);
      }
      return element;
    }

    function swap(node, target, replacement) {
      if (node === target) return replacement;
      if (!node || node.record) return node;
      node.first = swap(node.first, target, replacement);
      node.second = swap(node.second, target, replacement);
      if (!node.first) return node.second;
      if (!node.second) return node.first;
      return node;
    }

    function render() {
      const multiple = leaves().length > 1;
      view.classList.toggle("is-split", multiple);
      if (!tree) {
        layout.style.minWidth = layout.style.minHeight = "";
        layout.replaceChildren();
      } else {
        // Panes leaving the layout go first, while the document is still laid
        // out. Removing the one that holds the focus (its composer caret)
        // makes Blink update the selection, which forced a layout of the whole
        // incoming transcript when it was already inserted.
        const kept = leaves().map(leaf => leaf.record.root);
        const top = tree.record?.root || tree.element;
        for (const child of [...layout.children]) {
          if (child !== top && !kept.some(root => child === root || child.contains(root))) child.remove();
        }
        const size = dimensions(tree);
        layout.style.minWidth = `${size.width}px`;
        layout.style.minHeight = `${size.height}px`;
        const node = place(tree, layout);
        if (onResizeEnd) node.style.flexGrow = "";
        node.style.minWidth = "0";
        node.style.minHeight = "0";
        for (const child of [...layout.children]) if (child !== node) child.remove();
      }
      onRender?.({ multiple });
    }

    function clearPreview() {
      preview.remove();
      preview.classList.add("hidden");
      previewPane = null;
    }

    return {
      leaves,
      leafFor,
      render,
      get isEmpty() { return !tree; },
      // Shows the record in place of the target leaf, or alone when there is none.
      show(record, target) {
        tree = target ? swap(tree, target, { record }) : { record };
        render();
      },
      // Adds the record beside the target leaf, on the given edge of it.
      split(target, record, edge) {
        const added = { record };
        const before = edge === "left" || edge === "top";
        tree = swap(tree, target, { axis: edge === "left" || edge === "right" ? "horizontal" : "vertical",
          first: before ? added : target, second: before ? target : added });
        render();
      },
      // Removes the leaf; its sibling reclaims the space.
      close(target) {
        tree = swap(tree, target, null);
        render();
      },
      // A plain copy of the tree for persistence; the workspace describes leaves.
      snapshot(describe) {
        function copy(node) {
          if (!node) return null;
          if (node.record) return describe(node.record);
          const branch = { axis: node.axis, first: copy(node.first), second: copy(node.second) };
          if (node.ratio !== undefined) branch.ratio = node.ratio;
          return branch;
        }
        return copy(tree);
      },
      // Rebuilds a saved tree. Leaves the workspace cannot revive are skipped
      // and their sibling takes the whole area.
      restore(saved, revive) {
        const build = node => {
          if (!node) return null;
          if (!node.axis) { const record = revive(node); return record ? { record } : null; }
          const first = build(node.first), second = build(node.second);
          if (!first || !second) return first || second;
          const ratio = Number.isFinite(node.ratio) && node.ratio > 0 && node.ratio < 1 ? node.ratio : undefined;
          return { axis: node.axis === "vertical" ? "vertical" : "horizontal", ratio, first, second };
        };
        tree = build(saved);
        render();
      },
      // The nearest edge of the pane; with `center`, the fraction of the pane
      // around its middle that counts as "center" instead of an edge.
      edgeAt(root, event, { center = 0 } = {}) {
        const rect = root.getBoundingClientRect();
        const x = (event.clientX - rect.left) / rect.width, y = (event.clientY - rect.top) / rect.height;
        if (center > 0 && Math.abs(x - 0.5) < center / 2 && Math.abs(y - 0.5) < center / 2) return "center";
        return [["left", x], ["right", 1 - x], ["top", y], ["bottom", 1 - y]].sort((a, b) => a[1] - b[1])[0][0];
      },
      get previewPane() { return previewPane; },
      showPreview(record, edge, text) {
        preview.dataset.edge = edge;
        previewLabel.textContent = text;
        preview.classList.remove("hidden");
        if (previewPane !== record) { record.root.append(preview); previewPane = record; }
      },
      clearPreview,
    };
  }

  window.YAAMPaneLayout = { create };
})();
