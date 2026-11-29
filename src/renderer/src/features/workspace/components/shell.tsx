import { useEffect, useMemo, useRef, useState } from "react";
import {
  IconArrowLeft,
  IconArrowRight,
  IconChevronDown,
  IconBellRinging,
  IconCloudOff,
  IconKeyboard,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconMinus,
  IconMoon,
  IconNotes,
  IconPlus,
  IconSearch,
  IconSettings,
  IconSun,
} from "@tabler/icons-react";

import {
  crossNavigation,
  knowledgeHubTabs,
  routeIcon,
  routeLabel,
  todayHubTabs,
  toolNavigation,
} from "../../../pages/routes";
import { useCurrentLocalDate } from "../lib/currentLocalDate";
import { isScheduleOverdueAt } from "../../../../../shared/scheduleSemantics.mjs";
import type { OpenDrawer, Theme } from "../types";
import type { WorkspaceDomain } from "../domain-model/types";
import { todayTaskProgress } from "../domain-model/selectors";
import { isPersonalDefaultTheme } from "../../../../../shared/personalTheme.mjs";
import { themeColor } from "../lib/domain";
import { buildDailyDebriefEvidence, findDailyDebriefNote } from "../lib/taskenDebrief";
import { preloadWorkspacePage } from "../workspacePageLoaders";
import { useReminderNow } from "./common";
import { KaeruWait } from "./Kaeru";
import {
  focusSessionElapsedMs,
  isPausedFocusSession,
} from "../../../../../shared/focusSession.mjs";
import { dueItemReminders } from "../lib/reminders";

const taskenIconUrl = new URL("../../../../../../resources/icon.png", import.meta.url).href;

interface AppTitleBarProps {
  collapsed: boolean;
  setCollapsed: (collapsed: boolean) => void;
  zoomFactor: number;
  setZoomFactor: (factor: number) => void;
  themeMode: "light" | "dark";
  setThemeMode: (mode: "light" | "dark") => void;
  openShortcuts: () => void;
  openSettings: () => void;
  openCommandPalette: () => void;
  launcher?: TitleBarLauncherData;
  /** 切り離しウィンドウ（#290）。Sidebarが無いので開閉トグルを出さない（#329）。 */
  detached?: boolean;
  /**
   * アプリ内の前画面・次画面。route単位の移動だけを扱い、ドロワー内や
   * 入力中の選択状態の復元は各画面の既存の保持に任せる。
   */
  routeNavigation?: {
    canGoBack: boolean;
    canGoForward: boolean;
    backLabel: string;
    forwardLabel: string;
    onGoBack: () => void;
    onGoForward: () => void;
  };
  /**
   * 本体が止まっている間の小さな注記（#842）。書き込みはふだんどおり受けて手元に入り、差分は
   * 溜まって、本体が戻れば確定する。ここは数を見せるだけで、押すと設定のつなぎ先を開く。
   */
  primaryOfflineNotice?: { unconfirmed: number; onOpen: () => void } | null;
}

export interface TitleBarLauncherData {
  stickyWindowsShown: boolean;
  /** 付箋表示対象を一括で展開／収納する。Memo自体は変更しない。 */
  toggleStickyWindows(): void;
}

/** Top Barから衛星ウィンドウを直接操作する（#327）。Popoverは経由しない。 */
function TitleBarLauncher({ launcher }: { launcher: TitleBarLauncherData }) {
  return (
    <div className="titlebar-launcher">
      <button
        type="button"
        className={`titlebar-launcher-button${launcher.stickyWindowsShown ? " is-active" : ""}`}
        aria-label="付箋を展開または収納"
        title="付箋を展開または収納"
        aria-pressed={launcher.stickyWindowsShown}
        onClick={launcher.toggleStickyWindows}
      >
        <IconNotes size={16} aria-hidden="true" />
        <span className="titlebar-launcher-state" aria-hidden="true" />
      </button>
    </div>
  );
}

