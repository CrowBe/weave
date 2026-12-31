export function start(newKey, schedule) {
  const $ = (s) => document.querySelector(s);
  const element = (tag, text) => {
    const el = document.createElement(tag);
    el.textContent = text;
    return el;
  };
  const notice = $('#notice');
  let generation = 0;
  const rendered = new WeakMap();
  let previous = '',
    sending = false;
  function action(label, command, primary = false) {
    const button = element('button', label);
    if (primary) button.className = 'primary';
    button.onclick = () => send(command);
    return button;
  }
  function paint(view) {
    const unifiedModels =
      view.models &&
      view.models.interaction === view.models.orchestrator &&
      view.models.fast_decision === view.models.orchestrator;
    $('#mode').textContent = view.failed
      ? 'Processing stopped · restart to recover'
      : view.models
        ? unifiedModels
          ? '● Online · 2-tier unified'
          : '● Online · 4 roles live'
        : view.live
          ? '● SubQ · live'
          : '● Offline · local fixtures';
    if (view.budget && !view.failed) {
      const { remaining, limit } = view.budget;
      $('#mode').textContent += ' · ' + remaining + '/' + limit + ' Loom calls left';
    }
    const modelBar = $('#models');
    if (modelBar) {
      if (view.models) {
        modelBar.hidden = false;
        const roles = unifiedModels
          ? [
              ['Control Plane (SubQ Unified)', view.models.orchestrator],
              ['Action (Meta)', view.models.action],
            ]
          : [
              ['Chat', view.models.interaction],
              ['Fast Decision', view.models.fast_decision],
              ['Orchestrator', view.models.orchestrator],
              ['Action', view.models.action],
            ];
        modelBar.replaceChildren(
          ...roles.map(([label, model]) => {
            const chip = element('span', '');
            chip.className = 'role-pill';
            chip.append(element('b', label), ' ', element('code', model));
            return chip;
          }),
        );
      } else {
        modelBar.hidden = true;
      }
    }
    const chat = $('#chat');
    const follow = chat.scrollHeight - chat.clientHeight - chat.scrollTop < 32;
    for (const [index, line] of view.chat.entries()) {
      const current = chat.children.item(index);
      const signature = JSON.stringify(line);
      if (current && rendered.get(current) === signature) continue;
      const item = element('div', line.text);
      item.id = 'message-' + line.id;
      item.tabIndex = -1;
      item.className = 'message ' + line.from;
      const headerParts =
        line.from === 'user'
          ? ['You · message ' + line.seq]
          : ['Weave', ...(line.role ? [line.role] : []), ...(line.model ? [line.model] : [])];
      const header = element('small', [...headerParts, ...line.reports.map((n) => '#' + n)].join(' · '));
      if (line.supersededBy || line.correctsReply) {
        const link = element('a', line.supersededBy ? 'Superseded · view correction' : 'View earlier reply');
        link.href = '#message-' + (line.supersededBy ?? line.correctsReply);
        if (line.supersededBy) item.classList.add('superseded');
        header.append(' · ', link);
      }
      item.prepend(header);
      rendered.set(item, signature);
      if (current?.id === item.id) current.replaceWith(item);
      else chat.insertBefore(item, current);
    }
    while (chat.childElementCount > view.chat.length) chat.lastElementChild.remove();
    if (follow) chat.scrollTop = chat.scrollHeight;
    const mode = $('#attention-mode');
    if (mode && view.attention) {
      const quiet = view.attention.mode === 'quiet';
      mode.setAttribute('aria-pressed', String(quiet));
      mode.textContent = quiet ? 'Quiet mode on' : 'Quiet mode off';
      mode.onclick = () => send({ kind: 'attention', mode: quiet ? 'normal' : 'quiet', rev: view.attention.rev });
    }
    const deck = $('#cards');
    const expanded = new Set([...deck.querySelectorAll('details[open]')].map((d) => d.dataset.card));
    deck.replaceChildren();
    const impls = view.implementations ?? [];
    const activeLoom = view.cards.filter(
      (c) => (c.canCancel || c.status === 'uncertain_effect' || c.status === 'dispatched') && !c.deferred,
    ).length;
    const activeImpl = impls.filter(
      (r) =>
        r.status === 'implementing' ||
        r.status === 'waiting_for_user' ||
        r.status === 'ready' ||
        r.status === 'uncertain',
    ).length;
    $('#count').textContent = activeLoom + activeImpl;
    if (view.pending) deck.append(element('p', 'Routing message · waiting on model…'));
    for (const seq of view.stalled)
      deck.append(action('Routing stalled · withdraw message ' + seq, { kind: 'withdraw', seq }));
    if (!view.cards.length && !impls.length)
      deck.append(element('p', 'Inspection reports and sandbox implementation cards will appear here.'));
    for (const run of [...impls].reverse()) {
      const card = document.createElement('article');
      const isBlocker = run.status === 'failed' || run.status === 'uncertain' || run.status === 'waiting_for_user';
      card.className = 'impl-card' + (isBlocker ? ' blocker' : '');
      if (run.status === 'uncertain') card.append(element('strong', 'Verify run state'));
      else if (run.status === 'waiting_for_user') card.append(element('strong', 'Worker question'));
      const backendLabel = run.backend ? ' · ' + run.backend : '';
      card.append(
        element(
          'small',
          'Impl #' +
            run.id +
            ' / ' +
            run.status.replaceAll('_', ' ') +
            ' · ' +
            run.responsible_party +
            backendLabel +
            ' · step ' +
            run.steps +
            '/' +
            run.maxSteps,
        ),
        element('h3', run.prompt),
        element('small', 'Action: ' + run.actionModel),
      );
      if (run.externalRef) {
        const refParts = [
          run.externalRef.threadId ? 'thread ' + run.externalRef.threadId : '',
          run.externalRef.branch ? 'branch ' + run.externalRef.branch : '',
        ].filter(Boolean);
        if (refParts.length) card.append(element('small', refParts.join(' · ')));
      }
      if (run.summary) card.append(element('p', run.summary));
      if (run.error) card.append(element('p', 'Error: ' + run.error));
      if (run.uncertainReason) card.append(element('p', 'Uncertain: ' + run.uncertainReason));
      if (run.pendingQuestion) {
        const qBox = element('div', '');
        qBox.className = 'impl-question';
        qBox.append(element('p', run.pendingQuestion.prompt));
        if (run.pendingQuestion.options?.length) {
          const optRow = element('div', '');
          optRow.className = 'actions';
          for (const opt of run.pendingQuestion.options) {
            optRow.append(
              action(
                opt.label,
                {
                  kind: 'answer_impl',
                  id: run.id,
                  requestId: run.pendingQuestion.requestId,
                  answers: { response: opt.label },
                },
                true,
              ),
            );
          }
          qBox.append(optRow);
        }
        card.append(qBox);
      }
      if (run.diffs?.length) {
        const diffBox = document.createElement('details');
        diffBox.dataset.card = 'impl-diff-' + run.id;
        diffBox.open = expanded.has('impl-diff-' + run.id) || run.status === 'ready' || run.status === 'uncertain';
        diffBox.append(
          element('summary', 'Edits (' + run.diffs.length + ' file' + (run.diffs.length === 1 ? '' : 's') + ')'),
        );
        for (const d of run.diffs) {
          diffBox.append(element('small', d.path + ' (' + d.beforeLines + ' → ' + d.afterLines + ' lines)'));
          const pre = element('pre', d.preview);
          pre.className = 'diff';
          diffBox.append(pre);
        }
        card.append(diffBox);
      }
      if (run.checks?.length) {
        const list = element('ul', '');
        list.className = 'check-list';
        for (const chk of run.checks) {
          list.append(element('li', (chk.ok ? '✓ ' : '✗ ') + chk.command));
        }
        card.append(list);
      }
      if (run.canSteer) {
        const steerForm = document.createElement('form');
        steerForm.className = 'impl-steer';
        const steerInput = document.createElement('input');
        steerInput.placeholder = 'Steer running worker…';
        steerInput.setAttribute('aria-label', 'Steer implementation #' + run.id);
        const steerBtn = element('button', 'Steer');
        steerForm.append(steerInput, steerBtn);
        steerForm.onsubmit = (e) => {
          e.preventDefault();
          const msg = steerInput.value.trim();
          if (msg) {
            steerInput.value = '';
            send({ kind: 'steer_impl', id: run.id, message: msg });
          }
        };
        card.append(steerForm);
      }
      const buttons = document.createElement('div');
      buttons.className = 'actions';
      if (run.canReconcile) buttons.append(action('Reconcile', { kind: 'reconcile_impl', id: run.id }, true));
      if (run.canCancel) buttons.append(action('Cancel', { kind: 'cancel_impl', id: run.id }));
      else buttons.append(action('Dismiss', { kind: 'dismiss_impl', id: run.id }));
      card.append(buttons);
      deck.append(card);
    }
    const later = element('details', '');
    later.dataset.card = 'later';
    later.open = expanded.has('later');
    const deferred = view.cards.filter((c) => c.deferred).length;
    later.append(element('summary', 'Deferred · ' + deferred));
    const priority = (c) =>
      c.status === 'uncertain_effect' || c.attention === 'interrupt' ? 0 : c.attention === 'surface' ? 1 : 2;
    const quietCount = view.cards.filter((c) => c.attention === 'surface' && !c.deferred).length;
    if (quietCount) deck.append(element('p', quietCount + ' for review in the deck'));
    for (const c of [...view.cards].sort((a, b) => priority(a) - priority(b))) {
      const card = document.createElement('article');
      if (c.attention === 'interrupt' || c.status === 'uncertain_effect') {
        card.className = 'blocker';
        card.append(element('strong', c.status === 'uncertain_effect' ? 'Check the archive' : 'Needs attention'));
      }
      card.append(
        element(
          'small',
          '#' +
            c.id +
            ' / ' +
            (c.deferred ? 'deferred' : c.status.replaceAll('_', ' ')) +
            ' · ' +
            c.responsible_party +
            (c.seen ? ' · seen' : ''),
        ),
        element('h3', c.source),
        element('p', c.reason),
      );
      if (c.branches.length > 1) {
        const list = element('ul', '');
        list.className = 'branches';
        for (const branch of c.branches) {
          const row = element(
            'li',
            branch.source +
              ' · ' +
              (branch.evidence ? branch.evidence.lines + ' lines' : branch.status + ' · ' + branch.responsible_party),
          );
          if (branch.evidence) row.append(element('small', branch.evidence.digest));
          const dependencies = branch.evidence?.dependencies;
          if (dependencies)
            row.append(
              element(
                'p',
                dependencies.length ? 'Depends on ' + dependencies.join(', ') : 'No listed Weave dependencies',
              ),
            );
          list.append(row);
        }
        card.append(list);
      }
      if (c.evidence) card.append(element('p', c.evidence.lines + ' lines · ' + c.evidence.digest));
      if (c.changes) {
        const changes = element('div', '');
        changes.className = 'changes';
        changes.append(element('small', 'Since the previous inspection'));
        for (const text of c.changes.details) changes.append(element('p', text));
        if (!c.changes.details.length) changes.append(element('p', 'No changes detected in the inspected files.'));
        card.append(changes);
      }
      const detail = document.createElement('details');
      detail.dataset.card = String(c.id);
      detail.open = expanded.has(String(c.id));
      detail.append(element('summary', c.canRedirect ? 'Source history and redirect' : 'Source history'));
      for (const p of c.history) {
        const origin = p.basis?.origin === 'card' ? 'Card action ' : p.basis ? 'Message ' : 'Outbox entry ';
        const row = element('div', '');
        row.className = 'packet';
        row.append(element('p', origin + p.seq + ' → ' + p.source));
        if (p.basis) {
          if (p.basis.resolves) row.append(element('p', 'Resolved message ' + p.basis.resolves));
          const route =
            p.basis.origin === 'card'
              ? p.basis.interpretation === 'refresh'
                ? 'Rechecked on request'
                : 'Chosen on the card'
              : p.basis.role === 'orchestrator'
                ? 'Routed by the Orchestrator'
                : 'Routed by Fast Decision';
          row.append(element('p', route + ' · Read only · ' + p.basis.reads.join(', ')));
          row.append(
            element(
              'p',
              p.basis.criteria === 'verified_manifest_dependencies'
                ? 'Check line counts, digests and direct dependencies.'
                : 'Check the line count and digest.',
            ),
          );
        }
        if (p.digest) row.append(element('small', 'Delivered · ' + p.digest));
        detail.append(row);
      }
      card.append(detail);
      const buttons = document.createElement('div');
      buttons.className = 'actions';
      const scope = { id: c.id, rev: c.rev, watermark: c.watermark };
      if (['saved', 'archived'].includes(c.status)) {
        const link = element('a', 'Download report');
        link.href = '/reports/' + c.id;
        buttons.append(link);
      }
      if (c.resolution) {
        const seq = c.resolution.seq;
        card.append(element('p', 'Apply message ' + seq + ' to report #' + c.id + ' and inspect one source'));
        for (const source of c.resolution.sources) {
          buttons.append(action('Use ' + source, { ...scope, kind: 'resolve', source, seq }));
        }
      }
      if (c.canArchive) {
        card.append(element('p', 'Archiving writes a JSON copy beside the local workspace database.'));
        buttons.append(action('Archive JSON locally', { ...scope, kind: 'archive' }));
      }
      if (c.canReconcile) buttons.append(action('Check archive', { ...scope, kind: 'reconcile' }, true));
      if (c.canRefresh) {
        const confirm = c.status === 'failed';
        if (confirm) card.append(element('p', 'Inspect the listed source locally without another model call.'));
        buttons.append(
          action(confirm ? 'Inspect ' + c.source : 'Recheck source', { ...scope, kind: 'refresh' }, confirm),
        );
      }
      if (c.canRetry) buttons.append(action('Retry failed reads', { ...scope, kind: 'retry' }, true));
      if (c.canSave) buttons.append(action('Save locally', { ...scope, kind: 'save' }, true));
      if (c.canMarkSeen) buttons.append(action('Mark seen', { ...scope, kind: 'seen' }));
      if (c.canDefer) buttons.append(action('Defer', { ...scope, kind: 'defer' }));
      if (c.canReopen) buttons.append(action('Reopen', { ...scope, kind: 'reopen' }, true));
      if (c.canRedirect) {
        const choices = element('div', '');
        choices.className = 'actions';
        for (const source of c.redirects)
          choices.append(
            action((c.undoSource === source ? 'Undo · restore ' : 'Use ') + source, {
              ...scope,
              kind: 'redirect',
              source,
            }),
          );
        detail.append(choices);
      }
      if (c.canCancel) buttons.append(action('Cancel', { ...scope, kind: 'cancel' }));
      card.append(buttons);
      (c.deferred ? later : deck).append(card);
    }
    if (deferred) deck.append(later);
  }
  async function refresh() {
    const version = ++generation;
    const response = await fetch('/state');
    if (!response.ok) throw new Error();
    const text = await response.text();
    if (version === generation && text !== previous) {
      paint(JSON.parse(text));
      previous = text;
    }
  }
  async function send(command) {
    if (sending) {
      notice.textContent = 'A message is still sending. Please retry.';
      return;
    }
    sending = true;
    notice.replaceChildren();
    const payload = { key: newKey(), ...command };
    try {
      const response = await fetch('/outbox', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (response.status === 409)
        notice.textContent =
          payload.kind === 'attention'
            ? 'Quiet mode changed on another device. Check the current setting.'
            : 'The report changed or input is pending. Review the current card.';
      else if (!response.ok) throw new Error();
      else if (payload.kind === 'chat' && $('input').value.trim() === payload.text) $('input').value = '';
      await refresh();
    } catch {
      notice.append('Delivery unconfirmed. ', action('Retry', payload));
    } finally {
      sending = false;
    }
  }
  $('form').onsubmit = (e) => {
    e.preventDefault();
    const text = $('input').value.trim();
    if (text) send({ kind: 'chat', text });
  };
  for (const button of document.querySelectorAll('.prompts button'))
    button.onclick = () => send({ kind: 'chat', text: button.textContent });
  async function poll() {
    try {
      await refresh();
    } catch {
      $('#mode').textContent = 'Disconnected';
      previous = '';
    }
    schedule(poll);
  }
  poll();
}
