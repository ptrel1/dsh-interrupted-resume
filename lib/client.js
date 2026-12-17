/**
 * dsh-interrupted-resume — browser half（只读续跑统计 / 巡检）.
 *
 * 设置页独立 section「续跑统计」+ 右侧栏「续跑统计」tab：
 *   展示官方 dsh-session-auto-resume 的续跑状态/历史统计、日志识别到的官方续跑消息数，
 *   以及仍处于中断状态的待处理会话（只读巡检，不会自动续跑）。
 *
 * ⚠️ 纯只读：不提供任何配置写操作，也不触发续跑。
 * 数据来源：GET /api/interrupted-resume/status（host 半注册的只读端点）。
 */

(function () {
  'use strict';

  window.__ModuleLoader__.load({
    id: 'dsh-interrupted-resume',
    factory: function (require) {
      var module = { exports: {} };
      var exports = module.exports;
      Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

      var React = require('react');
      var h = React.createElement;
      var useState = React.useState;
      var useEffect = React.useEffect;

      var API_BASE = '/api/interrupted-resume';
      var CSS_ID = 'dsh-interrupted-resume-status-styles';
      var NS = 'interrupted-resume';

      // ---- 样式（只用宿主令牌，不设页面级背景）----
      var CSS_TEXT = [
        '.ir-card { display: flex; flex-direction: column; gap: 16px; }',
        '.ir-row { display: flex; align-items: center; gap: 10px; }',
        '.ir-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }',
        '.ir-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }',
        '.ir-stat { padding: 12px 14px; border-radius: 10px; background: var(--dsw-alias-fill-secondary, rgba(127,127,127,.08)); }',
        '.ir-stat-label { font-size: 12px; opacity: .65; margin-bottom: 4px; }',
        '.ir-stat-value { font-size: 20px; font-weight: 600; font-variant-numeric: tabular-nums; }',
        '.ir-muted { font-size: 12px; opacity: .7; margin: 0; }',
        '.ir-sec-title { font-size: 13px; font-weight: 600; margin: 14px 0 6px; }',
        '.ir-log { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 1.6; white-space: pre-wrap; }',
        '.ir-table { width: 100%; border-collapse: collapse; font-size: 13px; }',
        '.ir-table th, .ir-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--dsw-alias-border-subtle, rgba(127,127,127,.15)); }',
        '.ir-tab { display: flex; flex-direction: column; gap: 12px; padding: 12px 14px; font-size: 13px; }',
        '.ir-tab-head { display: flex; align-items: center; gap: 8px; }',
        '.ir-tab-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }',
        '.ir-tab-btn { margin-left: auto; }',
        '.ir-tab-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }',
        '.ir-tab-stat { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px; border-radius: 10px; background: var(--dsw-alias-fill-secondary, rgba(127,127,127,.08)); }',
        '.ir-tab-label { font-size: 12px; opacity: .65; }',
        '.ir-tab-value { font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; }',
        '.ir-tab-muted { font-size: 12px; opacity: .65; margin: 0; }',
        '.ir-tab-list { display: flex; flex-direction: column; gap: 4px; font-size: 12px; }',
        '.ir-tab-list-row { display: flex; align-items: center; gap: 8px; }',
        '.ir-tab-log { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; line-height: 1.6; white-space: pre-wrap; word-break: break-all; }',
        '.ir-tab-err { color: var(--dsw-alias-error, #e5484d); font-size: 12px; }',
      ].join(String.fromCharCode(10));

      function injectStyles() {
        if (document.querySelector('style[data-plugin-css="' + CSS_ID + '"]')) return;
        var tag = document.createElement('style');
        tag.setAttribute('data-plugin-css', CSS_ID);
        tag.textContent = CSS_TEXT;
        document.head.appendChild(tag);
      }

      function fmtTime(t) {
        if (!t) return '—';
        try { return new Date(t).toLocaleString(); } catch (e) { return '—'; }
      }

      function fmtSize(bytes) {
        if (!bytes || typeof bytes !== 'number') return '—';
        if (bytes >= 1024 * 1024) return (Math.round(bytes / 1024 / 1024 * 10) / 10) + ' MB';
        return Math.max(1, Math.round(bytes / 1024)) + ' KB';
      }

      function shortId(id) {
        if (!id) return '—';
        return id.length > 14 ? id.slice(0, 8) + '…' + id.slice(-4) : id;
      }

      function officialState(off) {
        if (!off || !off.available) return { key: 'absent', color: 'var(--dsw-alias-label-tertiary, #888)' };
        if (!off.connected) return { key: 'disconnected', color: 'var(--dsw-alias-warning, #f5a623)' };
        return { key: 'connected', color: 'var(--dsw-alias-success, #30a46c)' };
      }

      function statusText(t, st) {
        return t('status' + (st.key.charAt(0).toUpperCase() + st.key.slice(1)));
      }

      function statusName(t, status) {
        if (!status) return '—';
        return t('st:' + status) === 'st:' + status ? status : t('st:' + status);
      }

      function stat(h, label, value) {
        return h('div', { className: 'ir-stat' },
          h('div', { className: 'ir-stat-label' }, label),
          h('div', { className: 'ir-stat-value' }, value));
      }

      function useStatus() {
        var s0 = useState(null); var data = s0[0], setData = s0[1];
        var s1 = useState(true); var loading = s1[0], setLoading = s1[1];
        var s2 = useState(null); var error = s2[0], setError = s2[1];
        function load() {
          fetch(API_BASE + '/status', { credentials: 'same-origin', cache: 'no-store' })
            .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
            .then(function (d) { setData(d); setLoading(false); setError(null); })
            .catch(function (e) { setLoading(false); setError(e && e.message ? e.message : String(e)); });
        }
        useEffect(function () { load(); }, []);
        return { data: data, loading: loading, error: error, load: load };
      }

      function StatusSection(props) {
        var t = (props && typeof props.t === 'function') ? props.t : function (k) { return k; };
        var st = useStatus();
        var data = st.data;
        if (st.loading) return h('div', { className: 'ir-card' }, t('loading'));
        if (st.error) {
          return h('div', { className: 'ir-card' },
            h('div', { className: 'ir-row' },
              h('span', { className: 'ir-dot', style: { background: 'var(--dsw-alias-error, #e5484d)' } }),
              h('span', null, t('loadFailed') + ': ' + st.error)),
            h('button', { type: 'button', onClick: st.load }, t('retry')));
        }
        var off = (data && data.official) || {};
        var logStats = (data && data.logStats) || { continuations: 0, sessions: [] };
        var pending = (data && data.pending) || { items: [], at: null };
        var pendingItems = pending.items || [];
        var ost = officialState(off);
        var totals = off.totals || { resumed: 0, failed: 0, items: 0, runs: 0 };
        var liveItems = off.items || [];
        var recentRuns = off.recentRuns || [];
        var recentItems = off.recentItems || [];

        return h('div', { className: 'ir-card' },
          h('div', { className: 'ir-row' },
            h('span', { className: 'ir-dot', style: { background: ost.color } }),
            h('strong', null, statusText(t, ost)),
            h('button', { type: 'button', onClick: st.load, style: { marginLeft: 'auto' } }, t('refresh'))),
          h('div', { className: 'ir-stat-label' }, t('description')),
          h('div', { className: 'ir-grid' },
            stat(h, t('statResumed'), String(totals.resumed)),
            stat(h, t('statFailed'), String(totals.failed)),
            stat(h, t('statRuns'), String(totals.runs)),
            stat(h, t('statLogSeen'), String(logStats.continuations || 0)),
            stat(h, t('statPending'), String(pendingItems.length)),
            stat(h, t('statLastScan'), fmtTime(pending.at))),

          h('div', null,
            h('div', { className: 'ir-sec-title' }, t('sectionCurrent')),
            !off.available
              ? h('p', { className: 'ir-muted' }, t('officialAbsentNote'))
              : h('div', null,
                  h('p', { className: 'ir-muted' }, off.previousRun === 'unsettled'
                    ? t('prevUnsettled') : off.previousRun === 'settled' ? t('prevSettled') : t('prevNone')),
                  liveItems.length === 0
                    ? h('p', { className: 'ir-muted' }, t('itemsEmpty'))
                    : h('table', { className: 'ir-table' },
                        h('thead', null, h('tr', null,
                          h('th', null, t('colSession')),
                          h('th', null, t('colStatus')),
                          h('th', null, t('colError')))),
                        h('tbody', null, liveItems.map(function (it) {
                          var detail = it.error || it.errorCode || '';
                          return h('tr', { key: it.sessionId },
                            h('td', { title: it.sessionId }, (it.title ? it.title + ' · ' : '') + shortId(it.sessionId)),
                            h('td', null, statusName(t, it.status)),
                            h('td', null, detail || '—'));
                        }))))),

          h('div', null,
            h('div', { className: 'ir-sec-title' }, t('sectionReports')),
            recentRuns.length === 0
              ? h('p', { className: 'ir-muted' }, t('reportsEmpty'))
              : h('table', { className: 'ir-table' },
                  h('thead', null, h('tr', null,
                    h('th', null, t('colStarted')),
                    h('th', null, t('colResumed')),
                    h('th', null, t('colFailed')))),
                  h('tbody', null, recentRuns.map(function (run) {
                    return h('tr', { key: run.runId || String(run.startedAt) },
                      h('td', null, fmtTime(run.startedAt)),
                      h('td', null, String(run.resumed)),
                      h('td', null, String(run.failed)));
                  })))),

          h('div', null,
            h('div', { className: 'ir-sec-title' }, t('sectionRecentItems')),
            recentItems.length === 0
              ? h('p', { className: 'ir-muted' }, t('recentEmpty'))
              : h('table', { className: 'ir-table' },
                  h('thead', null, h('tr', null,
                    h('th', null, t('colTime')),
                    h('th', null, t('colSession')),
                    h('th', null, t('colStatus')),
                    h('th', null, t('colError')),
                    h('th', null, t('colSource')))),
                  h('tbody', null, recentItems.map(function (it, i) {
                    return h('tr', { key: (it.sessionId || '') + '-' + i },
                      h('td', null, fmtTime(it.at)),
                      h('td', { title: it.sessionId }, shortId(it.sessionId)),
                      h('td', null, statusName(t, it.status)),
                      h('td', null, it.errorCode || it.error || '—'),
                      h('td', null, it.source === 'earlierRun' ? t('sourceEarlierRun') : t('sourceLive')));
                  })))),

          h('div', null,
            h('div', { className: 'ir-sec-title' }, t('sectionPending')),
            h('p', { className: 'ir-muted' }, t('pendingNote')),
            pendingItems.length === 0
              ? h('p', { className: 'ir-muted' }, t('pendingEmpty'))
              : h('table', { className: 'ir-table' },
                  h('thead', null, h('tr', null,
                    h('th', null, t('colSession')),
                    h('th', null, t('colTurn')),
                    h('th', null, t('colKind')),
                    h('th', null, t('colOfficial')),
                    h('th', null, t('colTime')),
                    h('th', null, t('colSize')))),
                  h('tbody', null, pendingItems.map(function (p) {
                    var kind = p.kind === 'aborted' ? (p.innerKind || 'aborted') : (p.kind || '—');
                    return h('tr', { key: p.sessionId },
                      h('td', { title: p.sessionId }, shortId(p.sessionId)),
                      h('td', null, String(p.turn)),
                      h('td', null, kind),
                      h('td', null, p.officialStatus ? statusName(t, p.officialStatus) : t('pendingUnhandled')),
                      h('td', null, fmtTime(p.time)),
                      h('td', null, fmtSize(p.size)));
                  })))),

          h('div', null,
            h('div', { className: 'ir-sec-title' }, t('sectionLogs')),
            (data.recentLog && data.recentLog.length > 0)
              ? h('div', { className: 'ir-log' }, data.recentLog.join(String.fromCharCode(10)))
              : h('p', { className: 'ir-muted' }, t('logEmpty'))),

          h('div', { className: 'ir-stat-label' }, t('stateDir') + ': ' + (data.stateDir || '—')));
      }

      // ============================================================================
      // 右侧栏「续跑统计」tab（紧凑只读版）
      // ============================================================================
      function ResumeTabBody() {
        var st = useStatus();
        if (st.loading) return h('div', { className: 'ir-tab' }, h('p', { className: 'ir-tab-muted' }, '正在读取…'));
        if (st.error) {
          return h('div', { className: 'ir-tab' },
            h('p', { className: 'ir-tab-err' }, '读取失败: ' + st.error),
            h('button', { type: 'button', className: 'ir-tab-btn', onClick: st.load }, '重试'));
        }
        var data = st.data || {};
        var off = data.official || {};
        var totals = off.totals || { resumed: 0, failed: 0, runs: 0 };
        var logStats = data.logStats || { continuations: 0 };
        var pending = data.pending || { items: [] };
        var pendingItems = pending.items || [];
        var liveItems = off.items || [];
        var ost = officialState(off);
        var logLines = (data.recentLog || []).slice(-6);
        return h('div', { className: 'ir-tab' },
          h('div', { className: 'ir-tab-head' },
            h('span', { className: 'ir-tab-dot', style: { background: ost.color } }),
            h('strong', null, statusText({
              statusConnected: '已连接官方续跑', statusDisconnected: '官方续跑连接中断', statusAbsent: '未检测到官方续跑',
            }, ost)),
            h('button', { type: 'button', className: 'ir-tab-btn', onClick: st.load }, '刷新')),
          h('div', { className: 'ir-tab-grid' },
            h('div', { className: 'ir-tab-stat' },
              h('span', { className: 'ir-tab-label' }, '累计成功'),
              h('span', { className: 'ir-tab-value' }, String(totals.resumed))),
            h('div', { className: 'ir-tab-stat' },
              h('span', { className: 'ir-tab-label' }, '累计失败'),
              h('span', { className: 'ir-tab-value' }, String(totals.failed))),
            h('div', { className: 'ir-tab-stat' },
              h('span', { className: 'ir-tab-label' }, '日志识别续跑'),
              h('span', { className: 'ir-tab-value' }, String(logStats.continuations || 0))),
            h('div', { className: 'ir-tab-stat' },
              h('span', { className: 'ir-tab-label' }, '待处理中断'),
              h('span', { className: 'ir-tab-value' }, String(pendingItems.length)))),
          off.available
            ? h('p', { className: 'ir-tab-muted' },
                (off.previousRun === 'unsettled' ? '上次退出未稳定（崩溃循环）' : off.previousRun === 'settled' ? '上次退出稳定' : '') +
                ' · 当前候选 ' + String(liveItems.length) + ' 个')
            : h('p', { className: 'ir-tab-muted' }, '未加载 @deepseek-ai/dsh-session-auto-resume'),
          pendingItems.length > 0
            ? h('div', { className: 'ir-tab-list' },
                h('span', { className: 'ir-tab-label' }, '待处理中断会话'),
                pendingItems.slice(0, 5).map(function (p) {
                  return h('div', { className: 'ir-tab-list-row', key: p.sessionId },
                    h('span', { title: p.sessionId }, shortId(p.sessionId)),
                    h('span', { className: 'ir-tab-muted' }, 'turn ' + String(p.turn)));
                }))
            : null,
          h('div', null,
            h('span', { className: 'ir-tab-label' }, '最近日志'),
            logLines.length === 0
              ? h('p', { className: 'ir-tab-muted' }, '暂无日志')
              : h('div', { className: 'ir-tab-log' }, logLines.join(String.fromCharCode(10)))));
      }

      function ResumeTabTitle() {
        return h('span', null, '续跑统计');
      }

      function ResumeGuideIcon(props) {
        var size = (props && props.size) || 26;
        return h('svg', { width: size, height: size, viewBox: '0 0 36 36', fill: 'none', xmlns: 'http://www.w3.org/2000/svg' },
          h('circle', { cx: 18, cy: 18, r: 9.5, stroke: '#3DBE8B', strokeWidth: 3 }),
          h('path', { d: 'M15.2 12.2l8.6 5.8-8.6 5.8z', fill: '#3DBE8B' }));
      }

      var zh = {
        title: '续跑统计',
        description: '官方 @deepseek-ai/dsh-session-auto-resume 负责真正的重启续跑；本插件只做只读统计与巡检（不发送任何续跑消息）。',
        statusConnected: '已连接官方续跑服务',
        statusDisconnected: '官方续跑连接中断',
        statusAbsent: '未检测到官方续跑插件（请先在 插件 → 更多 → 实验性插件 中开启「会话续跑」）',
        refresh: '刷新', retry: '重试', loading: '加载中…', loadFailed: '加载失败',
        statResumed: '累计续跑成功', statFailed: '累计续跑失败', statRuns: '历史运行报告',
        statLogSeen: '日志识别官方续跑消息', statPending: '待处理中断会话', statLastScan: '最近巡检时间',
        sectionCurrent: '最近一次重启（官方续跑）',
        sectionReports: '历史运行报告（官方 earlierRuns，持久化留存）',
        sectionRecentItems: '最近终态记录（持久化）',
        sectionPending: '待处理中断会话（只读巡检）',
        sectionLogs: '最近日志',
        prevSettled: '官方判定：上次进程稳定退出（policy 默认 resume）',
        prevUnsettled: '官方判定：上次进程未稳定退出（崩溃循环，unsettledPolicy 默认 ask 卡片）',
        prevNone: '尚无本次重启视图',
        officialAbsentNote: '未检测到官方 sessionAutoResume 服务；开启官方「会话续跑」并重启后此处会显示官方数据。',
        itemsEmpty: '本次重启没有被官方处理的会话。',
        reportsEmpty: '暂无历史运行报告。',
        recentEmpty: '暂无终态记录。',
        pendingNote: '最后回合仍是 interrupted / aborted+disposed 的会话；本插件只读列出，不会自动续跑。若官方未处理，请手动打开会话继续。',
        pendingEmpty: '没有待处理的中断会话。',
        pendingUnhandled: '官方未处理',
        sourceLive: '实时', sourceEarlierRun: '历史报告',
        logEmpty: '暂无日志。',
        stateDir: '状态目录',
        colSession: '会话', colStatus: '状态', colError: '说明/错误码', colStarted: '开始时间',
        colResumed: '成功', colFailed: '失败', colTime: '时间', colSource: '来源',
        colTurn: '轮次', colKind: '类型', colOfficial: '官方状态', colSize: '大小',
        'st:awaiting-decision': '等待决定', 'st:queued': '排队中', 'st:resuming': '恢复中',
        'st:resumed': '已续跑', 'st:failed': '失败',
      };
      var en = {
        title: 'Resume Stats',
        description: 'Official @deepseek-ai/dsh-session-auto-resume handles restart resumption; this plugin only provides read-only stats and inspection (never sends continuation messages).',
        statusConnected: 'Connected to official auto-resume',
        statusDisconnected: 'Official auto-resume disconnected',
        statusAbsent: 'Official auto-resume plugin not detected (enable “Session auto-resume” under Plugins → More → Experimental)',
        refresh: 'Refresh', retry: 'Retry', loading: 'Loading…', loadFailed: 'Load failed',
        statResumed: 'Resumed (total)', statFailed: 'Failed (total)', statRuns: 'Earlier run reports',
        statLogSeen: 'Official resumes seen in logs', statPending: 'Pending interrupted', statLastScan: 'Last scan',
        sectionCurrent: 'Latest restart (official auto-resume)',
        sectionReports: 'Earlier run reports (official earlierRuns, persisted)',
        sectionRecentItems: 'Recent final states (persisted)',
        sectionPending: 'Pending interrupted sessions (read-only)',
        sectionLogs: 'Recent log',
        prevSettled: 'Official: previous host exited settled (policy defaults to resume)',
        prevUnsettled: 'Official: previous host exited unsettled (crash loop; unsettledPolicy defaults to ask)',
        prevNone: 'No view from this restart yet',
        officialAbsentNote: 'Official sessionAutoResume service not detected; enable official auto-resume and restart to see data here.',
        itemsEmpty: 'No sessions handled by the official service on this restart.',
        reportsEmpty: 'No earlier run reports yet.',
        recentEmpty: 'No final states recorded yet.',
        pendingNote: 'Sessions whose latest turn is still interrupted / aborted+disposed. Read-only list; this plugin never resumes them.',
        pendingEmpty: 'No pending interrupted sessions.',
        pendingUnhandled: 'not handled yet',
        sourceLive: 'live', sourceEarlierRun: 'earlierRun',
        logEmpty: 'No log yet.',
        stateDir: 'State dir',
        colSession: 'Session', colStatus: 'Status', colError: 'Detail/code', colStarted: 'Started',
        colResumed: 'Resumed', colFailed: 'Failed', colTime: 'Time', colSource: 'Source',
        colTurn: 'Turn', colKind: 'Kind', colOfficial: 'Official', colSize: 'Size',
        'st:awaiting-decision': 'awaiting decision', 'st:queued': 'queued', 'st:resuming': 'resuming',
        'st:resumed': 'resumed', 'st:failed': 'failed',
      };

      function apply(ctx) {
        injectStyles();
        if (ctx && ctx.effect) {
          ctx.effect(function () {
            return function () {
              var tag = document.querySelector('style[data-plugin-css="' + CSS_ID + '"]');
              if (tag) tag.remove();
            };
          }, 'dsh-interrupted-resume: ui mount');
        }
        if (ctx && ctx.locale) {
          var off = ctx.locale.register(NS, { zh: zh, en: en });
          if (ctx.effect) ctx.effect(function () { return function () { if (off) off(); }; }, 'dsh-interrupted-resume: locale');
        }
        if (ctx && ctx.slots) {
          ctx.slots.inject('settings.section', function () {
            return ctx.slots.register({
              name: 'settings.section', id: 'interrupted-resume', order: 1100,
              label: function () { return ctx.locale.bind(NS)('title'); },
              locale: NS,
            }, StatusSection);
          });
        }
        // 右侧栏「续跑统计」tab（20261215 新增）：
        //   ① sidebarRightTabs.register —— 登记 tab 类型 +「开始」页导览条目（guide）
        //   ② sidebar.right.pane.tab / .title —— 按 definition.id 匹配渲染
        if (ctx && ctx.sidebarRightTabs && typeof ctx.sidebarRightTabs.register === 'function') {
          try {
            ctx.sidebarRightTabs.register({
              id: 'interrupted-resume',
              kind: 'interrupted-resume',
              title: function () { return '续跑统计'; },
              guide: [{
                id: 'open',
                order: 71,
                icon: ResumeGuideIcon,
                title: function () { return '续跑统计'; },
                description: function () { return '官方续跑统计与待处理中断会话巡检（只读）'; },
              }],
            });
          } catch (e) { /* 右栏注册失败不影响设置页 */ }
        }
        if (ctx && ctx.slots && ctx.slots.inject && ctx.slots.register) {
          try {
            ctx.slots.inject('sidebar.right.pane.tab', function () {
              return ctx.slots.register({
                name: 'sidebar.right.pane.tab',
                key: 'interrupted-resume',
                locale: NS,
              }, ResumeTabBody);
            });
            ctx.slots.inject('sidebar.right.pane.tab.title', function () {
              return ctx.slots.register({
                name: 'sidebar.right.pane.tab.title',
                key: 'interrupted-resume',
              }, ResumeTabTitle);
            });
          } catch (e) { /* 右栏注册失败不影响设置页 */ }
        }
      }

      exports.apply = apply;
      exports.inject = ['slots', 'locale', 'sidebarRightTabs'];
      exports.default = { apply: apply, inject: ['slots', 'locale', 'sidebarRightTabs'] };

      return module.exports;
    },
  });
})();
