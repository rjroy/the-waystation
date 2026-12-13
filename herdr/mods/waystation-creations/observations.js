import { div } from "gpui-kit";
import { Button, Input, InputState, h_flex, v_flex } from "gpui-base";
import { closeOverlay, setShared, shared } from "herdr";
import { displayProjectName, projectName, registeredProject } from "./creation-cli.js";
import { ObservationConflict, ObservationRefusal, ObservationUnknown, observationDiagnostic,
  observationFailure, observationTarget, singleLine } from "./observation-cli.js";

const SAVE = "Save observation";
const PROMOTE = "Promote to issue";
const CLOSE = "Close observation";
const LIST_INCOMPLETE = "Can’t load the full observation list for this Creation.";
export const OBSERVATIONS_CHANGED = "waystation.observations.changed";

export function copyObservationReference(id, cx) {
  cx.write_to_clipboard(`Read Waystation observation ${id}`);
}

function signalObservationChange() {
  // This is just an invalidation marker. No note or store information leaves
  // the view or gets persisted as Herdr shared state.
  try {
    const previous = shared(OBSERVATIONS_CHANGED);
    setShared(OBSERVATIONS_CHANGED, Number.isSafeInteger(previous) && previous < Number.MAX_SAFE_INTEGER ? previous + 1 : 1);
  } catch {} // A confirmed write is still a success; the sidebar can refresh.
}

function action(t, id, label, enabled, handler, kind = "plain") {
  const primary = kind === "primary";
  const selected = kind === "selected";
  return Button.new(id).flex().min_w(0).h(29).flex_none().items_center().px(8).rounded(6)
    .border(1).border_color(primary && enabled ? t.solid : "#00000000")
    .when(primary && enabled, el => el.bg(t.solid))
    .text_size(12.5).font_medium().text_color(enabled ? primary ? t.solid_foreground : t.foreground : t.dim)
    .accessibility_label(label).disabled(!enabled).tab_stop(enabled)
    .when(selected, el => el.selected(true).bg(t.selected))
    .when(enabled, el => el.cursor_pointer().focus(s => s.border_color(t.accent))
      .hover(s => primary ? s.opacity(0.88) : s.bg(t.hover)).on_click((_e, cx) => handler(cx)))
    .child(div().min_w(0).truncate().child(label));
}

const note = (t, text, color = t.muted) => div().text_size(12).line_height("17px").text_color(color).child(text);
const readOnly = detail => Boolean(detail?.record && !singleLine(detail.record.name));

