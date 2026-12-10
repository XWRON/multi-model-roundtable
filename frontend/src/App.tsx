import { useEffect, useState } from 'react';
import { ConfigPage } from './components/ConfigPage';
import { MeetingPage } from './components/MeetingPage';
import { ManualPage } from './components/ManualPage';
import { Icon, type IconName } from './components/Icon';
import { FeesPage, HistoryPage, ModelsPage, RecentList } from './components/WorkspacePages';
import { api, sampleMeetingId, upstream } from './services';

type Page = 'home' | 'new' | 'manual' | 'models' | 'history' | 'fees' | 'settings';
type Theme = 'system' | 'light' | 'dark';
export interface RecentMeeting { id: string; title: string; openedAt: string }

const pages: Record<Page, string> = {
  home: '工作台', new: 'API 圆桌', manual: 'Manual Web', models: '模型配置',
  history: '历史记录', fees: '费用统计', settings: '系统设置',
};
const primary: Array<[Page, IconName]> = [['home', 'home'], ['new', 'round'], ['manual', 'globe']];
const secondary: Array<[Page, IconName]> = [['models', 'models'], ['history', 'history'], ['fees', 'fees'], ['settings', 'settings']];
const recentKey = `roundtable.recent.v1:${upstream.label}:${upstream.kind === 'http' ? upstream.detail : 'fixtures'}`;
const meetingLink = (id: string) => `#/m/${encodeURIComponent(id)}`;
const pageLink = (page: Page) => page === 'home' ? '#/' : `#/${page}`;

function readRoute() {
  const match = /^#\/m\/([^/]+)$/.exec(location.hash);
  if (match) {
    try { return { page: 'new' as const, meetingId: decodeURIComponent(match[1]) }; }
    catch { return { page: 'home' as const, meetingId: null }; }
  }
  const candidate = location.hash.slice(2);
  const page = Object.hasOwn(pages, candidate) ? candidate as Page : 'home';
  return { page, meetingId: null };
}

function readRecent(): RecentMeeting[] {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(recentKey) ?? '[]');
    return Array.isArray(entries)
      ? entries.filter((entry) => entry && typeof entry.id === 'string' && typeof entry.title === 'string' &&
          typeof entry.openedAt === 'string' && Number.isFinite(Date.parse(entry.openedAt))).slice(0, 12)
      : [];
  } catch { return []; }
}

function readTheme(): Theme {
  try {
    const theme = localStorage.getItem('roundtable.theme');
    return theme === 'light' || theme === 'dark' ? theme : 'system';
  } catch { return 'system'; }
}

