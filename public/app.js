(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------
  const _savedModel = localStorage.getItem('bv_gemini_model') || '';
  const state = {
    stats: null,
    chapters: [],
    corrections: [],
    ephemeralStorage: false,
    activeFlagTarget: null,
    aiEnvConfigured: false,
    geminiKey: localStorage.getItem('bv_gemini_key') || '',
    geminiModel: (!_savedModel || /^gemini-2\./.test(_savedModel)) ? 'gemini-3.5-flash-lite' : _savedModel,
    overview: null,
    viz: {
      mode: 'grid', // 'grid' | 'questions'
      subject: '',
      className: '',
      chapter: '',
      topic: '',
      topicSearch: '',
      contentType: 'all',
      status: 'all',
      sort: 'qnum_asc',
      q: '',
      page: 1,
      limit: 20,
      showRawLatex: false,
      expandAllExp: true,
      lastItems: []
    }
  };

  const LETTERS = { '1': 'A', '2': 'B', '3': 'C', '4': 'D' };
  const $ = sel => document.querySelector(sel);
  const $$ = sel => Array.from(document.querySelectorAll(sel));

  // ---------------------------------------------------------------------------
  // Utilities
  // ---------------------------------------------------------------------------
  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg, type = 'info') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    $('#toastContainer').appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }

  function openModal(id) { $(`#${id}`).classList.remove('hidden'); }
  function closeModal(id) { $(`#${id}`).classList.add('hidden'); }

  function updateAiIndicator() {
    const on = Boolean(state.geminiKey || state.aiEnvConfigured);
    $('#aiStatusDot').classList.toggle('on', on);
  }

  function aiHeaders() {
    const h = { 'Content-Type': 'application/json' };
    if (state.geminiKey) h['x-gemini-key'] = state.geminiKey;
    return h;
  }

  // ---------------------------------------------------------------------------
  // Rich Content Renderer (txt, eq via KaTeX, img with fallback, table)
  // ---------------------------------------------------------------------------
  function normalizeLatexForKatex(tex) {
    let s = String(tex ?? '');
    // Preserve leading LaTeX spaces (\ ) for step-by-step alignment, only trim trailing whitespace/newlines
    s = s.replace(/\r\n/g, '\n').replace(/\s+$/g, '');
    // Hoist font-size commands out of \mathrm{...} so KaTeX renders cleanly
    s = s.replace(/\\mathrm\{\s*\\(small|footnotesize|scriptsize|tiny|large|Large|normalsize)\s+/g, '\\$1 \\mathrm{');
    // Fix stray \small inside \begin{...}
    s = s.replace(/\\(small|footnotesize|scriptsize|tiny)\s*\\begin\{/g, '\\begin{');
    // If bare \\ appears outside a LaTeX environment (\begin{...}), wrap in left-aligned array
    const hasEnv = /\\begin\{[^}]+\}/.test(s);
    if (!hasEnv && /\\\\/.test(s) && s.replace(/\\\\/g, '').trim().length > 0) {
      s = `\\begin{array}{l}${s}\\end{array}`;
    }
    return s;
  }

  function renderLatex(tex, showRaw = false, inTable = false) {
    const rawStr = String(tex ?? '');
    // Bare line-break spacer like `\\`
    if (/^[\s\\]+$/.test(rawStr)) {
      return showRaw ? `<span class="raw-latex-code">${escapeHtml(rawStr)}</span>` : '<div class="seg-spacer"></div>';
    }
    const clean = normalizeLatexForKatex(rawStr);
    const useDisplay = !inTable;
    let rendered;
    if (window.katex) {
      try {
        rendered = window.katex.renderToString(clean, {
          throwOnError: false,
          displayMode: useDisplay,
          fleqn: true,
          strict: false
        });
      } catch {
        rendered = `<code class="inline-code">${escapeHtml(rawStr)}</code>`;
      }
    } else {
      rendered = `<code class="inline-code">${escapeHtml(rawStr)}</code>`;
    }
    const cls = useDisplay ? 'rich-eq-block' : 'rich-eq';
    const rawHtml = showRaw ? `<span class="raw-latex-code">${escapeHtml(rawStr)}</span>` : '';
    return `<span class="${cls}">${rendered}${rawHtml}</span>`;
  }

  function proxyImageUrl(rawUrl) {
    const u = String(rawUrl || '').trim();
    if (u.startsWith('https://sai-gyrus.s3.ap-south-1.amazonaws.com/')) {
      return `/api/img?url=${encodeURIComponent(u)}`;
    }
    return u;
  }

  function renderSegments(segments, opts = {}) {
    const showRaw = Boolean(opts.showRawLatex);
    const inTable = Boolean(opts.inTable);
    if (!Array.isArray(segments) || !segments.length) return '<span class="muted">(empty)</span>';

    const lines = segments.map(seg => {
      if (seg.type === 'txt') {
        const html = escapeHtml(seg.content).replace(/\r\n/g, '\n').replace(/\n/g, '<br>');
        return `<div class="seg-line seg-line-txt">${html}</div>`;
      }
      if (seg.type === 'eq') {
        if (/^[\s\\]+$/.test(String(seg.content ?? '')) && !showRaw) {
          return `<div class="seg-spacer"></div>`;
        }
        return `<div class="seg-line seg-line-eq">${renderLatex(seg.content, showRaw, inTable)}</div>`;
      }
      if (seg.type === 'img') {
        const raw = String(seg.content || '').trim();
        const proxied = escapeHtml(proxyImageUrl(raw));
        const direct = escapeHtml(raw);
        return `<div class="seg-line seg-line-img"><span class="img-slot"><img class="rich-img" src="${proxied}" alt="Question diagram" data-zoom-src="${proxied}" data-zoom-title="Collection Image" onerror="this.style.display='none'; this.nextElementSibling.classList.remove('hidden');" /><span class="rich-img-fallback hidden">Image could not load — <a href="${direct}" target="_blank" rel="noopener">Open image link</a></span></span></div>`;
      }
      if (seg.type === 'table') {
        const cellOpts = { ...opts, inTable: true };
        const thead = seg.headers?.length
          ? `<thead><tr>${seg.headers.map(h => `<th>${renderSegments(h, cellOpts)}</th>`).join('')}</tr></thead>`
          : '';
        const tbody = seg.rows?.length
          ? `<tbody>${seg.rows.map(r => `<tr>${r.map(c => `<td>${renderSegments(c, cellOpts)}</td>`).join('')}</tr>`).join('')}</tbody>`
          : '';
        const rawTbl = showRaw && seg.raw ? `<span class="raw-latex-code">${escapeHtml(seg.raw)}</span>` : '';
        return `<div class="seg-line seg-line-table"><div class="rich-table-wrap"><table class="rich-table">${thead}${tbody}</table>${rawTbl}</div></div>`;
      }
      return `<div class="seg-line">${escapeHtml(seg.content || '').replace(/\n/g, '<br>')}</div>`;
    });

    return `<div class="seg-stack${inTable ? ' in-table' : ''}">${lines.join('')}</div>`;
  }

  function renderDiffOps(diff) {
    if (!diff || !Array.isArray(diff.ops) || !diff.ops.length) {
      return '<span class="muted">(no text)</span>';
    }
    return `<div class="diff-text">${diff.ops.map(op => {
      if (op.type === 'equal') {
        return `<span class="diff-equal">${escapeHtml(op.text)}</span>`;
      }
      if (op.type === 'book_only') {
        return `<span class="diff-book" title="In uploaded book only">${escapeHtml(op.text)}</span>`;
      }
      if (op.type === 'json_only') {
        return `<span class="diff-json" title="In JSON collection only">${escapeHtml(op.text)}</span>`;
      }
      if (op.type === 'typo_pair') {
        return `<span class="diff-typo-pair" title="Possible spelling mismatch (distance ${op.distance})"><span class="tp-book">${escapeHtml(op.book)}</span><span class="tp-arrow">→</span><span class="tp-json">${escapeHtml(op.json)}</span></span>`;
      }
      if (op.type === 'replace') {
        return `<span class="diff-book" title="Book">${escapeHtml(op.book)}</span> <span class="diff-json" title="JSON">${escapeHtml(op.json)}</span>`;
      }
      return escapeHtml(op.text || '');
    }).join(' ')}</div>`;
  }

  // ---------------------------------------------------------------------------
  // Bootstrap Data Loading
  // ---------------------------------------------------------------------------
  function loadLocalCorrections() {
    try {
      const raw = localStorage.getItem('bv_corrections_v1');
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function saveLocalCorrections(list) {
    if (!state.ephemeralStorage) return;
    try {
      localStorage.setItem('bv_corrections_v1', JSON.stringify(list));
    } catch {
      // ignore quota errors
    }
  }

  function mergeCorrectionLists(primary, secondary) {
    const out = [...primary];
    for (const item of secondary) {
      const exists = out.some(x => x.id === item.id || (item.mcqId && x.mcqId === item.mcqId && x.sourceLabel === item.sourceLabel));
      if (!exists) out.push(item);
    }
    return out;
  }

  async function loadInitialData() {
    try {
      const [statsRes, chapRes, corrRes] = await Promise.all([
        fetch('/api/stats').then(r => r.json()),
        fetch('/api/chapters').then(r => r.json()),
        fetch('/api/corrections').then(r => r.json())
      ]);
      state.stats = statsRes;
      state.chapters = chapRes.chapters || [];
      state.ephemeralStorage = Boolean(statsRes.ephemeralStorage);
      const serverCorr = corrRes.corrections || [];
      state.corrections = state.ephemeralStorage
        ? mergeCorrectionLists(serverCorr, loadLocalCorrections())
        : serverCorr;
      saveLocalCorrections(state.corrections);
      state.aiEnvConfigured = Boolean(statsRes.aiEnvConfigured);

      $('#datasetStats').textContent =
        `${statsRes.chaptersCount} chapters · ${statsRes.questionsCount.toLocaleString()} questions (${statsRes.activeCount.toLocaleString()} active)`;

      const subjOptions = ['<option value="">All Subjects</option>']
        .concat((statsRes.subjects || []).map(s => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`))
        .join('');
      $('#searchSubject').innerHTML = subjOptions;
      $('#auditSubject').innerHTML = subjOptions;

      populateChapterSelect('#searchChapter', '');
      populateChapterSelect('#aiAuditChapter', '');

      $('#correctionsBadge').textContent = state.corrections.length;
      $('#envKeyNotice').classList.toggle('hidden', !state.aiEnvConfigured);
      $('#geminiKeyInput').value = state.geminiKey;
      $('#geminiModelInput').value = state.geminiModel;
      updateAiIndicator();
      renderCorrectionsLog();
      ensureOverviewLoaded();
    } catch (err) {
      console.error(err);
      showToast('Failed to load collection metadata from server.', 'error');
    }
  }

  function populateChapterSelect(selectId, subject) {
    const filtered = subject
      ? state.chapters.filter(c => c.subject === subject)
      : state.chapters;
    const opts = ['<option value="">All Chapters</option>'];
    for (const c of filtered.sort((a, b) => a.subject.localeCompare(b.subject) || (a.chapterNumber - b.chapterNumber))) {
      opts.push(
        `<option value="${c.chapterNumber}" data-subject="${escapeHtml(c.subject)}">${escapeHtml(c.subject)} Ch.${c.chapterNumber} (${escapeHtml(c.className)}) — ${escapeHtml(c.topicName)} [${c.questionCount}]</option>`
      );
    }
    $(selectId).innerHTML = opts.join('');
  }

  // Corrections CRUD & Log Tab
  // ---------------------------------------------------------------------------
  async function saveCorrectionEntry(payload) {
    let entry = null;
    try {
      const resp = await fetch('/api/corrections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Save failed');
      entry = data.entry;
    } catch (err) {
      if (!state.ephemeralStorage) throw err;
      entry = {
        id: payload.id || (crypto.randomUUID ? crypto.randomUUID() : `loc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
        createdAt: new Date().toISOString(),
        ...payload
      };
    }
    const idx = state.corrections.findIndex(c => c.id === entry.id || (entry.mcqId && c.mcqId === entry.mcqId && c.sourceLabel === entry.sourceLabel));
    if (idx >= 0) state.corrections[idx] = entry;
    else state.corrections.unshift(entry);
    saveLocalCorrections(state.corrections);
    $('#correctionsBadge').textContent = state.corrections.length;
    renderCorrectionsLog();
  }

  function renderCorrectionsLog() {
    const wrap = $('#correctionsList');
    if (!state.corrections.length) {
      wrap.innerHTML = `<div class="empty-state">No corrections or confirmations saved yet. Verify a page and click <strong>Flag Correction</strong> or <strong>Confirm OK</strong> on any card.</div>`;
      return;
    }
    wrap.innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>Status</th>
            <th>MCQ ID</th>
            <th>Location</th>
            <th>Issue Types</th>
            <th>Answer</th>
            <th>Note</th>
            <th>Source</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          ${state.corrections.map(c => {
            const isOkOrResolved = c.status === 'ok' || c.status === 'resolved';
            const statusLabel = c.status === 'resolved' ? 'Resolved' : c.status === 'ok' ? 'OK' : 'Flagged';
            return `
            <tr>
              <td><span class="status-badge ${isOkOrResolved ? 'exact' : 'mismatch'}">${statusLabel}</span></td>
              <td class="mono"><strong>${escapeHtml(c.mcqId || '—')}</strong></td>
              <td>${escapeHtml(c.subject || '')}${c.chapterNumber ? ` Ch.${c.chapterNumber}` : ''}${c.questionNumber ? ` Q.${c.questionNumber}` : ''}</td>
              <td>${(c.issueTypes || []).map(t => `<span class="meta-pill warn" style="margin:1px;">${escapeHtml(t)}</span>`).join(' ') || '—'}</td>
              <td>${c.jsonAnswer ? `JSON: ${LETTERS[c.jsonAnswer] || c.jsonAnswer}` : '—'}${c.suggestedAnswer ? `<br><strong style="color:var(--danger);">→ ${LETTERS[c.suggestedAnswer] || c.suggestedAnswer}</strong>` : ''}</td>
              <td style="max-width:300px;">${escapeHtml(c.note || '')}</td>
              <td class="muted">${escapeHtml(c.sourceLabel || '')}</td>
              <td><button type="button" class="btn btn-ghost btn-xs" data-delete-corr="${escapeHtml(c.id)}">Delete</button></td>
            </tr>
          `;
          }).join('')}
        </tbody>
      </table>
    `;
  }

  // Search Collection Tab & Spell Audit
  // ---------------------------------------------------------------------------
  async function runSearch() {
    const params = new URLSearchParams({
      q: $('#searchQuery').value.trim(),
      subject: $('#searchSubject').value,
      chapter: $('#searchChapter').value,
      includeArchived: $('#searchArchived').checked ? 'true' : 'false',
      limit: '30'
    });
    const data = await fetch(`/api/search?${params}`).then(r => r.json());
    $('#searchMeta').textContent = `Showing ${data.results.length} of ${data.totalMatched.toLocaleString()} matching question(s).`;
    if (!data.results.length) {
      $('#searchResults').innerHTML = `<div class="empty-state">No questions found.</div>`;
      return;
    }
    $('#searchResults').innerHTML = data.results.map(q => `
      <div class="search-q-card">
        <div class="search-q-head">
          <div class="card-head-left">
            <span class="meta-pill mcq">${escapeHtml(q.mcqId)}</span>
            <span class="meta-pill">${escapeHtml(q.subject)} · ${escapeHtml(q.className)} · Ch.${q.chapterNumber} · Q.${q.questionNumber}</span>
            <span class="meta-pill">${escapeHtml(q.topicName)}</span>
            ${q.isArchived ? '<span class="meta-pill warn">Archived</span>' : ''}
            ${q.isDelete ? '<span class="meta-pill danger">Deleted</span>' : ''}
          </div>
          <span class="status-badge exact">Answer: ${q.answer} (${LETTERS[q.answer] || q.answer})</span>
        </div>
        <div class="q-text-box">
          <div class="section-kicker">Question</div>
          <div>${renderSegments(q.questionSegments)}</div>
        </div>
        <div class="section-kicker">Options</div>
        <div class="search-opts-grid">
          ${['1', '2', '3', '4'].map(k => {
            const isCorrect = String(q.answer) === k;
            return `
              <div class="search-opt ${isCorrect ? 'correct' : ''}">
                <strong>(${LETTERS[k]} / Option ${k})</strong>${isCorrect ? '<span class="correct-opt-tag">✓ Correct Answer</span>' : ''}
                <div style="margin-top:4px;">${renderSegments(q.options?.[k])}</div>
              </div>
            `;
          }).join('')}
        </div>
        <div class="viz-answer-bar">
          <span class="viz-answer-pill">✓ Correct Answer</span>
          <strong>Option ${escapeHtml(q.answer)} (${LETTERS[q.answer] || q.answer})</strong>
          <span style="color:#047857;">—</span>
          <span>${renderSegments(q.options?.[q.answer])}</span>
        </div>
        ${q.explanationSegments?.length ? `
          <div class="viz-exp-box">
            <span class="viz-exp-pill">Explanation</span>
            <div>${renderSegments(q.explanationSegments)}</div>
          </div>
        ` : `<div class="viz-exp-empty"><strong>Explanation:</strong> Not provided in JSON for this question.</div>`}
        ${q.noteSegments?.length ? `
          <div class="viz-note-box"><strong>Editorial Note:</strong> ${renderSegments(q.noteSegments)}</div>
        ` : ''}
        <div id="search-ai-${escapeHtml(q.mcqId)}" class="hidden"></div>
        <div class="viz-q-foot" style="padding:10px 0 0; margin-top:10px; border-top:1px solid var(--border);">
          <div></div>
          <div class="btn-row">
            <button type="button" class="btn btn-purple-soft btn-xs" data-ai-verify-mcq="${escapeHtml(q.mcqId)}" data-ai-target="search-ai-${escapeHtml(q.mcqId)}">✦ AI Verify</button>
          </div>
        </div>
      </div>
    `).join('');
  }

  async function runSpellAudit() {
    const subj = $('#searchSubject').value;
    const ch = $('#searchChapter').value;
    const panel = $('#spellAuditPanel');
    panel.classList.remove('hidden');
    panel.innerHTML = '<strong>Scanning JSON questions for likely spelling mistakes...</strong>';
    const params = new URLSearchParams({ subject: subj, chapter: ch, includeArchived: $('#searchArchived').checked ? 'true' : 'false' });
    const data = await fetch(`/api/spell-audit?${params}`).then(r => r.json());
    if (!data.flagged?.length) {
      panel.innerHTML = `<strong>Spell Audit:</strong> Scanned ${data.scanned} question(s). No obvious typos detected by local heuristic!`;
      return;
    }
    panel.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
        <strong>Spell Audit: Found ${data.flagged.length} question(s) with possible typos (scanned ${data.scanned})</strong>
        <button type="button" class="btn btn-ghost btn-xs" onclick="document.getElementById('spellAuditPanel').classList.add('hidden')">Hide</button>
      </div>
      ${data.flagged.slice(0, 40).map(f => `
        <div class="audit-item">
          <strong class="mono">${escapeHtml(f.mcqId)}</strong> (${escapeHtml(f.subject)} Ch.${f.chapterNumber} Q.${f.questionNumber}) —
          ${f.alerts.map(a => `<span class="meta-pill danger">${escapeHtml(a.location)}: "${escapeHtml(a.word)}" → "${escapeHtml(a.suggestion)}"</span>`).join(' ')}
          <div class="muted" style="margin-top:2px;">${escapeHtml(f.preview)}...</div>
        </div>
      `).join('')}
    `;
  }

  // ---------------------------------------------------------------------------
  // Collection Visualizer (By Subject & Topic Name + Full LaTeX/Table/Image)
  // ---------------------------------------------------------------------------
  const SUBJ_COLORS = {
    Botany: '#10b981',
    Chemistry: '#6366f1',
    Physics: '#f59e0b',
    Zoology: '#ec4899'
  };

  async function ensureOverviewLoaded() {
    if (state.overview) {
      renderVizHero();
      renderVizTree();
      renderVizMain();
      return;
    }
    try {
      const data = await fetch('/api/overview').then(r => r.json());
      state.overview = data;
      renderVizHero();
      renderVizTree();
      renderVizMain();
    } catch (err) {
      console.error(err);
      showToast('Failed to load collection overview.', 'error');
    }
  }

  function renderVizHero() {
    if (!state.overview) return;
    const t = state.overview.totals;
    $('#vizKpiGrid').innerHTML = `
      <div class="kpi-card indigo"><div class="kpi-label">Subjects / Topics</div><div class="kpi-val">${t.subjectsCount} / ${t.topicsCount}</div></div>
      <div class="kpi-card"><div class="kpi-label">Total Questions</div><div class="kpi-val">${t.questionsCount.toLocaleString()}</div></div>
      <div class="kpi-card green"><div class="kpi-label">Active</div><div class="kpi-val">${t.active.toLocaleString()}</div></div>
      <div class="kpi-card indigo"><div class="kpi-label">With LaTeX Eq</div><div class="kpi-val">${t.withEq.toLocaleString()}</div></div>
      <div class="kpi-card amber"><div class="kpi-label">With Tables</div><div class="kpi-val">${t.withTable.toLocaleString()}</div></div>
      <div class="kpi-card purple"><div class="kpi-label">With Images</div><div class="kpi-val">${t.withImg.toLocaleString()}</div></div>
      <div class="kpi-card"><div class="kpi-label">With Notes</div><div class="kpi-val">${t.withNote.toLocaleString()}</div></div>
    `;

    const maxTotal = Math.max(...state.overview.subjects.map(s => s.total), 1);
    $('#vizSubjectBars').innerHTML = state.overview.subjects.map(s => {
      const activePct = Math.round((s.active / maxTotal) * 100);
      const archPct = Math.round(((s.archived + s.deleted) / maxTotal) * 100);
      const isActive = state.viz.subject === s.subject && !state.viz.topic;
      const clsKey = s.subject.toLowerCase();
      return `
        <button type="button" class="subj-bar-card ${isActive ? 'active' : ''}" data-viz-subject="${escapeHtml(s.subject)}">
          <div class="subj-bar-top">
            <span class="subj-name">${escapeHtml(s.subject)}</span>
            <span class="subj-count">${s.total.toLocaleString()} Qs</span>
          </div>
          <div class="subj-track">
            <div class="subj-seg-${clsKey}" style="width:${activePct}%"></div>
            <div class="subj-seg-archived" style="width:${archPct}%"></div>
          </div>
          <div class="subj-mini-stats">
            <span class="mini-tag">${s.topicsCount} topics</span>
            <span class="mini-tag">LaTeX: ${s.withEq}</span>
            <span class="mini-tag">Tables: ${s.withTable}</span>
            <span class="mini-tag">Images: ${s.withImg}</span>
          </div>
        </button>
      `;
    }).join('');
  }

  function renderVizTree() {
    if (!state.overview) return;
    const q = state.viz.topicSearch.trim().toLowerCase();
    const cls = state.viz.className;

    $('#vizTopicTree').innerHTML = state.overview.subjects.map(sub => {
      const topics = sub.topics.filter(tp => {
        if (cls && tp.className !== cls) return false;
        if (q && !tp.topicName.toLowerCase().includes(q) && !sub.subject.toLowerCase().includes(q)) return false;
        return true;
      });
      if (!topics.length) return '';
      const maxQ = Math.max(...topics.map(t => t.stats.total), 1);
      const isSubjActive = state.viz.subject === sub.subject && !state.viz.topic;
      return `
        <div class="tree-subj-group">
          <button type="button" class="tree-subj-btn ${isSubjActive ? 'active' : ''}" data-viz-subject="${escapeHtml(sub.subject)}">
            <span>${escapeHtml(sub.subject)} (${topics.length})</span>
            <span class="mono" style="font-size:11px;">${sub.total}</span>
          </button>
          <div class="tree-topic-list">
            ${topics.map(tp => {
              const isTpActive = state.viz.subject === tp.subject && state.viz.topic === tp.topicName && Number(state.viz.chapter) === Number(tp.chapterNumber);
              const pct = Math.round((tp.stats.total / maxQ) * 100);
              return `
                <button type="button" class="tree-topic-btn ${isTpActive ? 'active' : ''}"
                  data-viz-topic="${escapeHtml(tp.topicName)}"
                  data-viz-topic-subject="${escapeHtml(tp.subject)}"
                  data-viz-topic-chapter="${tp.chapterNumber}"
                  data-viz-topic-class="${escapeHtml(tp.className)}">
                  <div class="tree-topic-top">
                    <span class="tree-topic-name" title="${escapeHtml(tp.topicName)}">${escapeHtml(tp.className)}·${tp.chapterNumber}. ${escapeHtml(tp.topicName)}</span>
                    <span class="tree-topic-count">${tp.stats.total}</span>
                  </div>
                  <div class="tree-topic-bar"><div class="tree-topic-bar-fill" style="width:${pct}%; background:${SUBJ_COLORS[tp.subject] || 'var(--primary)'}"></div></div>
                </button>
              `;
            }).join('')}
          </div>
        </div>
      `;
    }).join('') || '<div class="muted" style="font-size:12px; padding:12px;">No matching topics.</div>';
  }

  function renderVizMain() {
    const showGrid = state.viz.mode === 'grid';
    $('#vizOverviewGridWrap').classList.toggle('hidden', !showGrid);
    $('#vizQuestionsWrap').classList.toggle('hidden', showGrid);
    if (showGrid) renderVizOverviewGrid();
    else loadVizQuestions();
  }

  function renderVizOverviewGrid() {
    if (!state.overview) return;
    const q = state.viz.topicSearch.trim().toLowerCase();
    const cls = state.viz.className;
    const selectedSubj = state.viz.subject;

    const html = state.overview.subjects
      .filter(s => !selectedSubj || s.subject === selectedSubj)
      .map(sub => {
        const topics = sub.topics.filter(tp => {
          if (cls && tp.className !== cls) return false;
          if (q && !tp.topicName.toLowerCase().includes(q) && !sub.subject.toLowerCase().includes(q)) return false;
          return true;
        });
        if (!topics.length) return '';
        const color = SUBJ_COLORS[sub.subject] || '#4338ca';
        const maxQ = Math.max(...topics.map(t => t.stats.total), 1);

        return `
          <div class="viz-subj-section">
            <div class="viz-subj-section-head">
              <h3><span class="subj-dot" style="background:${color}"></span>${escapeHtml(sub.subject)} — ${topics.length} Topic${topics.length === 1 ? '' : 's'}</h3>
              <button type="button" class="btn btn-ghost btn-xs" data-viz-open-subj="${escapeHtml(sub.subject)}">View all ${sub.total.toLocaleString()} questions →</button>
            </div>
            <div class="viz-topic-cards-grid">
              ${topics.map(tp => {
                const st = tp.stats;
                const activeW = Math.round((st.active / maxQ) * 100);
                const archW = Math.round(((st.archived + st.deleted) / maxQ) * 100);
                return `
                  <div class="topic-card"
                    data-viz-topic="${escapeHtml(tp.topicName)}"
                    data-viz-topic-subject="${escapeHtml(tp.subject)}"
                    data-viz-topic-chapter="${tp.chapterNumber}"
                    data-viz-topic-class="${escapeHtml(tp.className)}">
                    <div class="topic-card-top">
                      <span>Class ${escapeHtml(tp.className)} · Ch. ${tp.chapterNumber}</span>
                      <span class="mono" style="color:var(--text);">${st.total} Qs</span>
                    </div>
                    <div class="topic-card-title">${escapeHtml(tp.topicName)}</div>
                    <div class="topic-card-bar">
                      <div style="width:${activeW}%; background:${color};"></div>
                      <div style="width:${archW}%; background:#94a3b8;"></div>
                    </div>
                    <div class="topic-card-badges">
                      ${st.withEq ? `<span class="ctype-badge eq">LaTeX ${st.withEq}</span>` : ''}
                      ${st.withTable ? `<span class="ctype-badge table">Tables ${st.withTable}</span>` : ''}
                      ${st.withImg ? `<span class="ctype-badge img">Images ${st.withImg}</span>` : ''}
                      ${st.withNote ? `<span class="ctype-badge note">Notes ${st.withNote}</span>` : ''}
                      ${st.archived ? `<span class="ctype-badge">Archived ${st.archived}</span>` : ''}
                    </div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        `;
      }).join('');

    $('#vizOverviewGridWrap').innerHTML = html || '<div class="empty-state">No topics match your filters.</div>';
  }

  async function loadVizQuestions() {
    const v = state.viz;
    const params = new URLSearchParams({
      subject: v.subject,
      className: v.className,
      chapter: v.chapter,
      topic: v.topic,
      contentType: v.contentType,
      status: v.status,
      sort: v.sort,
      q: v.q,
      page: String(v.page),
      limit: String(v.limit)
    });

    $('#vizQuestionsList').innerHTML = '<div class="empty-state">Loading questions with LaTeX, tables &amp; images...</div>';
    try {
      const data = await fetch(`/api/browse?${params}`).then(r => r.json());
      v.lastItems = data.items || [];

      const bc = [v.subject || 'All Subjects', v.className ? `Class ${v.className}` : '', v.chapter ? `Ch. ${v.chapter}` : ''].filter(Boolean).join(' / ');
      $('#vizBreadcrumb').textContent = bc;
      $('#vizTopicTitle').textContent = v.topic || `${v.subject || 'All Subjects'} — All Questions`;
      const f = data.facets || {};
      $('#vizFacetPills').innerHTML = `
        <span class="meta-pill"><strong>${data.total.toLocaleString()}</strong> shown</span>
        <span class="ctype-badge eq">LaTeX: ${f.withEq || 0}</span>
        <span class="ctype-badge table">Tables: ${f.withTable || 0}</span>
        <span class="ctype-badge img">Images: ${f.withImg || 0}</span>
        <span class="ctype-badge note">Notes: ${f.withNote || 0}</span>
        <span class="meta-pill">Active: ${f.active || 0}</span>
        ${f.archived ? `<span class="meta-pill warn">Archived: ${f.archived}</span>` : ''}
        ${f.deleted ? `<span class="meta-pill danger">Deleted: ${f.deleted}</span>` : ''}
      `;

      renderVizQuestions(data);
    } catch (err) {
      console.error(err);
      $('#vizQuestionsList').innerHTML = `<div class="empty-state">Error loading questions: ${escapeHtml(err.message)}</div>`;
    }
  }

  function extractRawBlock(q) {
    const segDump = segs => (segs || []).map(s => {
      if (s.type === 'eq') return `[LATEX] ${s.content}`;
      if (s.type === 'table') return `[TABLE JSON] ${s.raw || ''}`;
      if (s.type === 'img') return `[IMAGE URL] ${s.content}`;
      return s.content;
    }).join('\n');

    return [
      `=== ${q.mcqId} (${q.subject} Class ${q.className} Ch.${q.chapterNumber} Q.${q.questionNumber}) ===`,
      `QUESTION:\n${segDump(q.questionSegments)}`,
      `OPT 1 (A):\n${segDump(q.options?.['1'])}`,
      `OPT 2 (B):\n${segDump(q.options?.['2'])}`,
      `OPT 3 (C):\n${segDump(q.options?.['3'])}`,
      `OPT 4 (D):\n${segDump(q.options?.['4'])}`,
      `ANSWER: ${q.answer} (${LETTERS[q.answer] || q.answer})`,
      q.explanationSegments?.length ? `EXPLANATION:\n${segDump(q.explanationSegments)}` : '',
      q.noteSegments?.length ? `NOTE:\n${segDump(q.noteSegments)}` : ''
    ].filter(Boolean).join('\n\n');
  }

  function renderVizQuestions(data) {
    const items = data.items || [];
    const renderOpts = { showRawLatex: state.viz.showRawLatex };

    if (!items.length) {
      $('#vizQuestionsList').innerHTML = '<div class="empty-state">No questions match the selected filters.</div>';
      $('#vizPagination').innerHTML = '';
      return;
    }

    $('#vizQuestionsList').innerHTML = items.map((q, i) => `
      <article class="viz-q-card">
        <div class="viz-q-head">
          <div class="card-head-left">
            <span class="meta-pill mcq">${escapeHtml(q.mcqId)}</span>
            <span class="meta-pill">${escapeHtml(q.subject)} · ${escapeHtml(q.className)} · Ch.${q.chapterNumber} · Q.${q.questionNumber}</span>
            ${q.hasAnyEq ? `<span class="ctype-badge eq">LaTeX (${q.eqCount})</span>` : ''}
            ${q.hasAnyTable ? `<span class="ctype-badge table">Table (${q.tableCount})</span>` : ''}
            ${q.hasAnyImg ? `<span class="ctype-badge img">Image (${q.imgCount})</span>` : ''}
            ${q.hasNote ? `<span class="ctype-badge note">Note</span>` : ''}
            ${q.isArchived ? '<span class="meta-pill warn">Archived</span>' : ''}
            ${q.isDelete ? '<span class="meta-pill danger">Deleted</span>' : ''}
            ${(q.yearTags || []).length ? `<span class="meta-pill">${escapeHtml(q.yearTags.join(', '))}</span>` : ''}
          </div>
          <span class="status-badge exact">Answer: ${q.answer} (${LETTERS[q.answer] || q.answer})</span>
        </div>

        <div class="viz-q-body">
          <div class="section-kicker">Question</div>
          <div>${renderSegments(q.questionSegments, renderOpts)}</div>
        </div>

        <div class="section-kicker">Options</div>
        <div class="search-opts-grid">
          ${['1', '2', '3', '4'].map(k => {
            const isCorrect = String(q.answer) === k;
            return `
              <div class="search-opt ${isCorrect ? 'correct' : ''}">
                <strong>(${LETTERS[k]} / Option ${k})</strong>${isCorrect ? '<span class="correct-opt-tag">✓ Correct Answer</span>' : ''}
                <div style="margin-top:4px;">${renderSegments(q.options?.[k], renderOpts)}</div>
              </div>
            `;
          }).join('')}
        </div>

        <div class="viz-answer-bar">
          <span class="viz-answer-pill">✓ Correct Answer</span>
          <strong>Option ${escapeHtml(q.answer)} (${LETTERS[q.answer] || q.answer})</strong>
          <span style="color:#047857;">—</span>
          <span>${renderSegments(q.options?.[q.answer], renderOpts)}</span>
        </div>

        ${q.explanationSegments?.length ? `
          <div id="viz-exp-${i}" class="viz-exp-box explanation-box ${state.viz.expandAllExp ? '' : 'hidden'}">
            <span class="viz-exp-pill">Explanation</span>
            <div>${renderSegments(q.explanationSegments, renderOpts)}</div>
          </div>
        ` : `<div class="viz-exp-empty"><strong>Explanation:</strong> Not provided in JSON for this question.</div>`}

        ${q.noteSegments?.length ? `
          <div class="viz-note-box"><strong>Editorial Note:</strong> ${renderSegments(q.noteSegments, renderOpts)}</div>
        ` : ''}

        <div id="viz-ai-${escapeHtml(q.mcqId)}" class="hidden"></div>
        <div id="viz-raw-${i}" class="viz-raw-drawer hidden">${escapeHtml(extractRawBlock(q))}</div>

        <div class="viz-q-foot">
          <div class="btn-row">
            ${q.explanationSegments?.length ? `<button type="button" class="btn btn-ghost btn-xs" data-viz-toggle-exp="${i}">Explanation</button>` : ''}
            <button type="button" class="btn btn-ghost btn-xs" data-viz-toggle-raw="${i}">&lt;/&gt; Raw LaTeX / Source</button>
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-purple-soft btn-xs" data-ai-verify-mcq="${escapeHtml(q.mcqId)}" data-ai-target="viz-ai-${escapeHtml(q.mcqId)}">✦ AI Verify</button>
            <button type="button" class="btn btn-danger-soft btn-xs" data-viz-flag="${i}">Flag Issue</button>
          </div>
        </div>
      </article>
    `).join('');

    // Pagination
    if (data.totalPages <= 1) {
      $('#vizPagination').innerHTML = '';
    } else {
      $('#vizPagination').innerHTML = `
        <button type="button" class="btn btn-secondary btn-sm" data-viz-page="1" ${data.page <= 1 ? 'disabled' : ''}>« First</button>
        <button type="button" class="btn btn-secondary btn-sm" data-viz-page="${data.page - 1}" ${data.page <= 1 ? 'disabled' : ''}>‹ Prev</button>
        <span class="page-info">Page ${data.page} of ${data.totalPages} (${data.total.toLocaleString()} questions)</span>
        <button type="button" class="btn btn-secondary btn-sm" data-viz-page="${data.page + 1}" ${data.page >= data.totalPages ? 'disabled' : ''}>Next ›</button>
        <button type="button" class="btn btn-secondary btn-sm" data-viz-page="${data.totalPages}" ${data.page >= data.totalPages ? 'disabled' : ''}>Last »</button>
      `;
    }
  }

  // ---------------------------------------------------------------------------
  // Event Wiring
  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // Collection Audit Controller (Stage 1 Instant + Stage 2 Batch AI)
  // ---------------------------------------------------------------------------
  const auditState = {
    data: null,
    category: 'all',
    search: '',
    hideResolved: false,
    aiCursor: 0,
    aiChapterKey: ''
  };

  function getAuditSourceLabel(it) {
    return `Audit Resolved: ${it.category} (${it.field})`;
  }

  function findResolvedEntry(it) {
    const label = getAuditSourceLabel(it);
    return state.corrections.find(c => c.status === 'resolved' && c.mcqId === it.mcqId && c.sourceLabel === label) || null;
  }

  async function runFullAudit() {
    const subj = $('#auditSubject').value;
    const includeArchived = $('#auditArchived').checked ? 'true' : 'false';
    $('#auditTableWrap').innerHTML = '<div class="empty-state">Scanning all questions for answer conflicts, duplicate options, typos, LaTeX &amp; image issues...</div>';
    try {
      const params = new URLSearchParams({ subject: subj, includeArchived });
      const data = await fetch(`/api/full-audit?${params}`).then(r => r.json());
      auditState.data = data;
      renderAuditDashboard();
      showToast(`Audit complete: ${data.totalIssues} issue(s) across ${data.counts.totalScanned.toLocaleString()} questions.`, 'success');
    } catch (err) {
      $('#auditTableWrap').innerHTML = `<div class="empty-state">Audit failed: ${escapeHtml(err.message)}</div>`;
    }
  }

  function getFilteredAuditIssues() {
    if (!auditState.data) return [];
    const q = auditState.search.trim().toLowerCase();
    return (auditState.data.issues || []).filter(it => {
      if (auditState.hideResolved && findResolvedEntry(it)) return false;
      if (auditState.category !== 'all' && it.category !== auditState.category) return false;
      if (q) {
        const hay = `${it.mcqId} ${it.subject} ${it.topicName} ${it.field} ${it.detail} ${it.preview}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderAuditDashboard() {
    if (!auditState.data) return;
    const c = auditState.data.counts;
    const allIssues = auditState.data.issues || [];
    const resolvedByCat = {};
    let resolvedTotal = 0;
    for (const it of allIssues) {
      if (findResolvedEntry(it)) {
        resolvedTotal++;
        resolvedByCat[it.category] = (resolvedByCat[it.category] || 0) + 1;
      }
    }
    const kpiSub = (cat, total) => {
      const r = resolvedByCat[cat] || 0;
      return `<div class="kpi-sub ${r > 0 ? 'has-resolved' : ''}">${r > 0 ? `✓ ${r} / ${total} resolved` : '0 resolved'}</div>`;
    };
    $('#auditKpiGrid').innerHTML = `
      <div class="kpi-card indigo"><div class="kpi-label">Scanned</div><div class="kpi-val">${c.totalScanned.toLocaleString()}</div><div class="kpi-sub">${resolvedTotal} total resolved</div></div>
      <div class="kpi-card red"><div class="kpi-label">Answer ↔ Exp Conflicts</div><div class="kpi-val">${c.expAnswerConflict}</div>${kpiSub('exp_answer_conflict', c.expAnswerConflict)}</div>
      <div class="kpi-card amber"><div class="kpi-label">Exp ↔ Option Mismatch</div><div class="kpi-val">${c.expOptionMismatch || 0}</div>${kpiSub('exp_option_mismatch', c.expOptionMismatch || 0)}</div>
      <div class="kpi-card amber"><div class="kpi-label">Unrelated Exp</div><div class="kpi-val">${c.expUnrelated || 0}</div>${kpiSub('exp_unrelated', c.expUnrelated || 0)}</div>
      <div class="kpi-card"><div class="kpi-label">Missing Exp</div><div class="kpi-val">${c.missingExplanation || 0}</div>${kpiSub('missing_explanation', c.missingExplanation || 0)}</div>
      <div class="kpi-card red"><div class="kpi-label">Duplicate Options</div><div class="kpi-val">${c.duplicateOptions}</div>${kpiSub('duplicate_options', c.duplicateOptions)}</div>
      <div class="kpi-card amber"><div class="kpi-label">Spelling / Typos</div><div class="kpi-val">${c.spellingTypo}</div>${kpiSub('spelling_typo', c.spellingTypo)}</div>
      <div class="kpi-card amber"><div class="kpi-label">Broken LaTeX</div><div class="kpi-val">${c.latexIssue}</div>${kpiSub('latex_issue', c.latexIssue)}</div>
      <div class="kpi-card purple"><div class="kpi-label">Image URL Issues</div><div class="kpi-val">${c.imageUrlIssue}</div>${kpiSub('image_url_issue', c.imageUrlIssue)}</div>
      <div class="kpi-card"><div class="kpi-label">Duplicate MCQ IDs</div><div class="kpi-val">${c.duplicateMcqId}</div>${kpiSub('duplicate_mcq', c.duplicateMcqId)}</div>
    `;

    const list = getFilteredAuditIssues();
    $('#auditMeta').textContent = `Showing ${Math.min(list.length, 250)} of ${list.length} issue(s) (${resolvedTotal} resolved). Click "Inspect" to view the full rendered question, or "Resolve" to mark fixed.`;

    if (!list.length) {
      $('#auditTableWrap').innerHTML = '<div class="empty-state">No issues match this filter!</div>';
      return;
    }

    $('#auditTableWrap').innerHTML = `
      <table class="data-table">
        <thead>
          <tr>
            <th>Severity</th>
            <th>Category</th>
            <th>MCQ ID</th>
            <th>Location</th>
            <th>Field</th>
            <th>Finding</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          ${list.slice(0, 250).map((it, idx) => {
            const isResolved = Boolean(findResolvedEntry(it));
            return `
            <tr class="${isResolved ? 'audit-row-resolved' : ''}">
              <td><span class="sev-pill ${isResolved ? 'resolved' : escapeHtml(it.severity)}">${isResolved ? 'resolved' : escapeHtml(it.severity)}</span></td>
              <td><strong>${escapeHtml(it.label)}</strong></td>
              <td class="mono"><strong>${escapeHtml(it.mcqId)}</strong></td>
              <td>${escapeHtml(it.subject)} Ch.${it.chapterNumber} Q.${it.questionNumber}<div class="muted" style="font-size:11px;">${escapeHtml(it.topicName)}</div></td>
              <td>${escapeHtml(it.field)}</td>
              <td style="max-width:360px;">${escapeHtml(it.detail)}</td>
              <td>
                <div class="btn-row">
                  <button type="button" class="btn btn-secondary btn-xs" data-audit-inspect="${escapeHtml(it.mcqId)}">Inspect</button>
                  <button type="button" class="btn btn-purple-soft btn-xs" data-audit-ai="${escapeHtml(it.mcqId)}">✦ AI Verify</button>
                  <button type="button" class="btn ${isResolved ? 'btn-resolved-active' : 'btn-success-soft'} btn-xs" data-audit-resolve="${idx}" title="${isResolved ? 'Click to mark unresolved' : 'Mark this issue as resolved'}">${isResolved ? '✓ Resolved' : 'Resolve'}</button>
                  <button type="button" class="btn btn-danger-soft btn-xs" data-audit-flag="${idx}">Flag</button>
                </div>
              </td>
            </tr>
          `;
          }).join('')}
        </tbody>
      </table>
    `;
  }

  async function inspectQuestionModal(mcqId) {
    try {
      const data = await fetch(`/api/question/${encodeURIComponent(mcqId)}`).then(r => r.json());
      const q = data.question;
      if (!q) throw new Error('Not found');
      $('#inspectModalTitle').textContent = `${q.mcqId} — ${q.subject} Class ${q.className} · Ch.${q.chapterNumber} Q.${q.questionNumber} (${q.topicName})`;
      $('#inspectModalBody').innerHTML = `
        <div class="viz-q-body">
          <div class="section-kicker">Question</div>
          <div>${renderSegments(q.questionSegments)}</div>
        </div>
        <div class="section-kicker">Options</div>
        <div class="search-opts-grid">
          ${['1', '2', '3', '4'].map(k => {
            const isCorrect = String(q.answer) === k;
            return `<div class="search-opt ${isCorrect ? 'correct' : ''}">
              <strong>(${LETTERS[k]} / Option ${k})</strong>${isCorrect ? '<span class="correct-opt-tag">✓ Correct Answer</span>' : ''}
              <div style="margin-top:4px;">${renderSegments(q.options?.[k])}</div>
            </div>`;
          }).join('')}
        </div>
        <div class="viz-answer-bar">
          <span class="viz-answer-pill">✓ Correct Answer</span>
          <strong>Option ${escapeHtml(q.answer)} (${LETTERS[q.answer] || q.answer})</strong>
          <span style="color:#047857;">—</span>
          <span>${renderSegments(q.options?.[q.answer])}</span>
        </div>
        ${q.explanationSegments?.length ? `
          <div class="viz-exp-box">
            <span class="viz-exp-pill">Explanation</span>
            <div>${renderSegments(q.explanationSegments)}</div>
          </div>
        ` : `<div class="viz-exp-empty"><strong>Explanation:</strong> Not provided in JSON.</div>`}
        ${q.noteSegments?.length ? `<div class="viz-note-box"><strong>Editorial Note:</strong> ${renderSegments(q.noteSegments)}</div>` : ''}
        <div style="margin-top:12px; display:flex; justify-content:flex-end;">
          <button type="button" class="btn btn-purple-soft btn-sm" data-ai-verify-mcq="${escapeHtml(q.mcqId)}" data-ai-target="inspect-ai-box">✦ AI Verify Question, Option &amp; Explanation</button>
        </div>
        <div id="inspect-ai-box" class="hidden" style="margin-top:10px;"></div>
      `;
      openModal('inspectModal');
    } catch (err) {
      showToast(`Could not inspect ${mcqId}: ${err.message}`, 'error');
    }
  }

  async function runSingleAiVerify(mcqId, targetId) {
    if (!state.geminiKey && !state.aiEnvConfigured) {
      openModal('aiSettingsModal');
      showToast('Add a Gemini API key in AI Settings first.', 'info');
      return;
    }
    const box = document.getElementById(targetId);
    if (!box) return;
    box.classList.remove('hidden');
    box.innerHTML = `<div class="ai-review-box" style="margin:8px 0 0;"><h4>✦ Gemini AI (${escapeHtml(state.geminiModel)}) is verifying ${escapeHtml(mcqId)}...</h4></div>`;
    try {
      const resp = await fetch('/api/ai-batch-audit', {
        method: 'POST',
        headers: aiHeaders(),
        body: JSON.stringify({ mcqIds: [mcqId], model: state.geminiModel })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'AI verification failed');
      const issues = data.issues || [];
      if (!issues.length) {
        box.innerHTML = `<div class="ai-review-box" style="margin:8px 0 0; background:var(--success-soft); border-color:var(--success-border);"><h4 style="color:var(--success);">✓ AI Verified (${escapeHtml(mcqId)})</h4><div>Question, marked option, and explanation look scientifically accurate and consistent.</div></div>`;
        return;
      }
      box.innerHTML = `
        <div class="ai-review-box" style="margin:8px 0 0;">
          <h4>✦ AI Found ${issues.length} Issue(s) in ${escapeHtml(mcqId)}</h4>
          <ul class="ai-issue-list">
            ${issues.map(it => `
              <li style="margin-bottom:6px;">
                <span class="sev-pill ${escapeHtml(it.severity || 'warning')}">${escapeHtml(it.severity || 'warning')}</span>
                <strong>${escapeHtml(it.category)}</strong> [${escapeHtml(it.field)}]: ${escapeHtml(it.problem)}
                ${it.suggestedAnswer ? `<br><strong>Suggested Answer:</strong> Option ${escapeHtml(it.suggestedAnswer)} (${LETTERS[it.suggestedAnswer] || it.suggestedAnswer})` : ''}
                ${it.suggestion ? `<br><span class="muted">Fix: ${escapeHtml(it.suggestion)}</span>` : ''}
              </li>
            `).join('')}
          </ul>
        </div>
      `;
    } catch (err) {
      box.innerHTML = `<div class="ai-review-box" style="margin:8px 0 0;"><h4 style="color:var(--danger);">AI Verification Error</h4><div>${escapeHtml(err.message)}</div></div>`;
    }
  }

  function exportAuditCsv() {
    const list = getFilteredAuditIssues();
    if (!list.length) { showToast('Run the audit first.', 'info'); return; }
    const headers = ['severity', 'label', 'mcqId', 'subject', 'className', 'chapterNumber', 'questionNumber', 'topicName', 'field', 'jsonAnswer', 'suggestedAnswer', 'detail', 'suggestion'];
    const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [headers.join(',')];
    for (const it of list) rows.push(headers.map(h => esc(it[h])).join(','));
    const blob = new Blob([rows.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'bookverify-full-audit.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async function runAiBatchAudit() {
    if (!state.geminiKey && !state.aiEnvConfigured) {
      openModal('aiSettingsModal');
      showToast('Add a Gemini API key in AI Settings first.', 'info');
      return;
    }
    const sel = $('#aiAuditChapter');
    const opt = sel.selectedOptions[0];
    if (!opt || !sel.value) {
      showToast('Pick a chapter to run AI proofreading on.', 'error');
      return;
    }
    const subject = opt.dataset.subject || '';
    const chapter = sel.value;
    const chKey = `${subject}:${chapter}`;
    if (auditState.aiChapterKey !== chKey) {
      auditState.aiChapterKey = chKey;
      auditState.aiCursor = 0;
    }

    const out = $('#aiBatchOutput');
    out.classList.remove('hidden');
    out.innerHTML = `<div class="ai-review-box" style="margin:0;"><h4>Fetching next 10 questions from ${escapeHtml(subject)} Ch.${escapeHtml(chapter)}...</h4></div>`;

    try {
      const browse = await fetch(`/api/browse?subject=${encodeURIComponent(subject)}&chapter=${encodeURIComponent(chapter)}&page=${Math.floor(auditState.aiCursor / 10) + 1}&limit=10`).then(r => r.json());
      const ids = (browse.items || []).map(x => x.mcqId);
      if (!ids.length) {
        out.innerHTML = `<div class="ai-review-box" style="margin:0;"><h4>Reached end of chapter!</h4><div>Resetting cursor to start.</div></div>`;
        auditState.aiCursor = 0;
        return;
      }

      out.innerHTML = `<div class="ai-review-box" style="margin:0;"><h4>Gemini AI proofreading Qs ${auditState.aiCursor + 1}–${auditState.aiCursor + ids.length} (${escapeHtml(ids.join(', '))})...</h4></div>`;
      const resp = await fetch('/api/ai-batch-audit', {
        method: 'POST',
        headers: aiHeaders(),
        body: JSON.stringify({ mcqIds: ids, model: state.geminiModel })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'AI batch audit failed');

      auditState.aiCursor += ids.length;
      const issues = data.issues || [];
      out.innerHTML = `
        <div class="ai-review-box" style="margin:0;">
          <h4>AI Proofread Result: Checked ${data.checked} Qs · Found ${issues.length} Issue(s) (Next batch starts at #${auditState.aiCursor + 1})</h4>
          ${!issues.length
            ? '<div style="color:var(--success);font-weight:600;">All 10 questions look clean scientifically and grammatically!</div>'
            : `<ul class="ai-issue-list">${issues.map(it => `
              <li>
                <span class="sev-pill ${escapeHtml(it.severity || 'warning')}">${escapeHtml(it.severity || 'warning')}</span>
                <strong class="mono">${escapeHtml(it.mcqId)}</strong> · <strong>${escapeHtml(it.category)}</strong> (${escapeHtml(it.field)}):
                ${escapeHtml(it.problem)} ${it.suggestion ? `<em>→ ${escapeHtml(it.suggestion)}</em>` : ''}
                <button type="button" class="btn btn-secondary btn-xs" style="margin-left:6px;" data-audit-inspect="${escapeHtml(it.mcqId)}">Inspect</button>
              </li>
            `).join('')}</ul>`}
        </div>
      `;
    } catch (err) {
      out.innerHTML = `<div class="ai-review-box" style="margin:0;"><h4 style="color:var(--danger);">AI Batch Error</h4><div>${escapeHtml(err.message)}</div></div>`;
    }
  }

  // Tabs
  $$('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      $$('.nav-tab').forEach(b => {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-selected', b === btn ? 'true' : 'false');
      });
      $$('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${target}`));
      if (target === 'visualize') ensureOverviewLoaded();
      if (target === 'audit' && !auditState.data) runFullAudit();
      if (target === 'search' && !$('#searchResults').innerHTML) runSearch();
      if (target === 'corrections') renderCorrectionsLog();
    });
  });

  // Collection Audit event listeners
  $('#runFullAuditBtn').addEventListener('click', runFullAudit);
  $('#auditSubject').addEventListener('change', runFullAudit);
  $('#auditArchived').addEventListener('change', runFullAudit);
  $('#auditHideResolved').addEventListener('change', e => {
    auditState.hideResolved = e.target.checked;
    renderAuditDashboard();
  });
  $('#auditSearch').addEventListener('input', e => {
    auditState.search = e.target.value;
    renderAuditDashboard();
  });
  $('#auditExportCsvBtn').addEventListener('click', exportAuditCsv);
  $('#runAiBatchBtn').addEventListener('click', runAiBatchAudit);
  $('#auditCategoryChips').addEventListener('click', e => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    auditState.category = chip.dataset.acat;
    $$('#auditCategoryChips .chip').forEach(c => c.classList.toggle('active', c === chip));
    renderAuditDashboard();
  });
  $('#tab-audit').addEventListener('click', async e => {
    const insp = e.target.closest('[data-audit-inspect]');
    if (insp) {
      inspectQuestionModal(insp.dataset.auditInspect);
      return;
    }
    const auditAi = e.target.closest('[data-audit-ai]');
    if (auditAi) {
      await inspectQuestionModal(auditAi.dataset.auditAi);
      runSingleAiVerify(auditAi.dataset.auditAi, 'inspect-ai-box');
      return;
    }
    const resBtn = e.target.closest('[data-audit-resolve]');
    if (resBtn) {
      const it = getFilteredAuditIssues()[Number(resBtn.dataset.auditResolve)];
      if (!it) return;
      try {
        const existing = findResolvedEntry(it);
        if (existing) {
          await fetch(`/api/corrections/${encodeURIComponent(existing.id)}`, { method: 'DELETE' }).catch(() => {});
          state.corrections = state.corrections.filter(c => c.id !== existing.id);
          saveLocalCorrections(state.corrections);
          $('#correctionsBadge').textContent = state.corrections.length;
          renderCorrectionsLog();
          renderAuditDashboard();
          showToast(`Marked ${it.mcqId} as unresolved.`, 'info');
        } else {
          await saveCorrectionEntry({
            mcqId: it.mcqId,
            subject: it.subject,
            chapterNumber: it.chapterNumber,
            questionNumber: it.questionNumber,
            topicName: it.topicName,
            status: 'resolved',
            issueTypes: [it.label],
            jsonAnswer: it.jsonAnswer || '',
            suggestedAnswer: it.suggestedAnswer || '',
            note: `Resolved: ${it.detail}`,
            sourceLabel: getAuditSourceLabel(it)
          });
          renderAuditDashboard();
          showToast(`Marked ${it.mcqId} (${it.label}) as resolved.`, 'success');
        }
      } catch (err) {
        showToast(`Could not update resolved status: ${err.message}`, 'error');
      }
      return;
    }
    const fl = e.target.closest('[data-audit-flag]');
    if (fl) {
      const it = getFilteredAuditIssues()[Number(fl.dataset.auditFlag)];
      if (!it) return;
      state.activeFlagTarget = {
        match: {
          mcqId: it.mcqId,
          subject: it.subject,
          chapterNumber: it.chapterNumber,
          questionNumber: it.questionNumber,
          topicName: it.topicName,
          answer: it.jsonAnswer,
          questionPlain: it.preview
        },
        input: { questionNumber: it.questionNumber, questionText: '', detectedAnswer: it.suggestedAnswer || '', sourceLabel: 'Collection Audit' },
        comparison: { issueTags: [], spellingDiffs: [], jsonTypoAlerts: [], answerCheck: {} }
      };
      $('#flagRefSummary').innerHTML = `<strong>${escapeHtml(it.mcqId)}</strong> · ${escapeHtml(it.subject)} Ch.${it.chapterNumber} Q.${it.questionNumber} (JSON Answer: <strong>Option ${it.jsonAnswer} / ${LETTERS[it.jsonAnswer] || it.jsonAnswer}</strong>)`;
      $$('#flagIssueTags input[type="checkbox"]').forEach(cb => {
        cb.checked =
          (it.category === 'spelling_typo' && cb.value === 'Spelling Mistake') ||
          ((it.category === 'exp_answer_conflict' || it.category === 'exp_option_mismatch') && cb.value === 'Wrong Answer') ||
          (it.category === 'duplicate_options' && cb.value === 'Wrong Option') ||
          (it.category === 'latex_issue' && cb.value === 'Formatting / LaTeX');
      });
      $('#flagSuggestedAnswer').value = it.suggestedAnswer || '';
      $('#flagNote').value = `${it.label} [${it.field}]: ${it.detail}\nSuggested: ${it.suggestion || ''}`;
      openModal('flagModal');
    }
  });

  // Visualizer interactions
  $('#tab-visualize').addEventListener('click', e => {
    const subjBtn = e.target.closest('[data-viz-subject]');
    if (subjBtn) {
      const subj = subjBtn.dataset.vizSubject;
      if (state.viz.subject === subj && !state.viz.topic && state.viz.mode === 'grid') {
        state.viz.subject = '';
      } else {
        state.viz.subject = subj;
        state.viz.topic = '';
        state.viz.chapter = '';
        state.viz.page = 1;
      }
      renderVizHero();
      renderVizTree();
      renderVizMain();
      return;
    }

    const openSubj = e.target.closest('[data-viz-open-subj]');
    if (openSubj) {
      state.viz.subject = openSubj.dataset.vizOpenSubj;
      state.viz.topic = '';
      state.viz.chapter = '';
      state.viz.page = 1;
      state.viz.mode = 'questions';
      renderVizHero();
      renderVizTree();
      renderVizMain();
      return;
    }

    const topicEl = e.target.closest('[data-viz-topic]');
    if (topicEl) {
      state.viz.subject = topicEl.dataset.vizTopicSubject;
      state.viz.topic = topicEl.dataset.vizTopic;
      state.viz.chapter = topicEl.dataset.vizTopicChapter;
      state.viz.className = topicEl.dataset.vizTopicClass || '';
      $('#vizClassFilter').value = state.viz.className;
      state.viz.page = 1;
      state.viz.mode = 'questions';
      renderVizHero();
      renderVizTree();
      renderVizMain();
      $('#vizQuestionsWrap').scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }

    const chip = e.target.closest('#vizContentChips .chip');
    if (chip) {
      state.viz.contentType = chip.dataset.ctype;
      state.viz.page = 1;
      $$('#vizContentChips .chip').forEach(c => c.classList.toggle('active', c === chip));
      loadVizQuestions();
      return;
    }

    const pageBtn = e.target.closest('[data-viz-page]');
    if (pageBtn && !pageBtn.disabled) {
      state.viz.page = Number(pageBtn.dataset.vizPage);
      loadVizQuestions();
      $('#vizQuestionsWrap').scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }

    const expBtn = e.target.closest('[data-viz-toggle-exp]');
    if (expBtn) {
      $(`#viz-exp-${expBtn.dataset.vizToggleExp}`).classList.toggle('hidden');
      return;
    }

    const rawBtn = e.target.closest('[data-viz-toggle-raw]');
    if (rawBtn) {
      $(`#viz-raw-${rawBtn.dataset.vizToggleRaw}`).classList.toggle('hidden');
      return;
    }

    const flagBtn = e.target.closest('[data-viz-flag]');
    if (flagBtn) {
      const q = state.viz.lastItems[Number(flagBtn.dataset.vizFlag)];
      if (!q) return;
      state.activeFlagTarget = {
        match: q,
        input: { questionNumber: q.questionNumber, questionText: q.questionPlain, detectedAnswer: '', sourceLabel: 'Collection Visualizer' },
        comparison: { issueTags: [], spellingDiffs: [], jsonTypoAlerts: [], answerCheck: {} }
      };
      $('#flagRefSummary').innerHTML = `<strong>${escapeHtml(q.mcqId)}</strong> · ${escapeHtml(q.subject)} Ch.${q.chapterNumber} Q.${q.questionNumber} (JSON Answer: <strong>Option ${q.answer} / ${LETTERS[q.answer]}</strong>)`;
      $$('#flagIssueTags input[type="checkbox"]').forEach(cb => { cb.checked = false; });
      $('#flagSuggestedAnswer').value = '';
      $('#flagNote').value = '';
      openModal('flagModal');
    }
  });

  $('#vizResetOverviewBtn').addEventListener('click', () => {
    state.viz.subject = '';
    state.viz.topic = '';
    state.viz.chapter = '';
    state.viz.mode = 'grid';
    renderVizHero();
    renderVizTree();
    renderVizMain();
  });

  $('#vizBackToGridBtn').addEventListener('click', () => {
    state.viz.mode = 'grid';
    state.viz.topic = '';
    state.viz.chapter = '';
    renderVizTree();
    renderVizMain();
  });

  $('#vizClassFilter').addEventListener('change', e => {
    state.viz.className = e.target.value;
    state.viz.page = 1;
    renderVizTree();
    renderVizMain();
  });

  $('#vizTopicSearch').addEventListener('input', e => {
    state.viz.topicSearch = e.target.value;
    renderVizTree();
    if (state.viz.mode === 'grid') renderVizOverviewGrid();
  });

  let vizSearchTimer = null;
  $('#vizInTopicSearch').addEventListener('input', e => {
    clearTimeout(vizSearchTimer);
    vizSearchTimer = setTimeout(() => {
      state.viz.q = e.target.value.trim();
      state.viz.page = 1;
      loadVizQuestions();
    }, 250);
  });

  $('#vizStatusFilter').addEventListener('change', e => {
    state.viz.status = e.target.value;
    state.viz.page = 1;
    loadVizQuestions();
  });

  $('#vizSort').addEventListener('change', e => {
    state.viz.sort = e.target.value;
    state.viz.page = 1;
    loadVizQuestions();
  });

  $('#vizShowRawLatex').addEventListener('change', e => {
    state.viz.showRawLatex = e.target.checked;
    if (state.viz.mode === 'questions') loadVizQuestions();
  });

  $('#vizExpandAllExp').addEventListener('change', e => {
    state.viz.expandAllExp = e.target.checked;
    if (state.viz.mode === 'questions') {
      $$('#vizQuestionsList .explanation-box').forEach(el => el.classList.toggle('hidden', !state.viz.expandAllExp));
    }
  });

  // Subject -> Chapter cascading filter
  $('#searchSubject').addEventListener('change', e => populateChapterSelect('#searchChapter', e.target.value));

  // Global image zoom lightbox & single-question AI Verify
  document.addEventListener('click', e => {
    const aiBtn = e.target.closest('[data-ai-verify-mcq]');
    if (aiBtn) {
      runSingleAiVerify(aiBtn.dataset.aiVerifyMcq, aiBtn.dataset.aiTarget);
      return;
    }
    const zoomEl = e.target.closest('[data-zoom-src]');
    if (zoomEl) {
      $('#imageModalImg').src = zoomEl.dataset.zoomSrc;
      $('#imageModalTitle').textContent = zoomEl.dataset.zoomTitle || 'Preview';
      openModal('imageModal');
      return;
    }
    const closeEl = e.target.closest('[data-close]');
    if (closeEl) closeModal(closeEl.dataset.close);
  });

  // Save flag modal
  $('#saveFlagBtn').addEventListener('click', async () => {
    const res = state.activeFlagTarget;
    if (!res) return;
    const issueTypes = $$('#flagIssueTags input:checked').map(c => c.value);
    await saveCorrectionEntry({
      mcqId: res.match?.mcqId || '',
      subject: res.match?.subject || '',
      chapterNumber: res.match?.chapterNumber ?? '',
      questionNumber: res.match?.questionNumber ?? res.input.questionNumber,
      topicName: res.match?.topicName || '',
      status: 'flagged',
      issueTypes,
      jsonAnswer: res.match?.answer || '',
      suggestedAnswer: $('#flagSuggestedAnswer').value,
      note: $('#flagNote').value.trim(),
      bookSnippet: res.input.questionText.slice(0, 200),
      jsonSnippet: res.match?.questionPlain?.slice(0, 200) || '',
      sourceLabel: res.input.sourceLabel || ''
    });
    closeModal('flagModal');
    showToast('Correction saved to corrections.json.', 'success');
  });

  // Delete correction entry
  $('#correctionsList').addEventListener('click', async e => {
    const del = e.target.closest('[data-delete-corr]');
    if (!del) return;
    const id = del.dataset.deleteCorr;
    await fetch(`/api/corrections/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
    state.corrections = state.corrections.filter(c => c.id !== id);
    saveLocalCorrections(state.corrections);
    $('#correctionsBadge').textContent = state.corrections.length;
    renderCorrectionsLog();
    if (auditState.data) renderAuditDashboard();
    showToast('Removed entry from log.', 'info');
  });

  // AI Settings Modal
  $('#openAiSettingsBtn').addEventListener('click', () => openModal('aiSettingsModal'));
  $('#saveAiKeyBtn').addEventListener('click', () => {
    state.geminiKey = $('#geminiKeyInput').value.trim();
    state.geminiModel = $('#geminiModelInput').value;
    localStorage.setItem('bv_gemini_key', state.geminiKey);
    localStorage.setItem('bv_gemini_model', state.geminiModel);
    updateAiIndicator();
    closeModal('aiSettingsModal');
    showToast('AI settings saved.', 'success');
  });
  $('#clearAiKeyBtn').addEventListener('click', () => {
    state.geminiKey = '';
    $('#geminiKeyInput').value = '';
    localStorage.removeItem('bv_gemini_key');
    updateAiIndicator();
    showToast('Cleared browser API key.', 'info');
  });

  // Search Tab
  $('#searchBtn').addEventListener('click', runSearch);
  $('#searchQuery').addEventListener('keydown', e => { if (e.key === 'Enter') runSearch(); });
  $('#searchSubject').addEventListener('change', runSearch);
  $('#searchChapter').addEventListener('change', runSearch);
  $('#searchArchived').addEventListener('change', runSearch);
  $('#runSpellAuditBtn').addEventListener('click', runSpellAudit);

  // Init
  loadInitialData();
})();