export function AppTitleBar({
  collapsed,
  setCollapsed,
  zoomFactor,
  setZoomFactor,
  themeMode,
  setThemeMode,
  openShortcuts,
  openSettings,
  openCommandPalette,
  launcher,
  detached = false,
  routeNavigation,
  primaryOfflineNotice = null,
}: AppTitleBarProps) {
  const [openMenu, setOpenMenu] = useState<"view" | "help" | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const zoomPercent = Math.round(zoomFactor * 100);

  useEffect(() => {
    if (!openMenu) return undefined;
    const closeMenus = (event: PointerEvent) => {
      if (!controlsRef.current?.contains(event.target as Node)) setOpenMenu(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenMenu(null);
    };
    addEventListener("pointerdown", closeMenus);
    addEventListener("keydown", closeOnEscape);
    return () => {
      removeEventListener("pointerdown", closeMenus);
      removeEventListener("keydown", closeOnEscape);
    };
  }, [openMenu]);

  const chooseHelpAction = (action: () => void) => {
    setOpenMenu(null);
    action();
  };

  return (
    <header className={`app-titlebar${detached ? " is-detached" : ""}`}>
      {!detached && (
        <button
          className="titlebar-sidebar-toggle"
          type="button"
          aria-label={collapsed ? "サイドバーを広げる" : "サイドバーを畳む"}
          title={collapsed ? "サイドバーを広げる" : "サイドバーを畳む"}
          onClick={() => setCollapsed(!collapsed)}
        >
          {collapsed ? (
            <IconLayoutSidebarLeftExpand size={17} aria-hidden="true" />
          ) : (
            <IconLayoutSidebarLeftCollapse size={17} aria-hidden="true" />
          )}
        </button>
      )}
      {routeNavigation && !detached && (
        <div className="titlebar-history" role="group" aria-label="画面移動">
          <button
            className="titlebar-sidebar-toggle"
            type="button"
            aria-label={
              routeNavigation.canGoBack
                ? `前の画面に戻る（${routeNavigation.backLabel}）`
                : "前の画面に戻る"
            }
            title={
              routeNavigation.canGoBack
                ? `前の画面に戻る（${routeNavigation.backLabel}）`
                : "前の画面に戻る"
            }
            disabled={!routeNavigation.canGoBack}
            onClick={routeNavigation.onGoBack}
          >
            <IconArrowLeft size={17} aria-hidden="true" />
          </button>
          <button
            className="titlebar-sidebar-toggle"
            type="button"
            aria-label={
              routeNavigation.canGoForward
                ? `次の画面に進む（${routeNavigation.forwardLabel}）`
                : "次の画面に進む"
            }
            title={
              routeNavigation.canGoForward
                ? `次の画面に進む（${routeNavigation.forwardLabel}）`
                : "次の画面に進む"
            }
            disabled={!routeNavigation.canGoForward}
            onClick={routeNavigation.onGoForward}
          >
            <IconArrowRight size={17} aria-hidden="true" />
          </button>
        </div>
      )}
      <div className="titlebar-brand" aria-label="Tasken">
        <img src={taskenIconUrl} alt="" aria-hidden="true" />
        <strong>Tasken</strong>
      </div>
      {launcher && <TitleBarLauncher launcher={launcher} />}
      <div className="titlebar-drag-space" />
      {primaryOfflineNotice && (
        <button
          type="button"
          className="titlebar-primary-offline"
          onClick={primaryOfflineNotice.onOpen}
          title="本体が応答していません。書いた物はこの端末に入っていて、本体が戻ると確定します。"
        >
          <IconCloudOff size={14} aria-hidden="true" />
          <span>本体オフライン</span>
          <span className="titlebar-primary-offline-count">
            未確定 {primaryOfflineNotice.unconfirmed} 件
          </span>
        </button>
      )}
      <div className="titlebar-controls" ref={controlsRef}>
        <button
          type="button"
          className="titlebar-command-button"
          onClick={openCommandPalette}
          title="Command Palette (Ctrl+Shift+K)"
        >
          <IconSearch size={15} aria-hidden="true" />
          <span>コマンド</span>
          <kbd>Ctrl+Shift+K</kbd>
        </button>
        <div className="titlebar-menu-anchor">
          <button
            className={openMenu === "view" ? "is-active" : ""}
            type="button"
            aria-haspopup="menu"
            aria-expanded={openMenu === "view"}
            onClick={() => setOpenMenu((current) => (current === "view" ? null : "view"))}
          >
            表示 <IconChevronDown size={13} aria-hidden="true" />
          </button>
          {openMenu === "view" && (
            <div className="titlebar-menu titlebar-view-menu" role="menu" aria-label="表示">
              <div className="titlebar-zoom-row">
                <button
                  type="button"
                  aria-label="縮小"
                  title="縮小"
                  disabled={zoomFactor <= 0.8}
                  onClick={() => setZoomFactor(Math.max(0.8, zoomFactor - 0.1))}
                >
                  <IconMinus size={16} aria-hidden="true" />
                </button>
                <button type="button" onClick={() => setZoomFactor(1)}>
                  {zoomPercent}%
                </button>
                <button
                  type="button"
                  aria-label="拡大"
                  title="拡大"
                  disabled={zoomFactor >= 1.3}
                  onClick={() => setZoomFactor(Math.min(1.3, zoomFactor + 0.1))}
                >
                  <IconPlus size={16} aria-hidden="true" />
                </button>
              </div>
              <button
                className="titlebar-menu-item"
                type="button"
                role="menuitem"
                onClick={() => {
                  setThemeMode(themeMode === "light" ? "dark" : "light");
                  setOpenMenu(null);
                }}
              >
                {themeMode === "light" ? (
                  <IconMoon size={16} aria-hidden="true" />
                ) : (
                  <IconSun size={16} aria-hidden="true" />
                )}
                {themeMode === "light" ? "ダーク表示" : "ライト表示"}
              </button>
            </div>
          )}
        </div>
        <div className="titlebar-menu-anchor">
          <button
            className={openMenu === "help" ? "is-active" : ""}
            type="button"
            aria-haspopup="menu"
            aria-expanded={openMenu === "help"}
            onClick={() => setOpenMenu((current) => (current === "help" ? null : "help"))}
          >
            ヘルプ <IconChevronDown size={13} aria-hidden="true" />
          </button>
          {openMenu === "help" && (
            <div className="titlebar-menu" role="menu" aria-label="ヘルプ">
              <button
                className="titlebar-menu-item"
                type="button"
                role="menuitem"
                onClick={() => chooseHelpAction(openShortcuts)}
              >
                <IconKeyboard size={16} aria-hidden="true" />
                ショートカット
              </button>
              <button
                className="titlebar-menu-item"
                type="button"
                role="menuitem"
                onClick={() => chooseHelpAction(openSettings)}
              >
                <IconSettings size={16} aria-hidden="true" />
                設定を開く
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}

export function AppState({
  state,
  message,
  onRetry,
  animal = false,
}: {
  state: "loading" | "error";
  message?: string;
  onRetry?: () => void;
  /** 起動の待ちだけが true。ドロワー・モーダルの遅延読み込みの代わりの表示は繰り返し開く所なので出さない（#776） */
  animal?: boolean;
}) {
  const withKaeru = state === "loading" && animal;
  return (
    <main className="standalone-state">
      <div className={`state-box ${state}${withKaeru ? " kaeru-edge" : ""}`}>
        {state === "loading" ? (
          <>
            <span className="spinner" />
            <strong>作業台を読み込んでいます</strong>
            {/* 本人が縮められない待ち。枠の縁にアマガエルが止まる（#776。読み込めない時は出さない）。 */}
            {withKaeru ? <KaeruWait /> : null}
          </>
        ) : (
          <>
            <strong>作業台を読み込めませんでした</strong>
            <span>{message} アプリを再起動するか、もう一度試してください。</span>
            <button className="primary-button" onClick={onRetry}>
              再試行する
            </button>
          </>
        )}
      </div>
    </main>
  );
}

interface SidebarProps {
  route: string;
  navigate: (next: string) => void;
  collapsed: boolean;
  themes: Theme[];
  activeThemeId: string;
  setActiveThemeId: (id: string) => void;
  domain: WorkspaceDomain;
  openDrawer: OpenDrawer;
  /** 実行中のFocus Session（#316）。右下floatingではなくSidebar下部で見せる。 */
  activeFocus?: { taskTitle: string; session: Record<string, unknown> } | null;
  openActiveFocus?: () => void;
}

function elapsedFocusLabel(elapsedMs: number): string {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

/**
 * 実行中のFocus Session（#316）。
 * Sidebar上部に固定して見失わないようにし、色だけでなくlabelと経過時間で示す。
 * pulse等の動きは `prefers-reduced-motion` をCSS側で尊重する。
 */
function SidebarFocus({
  focus,
  collapsed,
  onOpen,
}: {
  focus: { taskTitle: string; session: Record<string, unknown> };
  collapsed: boolean;
  onOpen: () => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const elapsed = elapsedFocusLabel(focusSessionElapsedMs(focus.session, now));
  const paused = isPausedFocusSession(focus.session);
  const state = paused ? "一時停止中" : "集中して作業中";
  return (
    <button
      type="button"
      className={paused ? "sidebar-focus is-paused" : "sidebar-focus"}
      onClick={onOpen}
      title={`${state}: ${focus.taskTitle}（${elapsed}）`}
      aria-label={`${state}: ${focus.taskTitle}。経過${elapsed}。開く`}
    >
      <span className="sidebar-focus-label">
        <span className="sidebar-focus-dot" aria-hidden="true" />
        {!collapsed && (paused ? "一時停止中" : "フォーカス中")}
      </span>
      {!collapsed && (
        <>
          <span className="sidebar-focus-title">{focus.taskTitle}</span>
          <span className="sidebar-focus-time">{elapsed}</span>
        </>
      )}
    </button>
  );
}

export function Sidebar({
  route,
  navigate,
  collapsed,
  themes,
  activeThemeId,
  setActiveThemeId,
  domain,
  openDrawer,
  activeFocus,
  openActiveFocus,
}: SidebarProps) {
  const today = useCurrentLocalDate();
  // Sidebarはリマインダー時計やWorkspace全体の再描画でも描き直されるため、件数は入力が変わったときだけ数える（#684）。
  const { todayCount, debriefCount } = useMemo(() => {
    // Today画面の「今日やること」の見出し（あとN件）と同じ数え方にする。
    const todayProgress = todayTaskProgress(domain, today);
    return {
      todayCount: todayProgress.total - todayProgress.done,
      debriefCount:
        buildDailyDebriefEvidence(domain, today).length > 0 &&
        !findDailyDebriefNote(domain.notes, today)
          ? 1
          : 0,
    };
  }, [domain, today]);
  // 予定超過は、期限の日のうちでも時刻を過ぎたら数える（#785）。分の時計で数え直すのはこの数だけ。
  const nowMinute = useReminderNow();
  const overdueTasks = useMemo(() => {
    const schedulesByOwner = new Map(
      domain.schedules.map((s) => [`${s.owner_type}:${s.owner_id}`, s]),
    );
    return domain.tasks.filter((t) => {
      if (t.state === "done" || t.state === "cancelled") return false;
      const s = schedulesByOwner.get(`task:${t.id}`);
      const due = String(s?.end_date || "");
      return Boolean(due && (due < today || isScheduleOverdueAt(s, nowMinute)));
    }).length;
  }, [domain, today, nowMinute]);
  // Feedのbadgeは出さない。AIが答えを待つ質問・判断（委任の流れ）は #755 束10b で外した。
  // 変更案はホームの投稿として並び、AI印で見分ける（2026-10-06に対応待ちタブを廃止）。
  const countByRoute: Record<string, number> = {
    today: todayCount,
    todo: overdueTasks,
    debrief: debriefCount,
  };
  // 時刻を過ぎたリマインダー。Todayに今日やることの数とは別のベル付きバッジで出す。
  const dueReminderCount = dueItemReminders(domain.tasks, nowMinute).length;
  const renderNavButton = (id: string) => {
    const label = routeLabel(id);
    const count = countByRoute[id] || 0;
    const alertCount = id === "today" ? dueReminderCount : 0;
    const NavIcon = routeIcon(id);
    return (
      <button
        key={id}
        className={route === id ? "is-active" : ""}
        aria-current={route === id ? "page" : undefined}
        aria-label={alertCount ? label + "（時刻を過ぎたリマインダー" + alertCount + "件）" : label}
        title={collapsed ? label : undefined}
        onMouseEnter={() => preloadWorkspacePage(id)}
        onFocus={() => preloadWorkspacePage(id)}
        onClick={() => navigate(id)}
      >
        {NavIcon && <NavIcon className="nav-icon" size={17} stroke={1.8} aria-hidden="true" />}
        <span className="nav-label">{label}</span>
        {alertCount > 0 && (
          <span className="count is-alert">
            <IconBellRinging size={11} aria-hidden="true" />
            {alertCount}
          </span>
        )}
        {count > 0 && <span className="count">{count}</span>}
      </button>
    );
  };

  return (
    <aside className="sidebar">
      {activeFocus && openActiveFocus && (
        <SidebarFocus focus={activeFocus} collapsed={collapsed} onOpen={openActiveFocus} />
      )}
      <nav className="primary-nav nav-group" aria-label="今日の運用">
        <div className="nav-heading">
          <span>今日の運用</span>
        </div>
        {todayHubTabs.map(renderNavButton)}
      </nav>
      <nav className="primary-nav" aria-label="横断ビュー">
        <div className="nav-heading">
          <span>横断</span>
        </div>
        {crossNavigation.map(renderNavButton)}
      </nav>
      <nav className="primary-nav nav-group" aria-label="知識整理">
        <div className="nav-heading">
          <span>知識整理</span>
        </div>
        {knowledgeHubTabs.map(renderNavButton)}
      </nav>
      <div className="theme-nav">
        <div className="nav-heading">
          <span>テーマ別</span>
          <button onClick={() => openDrawer({ type: "theme", mode: "edit", entity: {} })}>
            ＋ 追加
          </button>
        </div>
        <button
          className={`theme-nav-all ${route === "themes" ? "is-active" : ""}`}
          aria-current={route === "themes" ? "page" : undefined}
          aria-label="すべてのテーマ"
          title={collapsed ? "すべてのテーマ" : undefined}
          onMouseEnter={() => preloadWorkspacePage("themes")}
          onFocus={() => preloadWorkspacePage("themes")}
          onClick={() => navigate("themes")}
        >
          <span className="theme-dot theme-dot-all" aria-hidden="true" />
          <span className="theme-nav-label">すべてのテーマ</span>
        </button>
        {themes.map((theme, index) => {
          const current = route === "theme" && theme.id === activeThemeId;
          // 既定Themeは先頭に固定し、装飾を強くせず区切りだけで「常設」を示す（#282）。
          const isDefault = isPersonalDefaultTheme(theme);
          return (
            <button
              key={theme.id}
              className={`${current ? "is-active" : ""}${isDefault ? " is-default-theme" : ""}`}
              aria-current={current ? "page" : undefined}
              aria-label={theme.name}
              title={collapsed ? theme.name : undefined}
              onMouseEnter={() => preloadWorkspacePage("theme")}
              onFocus={() => preloadWorkspacePage("theme")}
              onClick={() => {
                setActiveThemeId(theme.id);
                navigate("theme");
              }}
            >
              <span
                className="theme-dot"
                style={{ background: `var(--color-${themeColor(theme, index)})` }}
                aria-hidden="true"
              />
              <span className="theme-nav-label">{theme.name}</span>
            </button>
          );
        })}
      </div>
      <nav className="primary-nav utility-nav" aria-label="ツール">
        <div className="nav-heading">
          <span>ツール</span>
        </div>
        {toolNavigation.map(renderNavButton)}
      </nav>
    </aside>
  );
}

export function ShortcutDialog({ close }: { close: () => void }) {
  return (
    <div className="shortcut-overlay" onClick={close}>
      <div
        className="shortcut-dialog"
        role="dialog"
        aria-label="ショートカット"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="drawer-header">
          <strong>ショートカット</strong>
          <button onClick={close}>閉じる</button>
        </div>
        <dl className="shortcut-list">
          <dt>
            <kbd>?</kbd>
          </dt>
          <dd>この一覧を表示</dd>
          <dt>
            <kbd>Alt</kbd>+<kbd>N</kbd>
          </dt>
          <dd>クイック記録</dd>
          <dt>
            <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>N</kbd>
          </dt>
          <dd>付箋記録</dd>
          <dt>
            <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>.</kbd>
          </dt>
          <dd>付箋メモ</dd>
          <dt>トレイ</dt>
          <dd>今日のタスク / やったこと / 付箋メモ</dd>
          <dt>中ボタン+ドラッグ</dt>
          <dd>Sketchの表示位置を移動</dd>
          <dt>
            <kbd>Space</kbd>+ドラッグ
          </dt>
          <dd>Sketchを一時的に移動</dd>
          <dt>
            <kbd>Ctrl</kbd>+ホイール
          </dt>
          <dd>カーソル位置を基準にSketchを拡大縮小</dd>
          <dt>
            <kbd>Shift</kbd>+ホイール
          </dt>
          <dd>Sketchを横スクロール</dd>
          <dt>
            <kbd>Ctrl</kbd>+<kbd>K</kbd>
          </dt>
          <dd>全体をさがす</dd>
          <dt>
            <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd>
          </dt>
          <dd>入力中に全体をさがす</dd>
          <dt>
            <kbd>Alt</kbd>+<kbd>P</kbd>
          </dt>
          <dd>選択した付箋記録を近況へ投稿</dd>
          <dt>
            <kbd>Alt</kbd>+<kbd>F</kbd>
          </dt>
          <dd>実行中のFocus Sessionを開く</dd>
          <dt>
            <kbd>Esc</kbd>
          </dt>
          <dd>パネルを閉じる（Focusは終了しない）</dd>
        </dl>
      </div>
    </div>
  );
}