export function App() {
  const [route, setRoute] = useState(readRoute);
  const [recent, setRecent] = useState(readRecent);
  const [theme, setTheme] = useState(readTheme);
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const [menuOpen, setMenuOpen] = useState(false);
  const [manualVisited, setManualVisited] = useState(route.page === 'manual');
  const [availableModels, setAvailableModels] = useState<number | null>(null);
  const [serverRecent, setServerRecent] = useState<RecentMeeting[]>([]);

  useEffect(() => {
    const abort = new AbortController();
    api.listMeetings({ limit: 5 }, abort.signal).then(({ items }) => {
      if (!abort.signal.aborted) {
        setServerRecent(items.map((item) => ({
          id: item.meetingId, title: item.topic, openedAt: item.createdAt,
        })));
      }
    }).catch(() => { /* 工作台最近会议是辅助信息，失败时回退到本地记录 */ });
    return () => abort.abort();
  }, []);

  useEffect(() => {
    const onHash = () => {
      const next = readRoute();
      setRoute(next);
      setMenuOpen(false);
      if (next.page === 'manual') setManualVisited(true);
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('roundtable.theme', theme); } catch { /* browser storage may be disabled */ }
  }, [theme]);

  useEffect(() => {
    const query = matchMedia('(prefers-color-scheme: dark)');
    const sync = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, []);

  useEffect(() => {
    try { localStorage.setItem(recentKey, JSON.stringify(recent)); } catch { /* keep in memory */ }
  }, [recent]);

  useEffect(() => {
    if (route.page !== 'home') return;
    const abort = new AbortController();
    setAvailableModels(null);
    api.listModels(abort.signal)
      .then(({ models }) => { if (!abort.signal.aborted) setAvailableModels(models.filter((m) => m.configured).length); })
      .catch(() => { /* model page gives the actionable error */ });
    return () => abort.abort();
  }, [route.page]);

  function openStarted(id: string, title: string) {
    setRecent((items) => [{ id, title, openedAt: new Date().toISOString() }, ...items.filter((item) => item.id !== id)].slice(0, 12));
    location.hash = meetingLink(id);
  }

  const navigation = ([page, icon]: [Page, IconName]) => (
    <a key={page} href={pageLink(page)} className="nav-item" aria-current={route.page === page ? 'page' : undefined}>
      <Icon name={icon} /><span>{pages[page]}</span>
    </a>
  );
  const dark = theme === 'dark' || (theme === 'system' && systemDark);

  return (
    <div className="app workspace-shell">
      <a className="skip-link" href="#workspace-main" onClick={(event) => {
        event.preventDefault();
        document.getElementById('workspace-main')?.focus();
      }}>跳转到内容</a>
      {menuOpen ? <button className="mobile-backdrop" type="button" aria-label="关闭导航" onClick={() => setMenuOpen(false)} /> : null}
      <aside className="sidebar" id="workspace-navigation" data-open={menuOpen}>
        <a className="workspace-brand" href="#/">
          <span className="brand-mark"><Icon name="round" /></span>
          <span><strong>Roundtable</strong><small>多模型协作</small></span>
        </a>
        <a href="#/new" className="sidebar-create"><Icon name="plus" /> 新建会议</a>
        <nav aria-label="工作区">
          <div className="nav-group"><p>工作区</p>{primary.map(navigation)}</div>
          <div className="nav-group"><p>管理</p>{secondary.map(navigation)}</div>
        </nav>
        <div className="sidebar-footer">
          <span className="status-dot" data-mode={upstream.kind} />
          <span>{upstream.label}<small>契约 v1.1.5</small></span>
        </div>
      </aside>
      <div className="workspace-body">
        <header className="workspace-topbar">
          <button className="icon-button mobile-menu" type="button" aria-label={menuOpen ? '关闭导航' : '打开导航'} aria-expanded={menuOpen} aria-controls="workspace-navigation" onClick={() => setMenuOpen(!menuOpen)}><Icon name="menu" /></button>
          <div className="breadcrumb"><span>工作区</span><Icon name="chevron" /><strong>{route.meetingId ? '会议室' : pages[route.page]}</strong></div>
          <button className="icon-button theme-button" type="button" aria-label={dark ? '切换浅色模式' : '切换深色模式'} onClick={() => setTheme(dark ? 'light' : 'dark')}><Icon name={dark ? 'sun' : 'moon'} /></button>
        </header>
        <main id="workspace-main" tabIndex={-1} className={route.meetingId ? 'workspace-content meeting-content' : 'workspace-content'}>
          {upstream.kind === 'mock' ? <div className="fixture-notice">
            <strong>{upstream.label}</strong><span>{upstream.detail}</span>
            <div className="scenarios">{upstream.availableScenarios.map((name) => <a key={name} href={`?scenario=${encodeURIComponent(name)}`} aria-current={name === upstream.scenarioName ? 'page' : undefined}>{name}</a>)}</div>
            {sampleMeetingId ? <a href={meetingLink(sampleMeetingId)}>进入当前样本会议 →</a> : null}
          </div> : null}
          {route.meetingId ? <MeetingPage key={route.meetingId} meetingId={route.meetingId} onBack={() => { location.hash = '#/'; }} /> : null}
          {!route.meetingId && route.page === 'home' ? (
            <div className="workspace-home">
              <section className="home-hero">
                <div className="hero-copy">
                  <p className="eyebrow"><span /> MULTI-MODEL ROUNDTABLE</p>
                  <h1>圆桌工作台</h1>
                  <p>围绕同一个议题，比较多模型的观点，追踪每一轮讨论。</p>
                  <div className="hero-actions">
                    <a data-new-meeting href="#/new" className="btn btn-primary"><Icon name="plus" /> 新建圆桌</a>
                    <a href="#/manual" className="btn"><Icon name="globe" /> Manual Web</a>
                  </div>
                </div>
                <div aria-hidden="true" className="hero-board">
                  <div className="hero-orbit orbit-outer" /><div className="hero-orbit orbit-inner" />
                  <div className="hero-node node-top"><Icon name="models" /></div>
                  <div className="hero-node node-left"><Icon name="terminal" /></div>
                  <div className="hero-node node-right"><Icon name="chat" /></div>
                  <div className="hero-core"><Icon name="round" /></div>
                </div>
              </section>
              <section className="home-section">
                <h2>工作模式</h2>
                <div className="mode-grid">
                  <a href="#/new" className="mode-tile"><span className="mode-icon"><Icon name="terminal" /></span><span><strong>API 圆桌</strong><small>并发讨论、过程控制与分币种账本</small>{availableModels !== null ? <em>{availableModels} 个模型已配置</em> : null}</span><Icon name="arrow" /></a>
                  <a href="#/manual" className="mode-tile"><span className="mode-icon mode-mint"><Icon name="globe" /></span><span><strong>Manual Web 圆桌</strong><small>复制提示词，回填回答，组织下一轮</small><em>手动操作</em></span><Icon name="arrow" /></a>
                </div>
              </section>
              <section className="home-section"><div className="section-heading"><h2>最近会议</h2><a href="#/history">查看记录 <Icon name="chevron" /></a></div><RecentList items={[...recent, ...serverRecent.filter((item) => !recent.some((entry) => entry.id === item.id))].slice(0, 5)} /></section>
            </div>
          ) : null}
          {!route.meetingId && route.page === 'new' ? <ConfigPage onStarted={openStarted} /> : null}
          {manualVisited ? <div hidden={route.page !== 'manual' || !!route.meetingId}><ManualPage /></div> : null}
          {route.page === 'models' ? <ModelsPage /> : null}
          {route.page === 'history' ? <HistoryPage /> : null}
          {route.page === 'fees' ? <FeesPage /> : null}
          {route.page === 'settings' ? <div className="page"><h1>系统设置</h1><section className="card settings-card"><h2>外观</h2><div className="segmented" aria-label="主题">{(['system', 'light', 'dark'] as const).map((value) => <button type="button" key={value} aria-pressed={theme === value} onClick={() => setTheme(value)}>{({ system: '跟随系统', light: '浅色', dark: '深色' })[value]}</button>)}</div></section><section className="card settings-card"><h2>连接</h2><p>{upstream.label}</p><p className="hint">{upstream.detail}</p></section></div> : null}
        </main>
      </div>
    </div>
  );
}