export function displayText(text) {
  // Render plain text, with line breaks intact and other controls made visible.
  return text.replace(/\r\n|[\r\u2028\u2029]/gu, "\n")
    .replace(/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu,
      char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function readOnlyText(t, id, text) {
  return v_flex().id(id).max_h(86).min_w(0).overflow_y_scrollbar().mode("hover")
    .rounded(7).border(1).border_color(t.input).bg(t.background)
    .child(note(t, displayText(text), t.foreground).flex_none().px(9).py(6).whitespace_normal());
}

export class Observations {
  constructor(cli, options, cx) {
    this.cli = cli;
    this.authorityCurrent = options.authorityCurrent ?? (() => true);
    this.pinnedProject = options.pinnedProject;
    this.overlay = options.overlay;
    this.target = observationTarget(options);
    this.overviewProject = this.target?.project;
    this.overviewName = this.target ? displayProjectName(options.projectName) : undefined;
    this.scope = null;
    this.draft = "";
    this.input = InputState.new({ placeholder: "What did you notice?" });
    this.input.on("change", (_e, cx) => {
      this.draft = this.input.value();
      this.error = null;
      this.message = null;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => {
      if (this.scope) this.save(this.scope, this.scope.detail, null, cx);
    });
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.loadProjects(this.pinnedProject ?? options.defaultProject, cx);
  }

  get dirty() {
    const detail = this.scope?.detail;
    return readOnly(detail) ? Boolean(detail.heldDraft) : this.draft !== (detail?.record?.name ?? "");
  }

  setDraft(text) {
    if (this.input.value() !== text) this.input.set_value(text);
    this.draft = text;
  }

  current(scope, detail) {
    return !this.dismissed && this.scope === scope && scope.detail === detail;
  }

  focusEditor(scope, detail, cx) {
    if (readOnly(detail)) return;
    // The native input may only mount after this state change. Do not take
    // focus back if the user has already moved to another control.
    cx.timer.after(100, () => {
      if (this.current(scope, detail) && !detail?.loading && !readOnly(detail) &&
          !this.writing && this.handle.is_focused()) this.input.focus();
    });
  }

  cancel() {
    this.dismissed = true;
  }

  dismiss(cx) {
    if (this.dismissed || this.writing) return;
    if (this.dirty) {
      this.error = "Save or discard your changes before leaving.";
      cx.notify();
      return;
    }
    this.cancel();
    if (typeof this.overlay === "string") closeOverlay(this.overlay);
  }

  loadProjects(defaultProject, cx, action = "dialog-open") {
    if (this.dismissed || !this.authorityCurrent() || this.loadingProjects || this.inventory) return;
    const started = Date.now();
    this.loadingProjects = true;
    this.projectError = null;
    cx.notify();
    cx.spawn(async cx => {
      let inventory, failure;
      try { inventory = await this.cli.projectInventory(); }
      catch (error) { failure = observationFailure(error, "projects.list"); }
      if (this.dismissed) return;
      this.loadingProjects = false;
      const current = this.authorityCurrent();
      if (!current || failure) {
        this.projectError = "Can’t load registered Creations.";
        if (current) observationDiagnostic(action, failure.operation, failure.category, started);
        else observationDiagnostic(action, "projects.list", "scope-changed", started, "info");
        cx.notify();
        return;
      }
      if (inventory.projects.length === 0) observationDiagnostic(action, "projects.list", "empty", started, "info");
      this.inventory = inventory;
      this.projectLabels = this.labelsFor(inventory);
      if (this.target) {
        const { project, id } = this.target;
        this.target = null;
        const canonical = registeredProject(inventory.projects, project);
        if (canonical) this.selectProject(canonical, cx, id);
        else {
          this.targetError = "This observation’s Creation is no longer registered.";
          cx.notify();
        }
      } else {
        const canonical = registeredProject(inventory.projects, defaultProject);
        if (canonical) this.selectProject(canonical, cx);
        else cx.notify();
      }
    });
  }

  labelsFor({ projects, projectNames }) {
    const labels = new Map();
    const counts = new Map();
    for (const project of projects) {
      const label = projectName(projectNames, project) ??
        (this.overviewProject === project ? this.overviewName : undefined) ?? project;
      labels.set(project, label);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    for (const [project, base] of labels) {
      if (counts.get(base) === 1) continue;
      const suffix = ` (${project})`;
      let label = base + suffix;
      // A configured name can also match the generated label.
      while (counts.has(label)) label += suffix;
      labels.set(project, label);
    }
    return labels;
  }

  selectProject(project, cx, id = null) {
    if (this.dismissed || !this.authorityCurrent() || this.scope || !this.inventory?.projects.includes(project)) return;
    const scope = { project, detail: null, rows: [] };
    this.scope = scope;
    this.message = this.error = null;
    this.handle.focus();
    this.loadList(scope, cx);
    if (id) this.loadDetail(scope, id, null, cx);
    else this.focusEditor(scope, null, cx);
  }

  changeProject(scope, cx) {
    if (this.dismissed || this.scope !== scope || this.dirty || this.writing) return;
    this.scope = null;
    this.message = this.error = null;
    this.setDraft("");
    this.handle.focus();
    cx.notify();
  }

  loadList(scope, cx, replace = false, action = "dialog-list") {
    if (this.dismissed || this.scope !== scope || (scope.listRequest && !replace)) return;
    if (!this.authorityCurrent()) {
      // A pre-write read is obsolete even when we cannot start its replacement.
      if (scope.listRequest) {
        scope.listRequest = null;
        scope.listError = LIST_INCOMPLETE;
        cx.notify();
      }
      return;
    }
    const started = Date.now();
    const request = {};
    scope.listRequest = request;
    scope.listError = null;
    cx.notify();
    cx.spawn(async cx => {
      let rows, failure;
      try { rows = await this.cli.list(scope.project); }
      catch (error) { failure = observationFailure(error, "observation.list"); }
      if (this.dismissed) return;
      if (this.scope !== scope) {
        observationDiagnostic(action, "observation.list", "scope-changed", started, "info");
        return;
      }
      if (scope.listRequest !== request) return;
      scope.listRequest = null;
      if (!this.authorityCurrent()) {
        observationDiagnostic(action, "observation.list", "scope-changed", started, "info");
        scope.listError = LIST_INCOMPLETE;
      } else if (!failure) {
        if (rows.length === 0) observationDiagnostic(action, "observation.list", "empty", started, "info");
        scope.rows = rows;
      } else {
        observationDiagnostic(action, failure.operation, failure.category, started);
        scope.listError = LIST_INCOMPLETE;
      }
      cx.notify();
    });
  }

  openRow(scope, row, cx) {
    if (this.dismissed || this.scope !== scope || this.writing || this.dirty ||
        !scope.rows?.includes(row) || scope.detail?.id === row.id) return;
    // The old clean title is not a draft for the record that is about to load.
    this.setDraft("");
    this.loadDetail(scope, row.id, null, cx);
  }

  review(scope, detail, cx) {
    if (!this.current(scope, detail) || detail.loading || this.writing) return;
    this.loadDetail(scope, detail.id, detail, cx);
  }

  copyReference(scope, detail, cx) {
    if (!this.current(scope, detail) || detail?.loading || !detail?.record) return;
    copyObservationReference(detail.record.id, cx);
    this.copiedReference = detail;
    cx.notify();
  }

  loadDetail(scope, id, previous, cx) {
    const keepDraft = Boolean(previous?.record && this.dirty);
    const detail = { id, record: previous?.record, conflict: previous?.conflict,
      heldDraft: previous?.heldDraft, reviewed: previous?.reviewed, loading: true };
    scope.detail = detail;
    this.message = this.error = null;
    this.handle.focus();
    cx.notify();
    cx.spawn(async cx => {
      try {
        const row = await this.cli.get(scope.project, id);
        if (!this.current(scope, detail)) return;
        detail.id = row.id;
        detail.record = row;
        detail.conflict = false;
        detail.reviewed = keepDraft;
        detail.heldDraft = readOnly(detail) && keepDraft;
        scope.rows = scope.rows.map(item => item.id === row.id ? row : item);
        if (!keepDraft) this.setDraft(readOnly(detail) ? "" : row.name);
      } catch (error) {
        if (!this.current(scope, detail)) return;
        detail.loadError = error instanceof ObservationConflict ? "This observation is no longer available in this Creation."
          : "Can’t read this observation.";
      }
      detail.loading = false;
      cx.notify();
      if (detail.record) this.focusEditor(scope, detail, cx);
    });
  }

  newNote(scope, detail, cx) {
    if (!this.current(scope, detail) || this.writing || this.dirty) return;
    scope.detail = null;
    this.error = this.message = null;
    this.setDraft("");
    this.handle.focus();
    cx.notify();
    this.focusEditor(scope, null, cx);
  }

  discard(scope, detail, cx) {
    if (!this.current(scope, detail) || this.writing || detail?.loading || !this.dirty) return;
    if (readOnly(detail)) {
      detail.heldDraft = false;
      this.setDraft("");
    } else this.setDraft(detail?.record?.name ?? "");
    this.error = this.message = null;
    this.handle.focus();
    cx.notify();
    this.focusEditor(scope, detail, cx);
  }

  readyToSave(detail) {
    return Boolean(this.authorityCurrent() && !this.unknownWrite && !this.writing &&
      (!detail || detail.record && !detail.loading && !detail.conflict));
  }

  save(scope, detail, status, cx) {
    const isReadOnly = readOnly(detail);
    if (!this.current(scope, detail) || !this.readyToSave(detail) ||
        (!status && (!this.dirty || isReadOnly)) || (status && (!detail?.record || isReadOnly && this.dirty))) return;
    const text = isReadOnly ? undefined : this.input.value();
    if (text !== undefined && (!text.trim() || !singleLine(text))) {
      this.error = !text.trim() ? "Enter an observation." : "Keep the note to one line without control characters.";
      cx.notify();
      return;
    }
    this.error = this.message = null;
    this.writing = status === "open" ? "Promoting…" : status === "closed" ? "Closing…" : "Saving…";
    this.handle.focus();
    cx.notify();
    cx.spawn(async cx => {
      try {
        const row = detail
          ? await this.cli.patch(scope.project, detail.record, text, status)
          : await this.cli.create(scope.project, text);
        signalObservationChange();
        if (!this.current(scope, detail)) return;
        if (status) {
          scope.rows = scope.rows.filter(item => item.id !== row.id);
          scope.detail = null;
          this.setDraft("");
          this.message = status === "open" ? `Promoted to issue ${row.id}.` : "Observation closed.";
        } else if (detail) {
          scope.rows = scope.rows.map(item => item.id === row.id ? row : item);
          scope.detail = { id: row.id, record: row };
          this.setDraft(row.name);
          this.message = "Observation saved.";
        } else {
          scope.rows = [row, ...scope.rows.filter(item => item.id !== row.id)];
          this.setDraft("");
          this.message = "Observation saved.";
        }
        // A read started before this write may return a pre-write snapshot.
        if (scope.listRequest) this.loadList(scope, cx, true);
      } catch (error) {
        if (!this.current(scope, detail)) return;
        if (error instanceof ObservationUnknown) {
          this.unknownWrite = true;
          signalObservationChange();
          this.error = "The save outcome is unknown. Check the observations before making another change.";
        } else if (detail && error instanceof ObservationConflict) {
          detail.conflict = true;
          if (error.message) this.error = error.message;
        } else if (error instanceof ObservationRefusal) this.error = error.message;
        else this.error = status === "open" ? "Can’t promote this observation. Your note is still here."
          : status === "closed" ? "Can’t close this observation. Your note is still here."
            : "Can’t save this observation. Your note is still here.";
      }
      if (this.dismissed) return;
      this.writing = null;
      cx.notify();
      this.focusEditor(scope, scope.detail, cx);
    });
  }

  chooser(t) {
    const body = v_flex().flex_1().min_h(0).gap(6).pt(10)
      .child(div().font_semibold().child("Choose a Creation"));
    if (this.loadingProjects) return body.child(note(t, "Loading registered Creations…"));
    if (this.projectError) return body.child(note(t, this.projectError, t.blocked))
      .child(h_flex().child(action(t, "obs-retry-projects", "Retry Creations", true,
        // A configured pin can be revalidated. The opening checkout suggestion cannot.
        cx => this.loadProjects(this.pinnedProject, cx, "dialog-retry"))));
    if (this.targetError) body.child(note(t, this.targetError, t.blocked));
    if (!this.inventory?.projects.length) return body.child(note(t, "No Creations are registered yet."));
    return body.child(note(t, "Observations are saved to the Creation you select."))
      .child(v_flex().id("obs-projects").flex_1().min_h(0).overflow_y_scrollbar().mode("hover")
        .children(this.inventory.projects.map(project => {
          const label = this.projectLabels.get(project);
          return action(t, `obs-project-${project}`, label, true, cx => this.selectProject(project, cx)).tooltip(label);
        })));
  }

  list(t, scope) {
    const body = v_flex().flex_1().min_h(0).pt(9).gap(4).border_t(1).border_color(t.border)
      .child(div().text_size(12).font_semibold().child("Saved observations"));
    if (scope.listRequest) body.child(note(t, "Loading observations…"));
    if (scope.listError) body.child(note(t, scope.listError, t.blocked))
      .child(h_flex().child(action(t, "obs-retry-list", "Retry observations", true,
        cx => this.loadList(scope, cx, false, "dialog-retry"))));
    if (!scope.rows.length) return scope.listRequest || scope.listError
      ? body : body.child(note(t, "No saved observations for this Creation."));
    return body.child(v_flex().id("obs-list").flex_1().min_h(0).overflow_y_scrollbar().mode("hover")
      .children(scope.rows.map(row => {
        const preview = displayText(row.name).replaceAll("\n", " · ");
        return action(t, `obs-row-${row.id}`, preview, !this.dirty && !this.writing,
          cx => this.openRow(scope, row, cx), scope.detail?.id === row.id ? "selected" : "plain").tooltip(preview);
      })));
  }

  editor(t, scope) {
    const { detail } = scope;
    const isReadOnly = readOnly(detail);
    const body = v_flex().flex_none().gap(6)
      .child(h_flex().items_center().justify_between().gap(6)
        .child(div().text_size(12).font_semibold().child(detail ? isReadOnly ? "Read observation" : "Edit observation" : "New observation"))
        .when(Boolean(detail), el => el.child(action(t, "obs-new-note", "New observation", !this.dirty && !this.writing,
          cx => this.newNote(scope, detail, cx)))));
    if (detail?.loading) return body.child(note(t, "Reading observation…"));
    if (detail?.loadError) body.child(note(t, detail.loadError, t.blocked));
    if (detail?.conflict) body.child(note(t, "This observation changed. Review the latest version before continuing.", t.blocked));
    if (detail?.loadError || detail?.conflict) body.child(h_flex().child(action(t, "obs-review", "Review latest",
      !this.writing, cx => this.review(scope, detail, cx))));
    if (detail && !detail.record) return body;
    if (detail?.record) {
      const id = `Observation ID: ${detail.record.id}`;
      body.child(h_flex().items_center().gap(6)
        .child(note(t, id).min_w(0).truncate().tooltip(id))
        .child(action(t, "obs-copy-reference", "Copy reference", true, cx => this.copyReference(scope, detail, cx)))
        .when(this.copiedReference === detail, el => el.child(note(t, "Reference copied").flex_none())));
    }
    if (isReadOnly) {
      body.child(note(t, "Read-only. This saved text can’t be edited here."))
        .child(readOnlyText(t, "obs-read-only", detail.record.name));
      if (detail.heldDraft) body.child(note(t, "Your draft is below. Discard it before promoting or closing."))
        .child(readOnlyText(t, "obs-held-draft", this.draft || "(Empty draft)"));
    } else {
      if (detail?.reviewed && this.dirty) body.child(h_flex().gap(6).items_center()
        .child(note(t, "Saved version:").flex_none())
        .child(note(t, detail.record.name, t.foreground).min_w(0).truncate().tooltip(detail.record.name)));
      const field = this.writing ? h_flex().items_center().child(div().min_w(0).truncate().child(this.draft))
        : Input.new(this.input).accessibility_label("Observation text");
      body.child(field.h(34).px(9).rounded(7).border(1)
        .border_color(this.inputFocused ? t.accent : t.input).bg(t.background).text_color(t.foreground));
    }
    if (this.error) body.child(note(t, this.error, t.blocked));
    else if (this.writing || this.message) body.child(note(t, this.writing ?? this.message));
    else if (this.dirty && !isReadOnly) body.child(note(t, "Save or discard your draft before switching."));
    const ready = this.readyToSave(detail);
    const canTransition = ready && !(isReadOnly && this.dirty);
    return body.child(h_flex().items_center().flex_wrap().gap(4)
      .when(Boolean(detail), el => el
        .child(action(t, "obs-promote", PROMOTE, canTransition, cx => this.save(scope, detail, "open", cx)))
        .child(action(t, "obs-close-note", CLOSE, canTransition, cx => this.save(scope, detail, "closed", cx))))
      .child(div().flex_1())
      .when(this.dirty, el => el.child(action(t, "obs-discard", "Discard changes", !this.writing,
        cx => this.discard(scope, detail, cx))))
      .when(!isReadOnly, el => el.child(action(t, "obs-save", SAVE, ready && this.dirty,
        cx => this.save(scope, detail, null, cx), "primary"))));
  }

  render(t) {
    const panel = v_flex().id("observations").size_full().p(16).gap(8)
      .bg(t.popover).text_color(t.foreground)
      .on_mouse_down_out((e, cx) => {
        if (e.button === "left") this.dismiss(cx);
      });
    if (!this.authorityCurrent()) {
      return panel
        .child(note(t, "Observation configuration changed. Close this dialog to continue."))
        .when(this.unknownWrite, el => el.child(note(t,
          "The save outcome is unknown. Check the observations before trying again.", t.blocked)))
        .child(action(t, "obs-done", "Done", !this.writing, () => {
          this.cancel();
          if (typeof this.overlay === "string") closeOverlay(this.overlay);
        }));
    }
    const { scope } = this;
    const base = panel.min_h(0).text_size(13)
      .track_focus(this.handle).on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        cx.stop_propagation();
        this.dismiss(cx);
      })
      .child(h_flex().flex_none().items_center().gap(7)
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(15).child("Observations"))
        .child(action(t, "obs-done", "Done", !this.writing, cx => this.dismiss(cx))));
    if (!scope) return base.child(this.chooser(t));
    const label = this.projectLabels.get(scope.project);
    const heading = `Creation: ${label}`;
    return base.child(h_flex().flex_none().items_center().gap(7)
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted)
        .accessibility_label(heading).tooltip(heading).child(heading))
      .child(action(t, "obs-change-project", "Change Creation", !this.dirty && !this.writing,
        cx => this.changeProject(scope, cx))))
      .child(this.editor(t, scope))
      .child(this.list(t, scope));
  }
}
