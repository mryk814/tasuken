import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  IconAlertTriangle,
  IconChevronDown,
  IconChevronRight,
  IconFolderPlus,
  IconGitBranch,
  IconRefresh,
  IconSearch,
  IconX,
} from "@tabler/icons-react";

import type {
  GitWorklogCommit,
  GitWorklogConfig,
  GitWorklogManifestRepo,
  GitWorklogRepoEntry,
} from "../../../../../shared/ipc/contracts";
import { workspaceApi } from "../../../services/workspaceApi";
import { useGitWorklogStore } from "../../../stores/gitWorklogStore";
import { Button, PageHeader } from "../components/common";
import { useCurrentLocalDate } from "../lib/currentLocalDate";
import {
  WORK_BLOCK_COLLAPSED_VISIBLE,
  WORK_BLOCK_COLLAPSE_THRESHOLD,
  buildWorklogTimeline,
  commitTimeMs,
  countTimelineCommits,
  daysToRender,
  filterWorklogTimeline,
  groupAuthors,
  isIntegratedHint,
  isWorklogFilterActive,
  linkifyWorklogText,
  normalizeRepoPath,
  repoFolderName,
  worklogLocalTime,
  type WorklogAuthor,
  type WorklogBlock,
  type WorklogChangeTotals,
  type WorklogDay,
  type WorklogLinkTarget,
} from "../lib/gitWorklogView";
import type { PageProps } from "../types";
import "./GitWorklogPage.css";

/** 一度に描くコミットの目安。日を単位に、下まで読んだら次を足す（90 日で約 6,500 件を一度に描かない）。 */
const RENDER_STEP_COMMITS = 300;
const SEARCH_DEBOUNCE_MS = 220;
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

/** Electron の IPC が付ける頭（「Error invoking remote method '…': Error: 」）を外し、理由だけを見せる。 */
const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/,
    "",
  );

function dayLabel(day: string, today: string): { main: string; relative: string } {
  const [year, month, date] = day.split("-").map(Number);
  const weekday = WEEKDAYS[new Date(year, month - 1, date).getDay()];
  const main =
    (day.slice(0, 4) === today.slice(0, 4) ? "" : `${year}年`) +
    `${month}月${date}日（${weekday}）`;
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  const diff = Math.round((todayMs - Date.parse(`${day}T00:00:00Z`)) / 86_400_000);
  return { main, relative: diff === 0 ? "今日" : diff === 1 ? "昨日" : "" };
}

/** 変更量の重さを 0〜1 にする（対数。1 行と 1,000 行の差を、同じ幅の棒で読めるようにする）。 */
function changeWeight(lines: number): number {
  if (lines <= 0) return 0;
  return Math.min(1, Math.log10(lines + 1) / 3.5);
}

function ChangeSize({ totals }: { totals: WorklogChangeTotals | null }) {
  if (!totals) {
    return (
      <span className="git-log-change is-empty" aria-label="変更量なし">
        —
      </span>
    );
  }
  const weight = changeWeight(totals.added + totals.deleted);
  return (
    <span
      className="git-log-change"
      title={`${totals.files} ファイル、${totals.added} 行追加、${totals.deleted} 行削除`}
    >
      <span className="git-log-change-bar" aria-hidden="true">
        <span style={{ width: `${Math.round(weight * 100)}%` }} />
      </span>
      <span className="git-log-change-added">+{totals.added}</span>
      <span className="git-log-change-deleted">−{totals.deleted}</span>
    </span>
  );
}

function LinkedText({
  text,
  commit,
  target,
}: {
  text: string;
  commit: GitWorklogCommit;
  target: WorklogLinkTarget | undefined;
}) {
  const segments = useMemo(
    () => linkifyWorklogText(text, commit.refs, target),
    [text, commit.refs, target],
  );
  return (
    <>
      {segments.map((segment, index) =>
        segment.href ? (
          <a key={index} href={segment.href} target="_blank" rel="noreferrer">
            {segment.text}
          </a>
        ) : (
          segment.text
        ),
      )}
    </>
  );
}

const CommitRow = memo(function CommitRow({
  commit,
  target,
  copyHash,
}: {
  commit: GitWorklogCommit;
  target: WorklogLinkTarget | undefined;
  copyHash(hash: string): void;
}) {
  const [open, setOpen] = useState(false);
  const { time } = worklogLocalTime(commitTimeMs(commit));
  const refNames = [...new Set([...commit.decorations, ...commit.branches])];
  return (
    <li className={`git-log-commit${commit.isMerge ? " is-merge" : ""}${open ? " is-open" : ""}`}>
      <div className="git-log-commit-row">
        <button
          type="button"
          className="git-log-commit-toggle"
          aria-expanded={open}
          aria-label={`${time} ${commit.subject || "（件名なし）"}`}
          onClick={() => setOpen((current) => !current)}
        >
          {open ? (
            <IconChevronDown size={14} aria-hidden="true" />
          ) : (
            <IconChevronRight size={14} aria-hidden="true" />
          )}
          <span className="git-log-time">{time}</span>
        </button>
        <span className="git-log-subject">
          {commit.isMerge && <span className="git-log-badge">マージ</span>}
          {commit.isRevert && <span className="git-log-badge">打ち消し</span>}
          {commit.cherryPickedFrom && <span className="git-log-badge">cherry-pick</span>}
          <span className="git-log-subject-text">
            {commit.subject ? (
              <LinkedText text={commit.subject} commit={commit} target={target} />
            ) : (
              "（件名なし）"
            )}
          </span>
        </span>
        <ChangeSize totals={commit.changes} />
      </div>
      {open && (
        <div className="git-log-commit-detail">
          {commit.body && (
            <p className="git-log-body">
              <LinkedText text={commit.body} commit={commit} target={target} />
              {commit.bodyTruncated && <span className="git-log-truncated">（以下省略）</span>}
            </p>
          )}
          <dl className="git-log-meta">
            <div>
              <dt>ハッシュ</dt>
              <dd>
                <code>{commit.hash}</code>
                <button
                  type="button"
                  className="text-button compact"
                  onClick={() => copyHash(commit.hash)}
                >
                  コピー
                </button>
              </dd>
            </div>
            {refNames.length > 0 && (
              <div>
                <dt>参照</dt>
                <dd className="git-log-ref-names">
                  {refNames.map((name) => (
                    <code key={name}>{name}</code>
                  ))}
                </dd>
              </div>
            )}
            {commit.revertedHash && (
              <div>
                <dt>打ち消し先</dt>
                <dd>
                  <code>{commit.revertedHash}</code>
                </dd>
              </div>
            )}
            {commit.cherryPickedFrom && (
              <div>
                <dt>cherry-pick 元</dt>
                <dd>
                  <code>{commit.cherryPickedFrom}</code>
                </dd>
              </div>
            )}
            {commit.changes && (
              <div>
                <dt>変更</dt>
                <dd>
                  {commit.changes.files} ファイル（+{commit.changes.added} −{commit.changes.deleted}
                  {commit.changes.binary > 0 ? `、バイナリ ${commit.changes.binary}` : ""}）
                </dd>
              </div>
            )}
          </dl>
        </div>
      )}
    </li>
  );
});

const BlockView = memo(function BlockView({
  block,
  author,
  target,
  copyHash,
}: {
  block: WorklogBlock;
  author: WorklogAuthor | undefined;
  target: WorklogLinkTarget | undefined;
  copyHash(hash: string): void;
}) {
  const [showAll, setShowAll] = useState(false);
  const collapsible = block.commits.length > WORK_BLOCK_COLLAPSE_THRESHOLD;
  const commits =
    collapsible && !showAll ? block.commits.slice(0, WORK_BLOCK_COLLAPSED_VISIBLE) : block.commits;
  const start = worklogLocalTime(block.startMs).time;
  const end = worklogLocalTime(block.endMs).time;
  const integrated = isIntegratedHint(block.hintSource);
  return (
    <section
      className="git-log-block"
      style={
        {
          "--git-log-author": `var(--color-chart-${(author?.colorIndex ?? 5) + 1})`,
        } as CSSProperties
      }
    >
      <header className="git-log-block-head">
        <span className="git-log-author">
          <span className="git-log-author-dot" aria-hidden="true" />
          {author?.name ?? "不明"}
        </span>
        <span className={`git-log-branch${integrated ? " is-integrated" : ""}`}>
          {block.branchHint && (
            <>
              <IconGitBranch size={13} aria-hidden="true" />
              <span className="git-log-branch-name">{block.branchHint}</span>
            </>
          )}
          {integrated && <span className="git-log-badge">統合済み</span>}
        </span>
        {/* 1 件だけのブロックは、時刻も変更量も下の行と同じなので見出しに重ねない。 */}
        {start !== end && <span className="git-log-block-time">{`${start}–${end}`}</span>}
        {block.commits.length > 1 && <ChangeSize totals={block.totals} />}
      </header>
      <ul className="git-log-commits">
        {commits.map((commit) => (
          <CommitRow key={commit.hash} commit={commit} target={target} copyHash={copyHash} />
        ))}
      </ul>
      {collapsible && (
        <button
          type="button"
          className="text-button compact git-log-block-more"
          aria-expanded={showAll}
          onClick={() => setShowAll((current) => !current)}
        >
          {showAll
            ? "たたむ"
            : `ほか ${block.commits.length - WORK_BLOCK_COLLAPSED_VISIBLE} 件を表示`}
        </button>
      )}
    </section>
  );
});

const DaySection = memo(function DaySection({
  day,
  today,
  repoById,
  authorByKey,
  copyHash,
}: {
  day: WorklogDay;
  today: string;
  repoById: Map<string, GitWorklogManifestRepo>;
  authorByKey: Map<string, WorklogAuthor>;
  copyHash(hash: string): void;
}) {
  const label = dayLabel(day.day, today);
  return (
    <section className="git-log-day" aria-label={label.main}>
      <h2 className="git-log-day-head">
        {label.relative && <span className="git-log-day-relative">{label.relative}</span>}
        <span>{label.main}</span>
        <span className="git-log-count">{day.commitCount} 件</span>
      </h2>
      {day.repos.map((group) => {
        const repo = repoById.get(group.repoId);
        return (
          <section key={group.repoId} className="git-log-repo panel">
            <h3 className="git-log-repo-head">
              <span className="git-log-repo-name">{repo?.name || group.repoId}</span>
              <span className="git-log-count">{group.commitCount} 件</span>
            </h3>
            {group.blocks.map((block) => (
              <BlockView
                key={block.key}
                block={block}
                author={authorByKey.get(block.authorKey)}
                target={repo}
                copyHash={copyHash}
              />
            ))}
          </section>
        );
      })}
    </section>
  );
});

// ---- 対象リポの登録 -----------------------------------------------------------------

const HOST_KIND_LABELS: Array<{ value: "" | "github" | "gitlab" | "unknown"; label: string }> = [
  { value: "", label: "自動" },
  { value: "github", label: "GitHub" },
  { value: "gitlab", label: "GitLab" },
  { value: "unknown", label: "リンクにしない" },
];

function RepoEntryRow({
  entry,
  manifestRepo,
  duplicateOf,
  save,
  remove,
}: {
  entry: GitWorklogRepoEntry;
  manifestRepo: GitWorklogManifestRepo | undefined;
  duplicateOf: string | undefined;
  save(next: GitWorklogRepoEntry): Promise<void>;
  remove(): void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(entry.name ?? "");
  const [hostKind, setHostKind] = useState<string>(entry.hostKind ?? "");
  const [baseUrl, setBaseUrl] = useState(entry.baseUrl ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const label = entry.name || manifestRepo?.name || repoFolderName(entry.path);
  const hostLabel =
    manifestRepo?.hostKind === "github"
      ? "GitHub"
      : manifestRepo?.hostKind === "gitlab"
        ? "GitLab"
        : "";

  async function submit() {
    setSaving(true);
    setError("");
    try {
      await save({
        path: entry.path,
        name: name.trim() || null,
        hostKind: (hostKind || null) as GitWorklogRepoEntry["hostKind"],
        baseUrl: baseUrl.trim() || null,
      });
      setEditing(false);
    } catch (caught) {
      // 入力は消さない。直して保存し直せる。
      setError(errorText(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <li className="git-log-repo-entry">
      <div className="git-log-repo-entry-row">
        <div className="git-log-repo-entry-main">
          <strong>{label}</strong>
          <span className="git-log-repo-entry-path" title={entry.path}>
            {entry.path}
          </span>
        </div>
        {manifestRepo?.status === "error" ? (
          <span className="git-log-repo-entry-state is-error">
            <IconAlertTriangle size={14} aria-hidden="true" />
            {manifestRepo.error}
          </span>
        ) : duplicateOf ? (
          <span className="git-log-repo-entry-state">{duplicateOf} と同じリポ</span>
        ) : manifestRepo ? (
          <span className="git-log-repo-entry-state">
            {hostLabel && <span>{hostLabel}</span>}
            <span className="git-log-count">{manifestRepo.commitCount} 件</span>
          </span>
        ) : (
          <span className="git-log-repo-entry-state">まだ読んでいません</span>
        )}
        <Button
          variant="ghost"
          compact
          aria-expanded={editing}
          onClick={() => setEditing((current) => !current)}
        >
          {editing ? "閉じる" : "編集"}
        </Button>
        <button
          type="button"
          className="git-log-icon-button"
          aria-label={`${label} を対象から外す`}
          title="対象から外す"
          onClick={remove}
        >
          <IconX size={15} aria-hidden="true" />
        </button>
      </div>
      {editing && (
        <form
          className="git-log-repo-entry-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label>
            <span>名前</span>
            <input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={`例: ${manifestRepo?.name || repoFolderName(entry.path)}`}
            />
          </label>
          <label>
            <span>ホスト</span>
            <select value={hostKind} onChange={(event) => setHostKind(event.target.value)}>
              {HOST_KIND_LABELS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="git-log-repo-entry-url">
            <span>参照リンクの基底 URL</span>
            <input
              type="url"
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder={
                manifestRepo?.baseUrl && !entry.baseUrl
                  ? `自動: ${manifestRepo.baseUrl}`
                  : "例: https://gitlab.example.com/group/proj"
              }
              aria-invalid={error ? true : undefined}
            />
          </label>
          <Button type="submit" variant="primary" compact disabled={saving}>
            保存する
          </Button>
          {error && (
            <p className="git-log-form-error" role="alert">
              {error}
            </p>
          )}
        </form>
      )}
    </li>
  );
}

function RepoPanel({
  config,
  manifestRepos,
  duplicates,
  addRepo,
  writeConfig,
  rebuild,
  running,
  setToast,
}: {
  config: GitWorklogConfig;
  manifestRepos: GitWorklogManifestRepo[];
  duplicates: Array<{ id: string; path: string; duplicateOf: string }>;
  addRepo(): void;
  writeConfig(config: GitWorklogConfig): Promise<void>;
  rebuild(): void;
  running: boolean;
  setToast: PageProps["setToast"];
}) {
  const byPath = useMemo(
    () => new Map(manifestRepos.map((repo) => [normalizeRepoPath(repo.path), repo])),
    [manifestRepos],
  );
  const nameById = useMemo(
    () => new Map(manifestRepos.map((repo) => [repo.id, repo.name])),
    [manifestRepos],
  );
  const duplicateByPath = useMemo(
    () =>
      new Map(
        duplicates.map((item) => [
          normalizeRepoPath(item.path),
          nameById.get(item.duplicateOf) || item.duplicateOf,
        ]),
      ),
    [duplicates, nameById],
  );

  function remove(index: number) {
    const removed = config.repos[index];
    const next = { ...config, repos: config.repos.filter((_, at) => at !== index) };
    void writeConfig(next)
      .then(() =>
        setToast(
          `${removed.name || repoFolderName(removed.path)} を対象から外しました。`,
          "warning",
          {
            label: "元に戻す",
            // 外す前の設定を丸ごと書き戻すと、その間の編集や別の取り外しが消える。
            // 今の設定に、外した 1 件だけを元の位置へ差し戻す（もう戻っていれば何もしない）。
            run: () => {
              const current = useGitWorklogStore.getState().configState?.config ?? next;
              if (current.repos.some((entry) => entry.path === removed.path)) return;
              const repos = [...current.repos];
              repos.splice(Math.min(index, repos.length), 0, removed);
              return writeConfig({ ...current, repos }).catch((error) =>
                setToast(`元に戻せませんでした。${errorText(error)}`, "danger"),
              );
            },
          },
        ),
      )
      .catch((error) => setToast(`対象から外せませんでした。${errorText(error)}`, "danger"));
  }

  return (
    <section className="panel git-log-repos" aria-label="対象リポ">
      {config.repos.length > 0 && (
        <ul className="git-log-repo-entries">
          {config.repos.map((entry, index) => (
            <RepoEntryRow
              key={entry.path}
              entry={entry}
              manifestRepo={byPath.get(normalizeRepoPath(entry.path))}
              duplicateOf={duplicateByPath.get(normalizeRepoPath(entry.path))}
              save={(next) =>
                writeConfig({
                  ...config,
                  repos: config.repos.map((current, at) => (at === index ? next : current)),
                })
              }
              remove={() => remove(index)}
            />
          ))}
        </ul>
      )}
      <div className="git-log-repos-actions">
        <Button variant={config.repos.length ? "secondary" : "primary"} compact onClick={addRepo}>
          <IconFolderPlus size={15} aria-hidden="true" />
          リポを追加
        </Button>
        {config.repos.length > 0 && (
          <Button
            variant="ghost"
            compact
            disabled={running}
            onClick={rebuild}
            title="キャッシュを捨てて、全部のリポを読み直します"
          >
            全部を読み直す
          </Button>
        )}
      </div>
    </section>
  );
}

// ---- 画面 -------------------------------------------------------------------------

export function GitWorklogPage({ setToast }: PageProps) {
  const projection = useGitWorklogStore((state) => state.projection);
  const status = useGitWorklogStore((state) => state.status);
  const configState = useGitWorklogStore((state) => state.configState);
  const loadState = useGitWorklogStore((state) => state.loadState);
  const loadError = useGitWorklogStore((state) => state.loadError);
  const filter = useGitWorklogStore((state) => state.filter);
  const setFilter = useGitWorklogStore((state) => state.setFilter);
  const resetFilter = useGitWorklogStore((state) => state.resetFilter);
  const connect = useGitWorklogStore((state) => state.connect);
  const update = useGitWorklogStore((state) => state.update);
  const writeConfig = useGitWorklogStore((state) => state.writeConfig);
  const today = useCurrentLocalDate();

  useEffect(() => connect(), [connect]);

  const config = configState?.config ?? { windowDays: null, repos: [] };
  const hasRepos = config.repos.length > 0;
  const [reposOpenChoice, setReposOpenChoice] = useState<boolean | null>(null);
  // 対象リポが無いうちは、登録の欄を開いておく（最初の一手がそこにある）。
  const reposOpen = reposOpenChoice ?? (configState !== null && !hasRepos);

  // 検索は打ち終わりを待ってから絞り込む（1 文字ごとに全件を数え直さない）。
  const [queryInput, setQueryInput] = useState(filter.query);
  useEffect(() => {
    if (queryInput === filter.query) return;
    const timer = window.setTimeout(() => setFilter({ query: queryInput }), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [queryInput, filter.query, setFilter]);

  const commits = projection?.commits;
  const manifestRepos = useMemo(() => projection?.manifest?.repos ?? [], [projection]);
  const repoById = useMemo(
    () => new Map(manifestRepos.map((repo) => [repo.id, repo])),
    [manifestRepos],
  );
  const authors = useMemo(() => groupAuthors(commits ?? []), [commits]);
  const authorByKey = useMemo(
    () => new Map(authors.map((author) => [author.key, author])),
    [authors],
  );
  const timeline = useMemo(
    () => buildWorklogTimeline(commits ?? [], { repoOrder: manifestRepos.map((repo) => repo.id) }),
    [commits, manifestRepos],
  );
  const visibleDays = useMemo(() => filterWorklogTimeline(timeline, filter), [timeline, filter]);
  const visibleCount = useMemo(() => countTimelineCommits(visibleDays), [visibleDays]);
  const totalCount = commits?.length ?? 0;
  const filterActive = isWorklogFilterActive(filter);

  // 描く量は、並べる物（絞り込み・射影）が変わったら最初の分へ戻る。
  const [budget, setBudget] = useState({ source: visibleDays, commits: RENDER_STEP_COMMITS });
  const renderBudget = budget.source === visibleDays ? budget.commits : RENDER_STEP_COMMITS;
  const renderedDayCount = daysToRender(visibleDays, renderBudget);
  const renderedDays = visibleDays.slice(0, renderedDayCount);
  const hasMoreDays = renderedDayCount < visibleDays.length;
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const sentinel = sentinelRef.current;
    if (!sentinel || !hasMoreDays) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setBudget((current) => ({
            source: visibleDays,
            commits:
              (current.source === visibleDays ? current.commits : RENDER_STEP_COMMITS) +
              RENDER_STEP_COMMITS,
          }));
        }
      },
      { rootMargin: "800px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreDays, renderedDayCount, visibleDays]);

  const errorRepos = manifestRepos.filter((repo) => repo.status === "error");
  const okRepos = manifestRepos.filter((repo) => repo.status === "ok");
  const running = status?.running ?? projection?.updating ?? false;
  const runError = status?.lastRun?.targets.find(
    (target) => target.outcome === "failed" && target.error,
  )?.error;

  function toggle(key: "repoIds" | "authorKeys", value: string) {
    const current = filter[key];
    setFilter({
      [key]: current.includes(value)
        ? current.filter((item) => item !== value)
        : [...current, value],
    });
  }

  function clearFilter() {
    setQueryInput("");
    resetFilter();
  }

  async function addRepo() {
    try {
      const chosen = await workspaceApi.chooseDirectory("git リポのフォルダーを選ぶ");
      if (chosen.canceled || !chosen.path) return;
      const chosenPath = chosen.path;
      if (
        config.repos.some((repo) => normalizeRepoPath(repo.path) === normalizeRepoPath(chosenPath))
      ) {
        setToast("そのフォルダーはもう対象に入っています。", "info");
        return;
      }
      await writeConfig({
        ...config,
        repos: [...config.repos, { path: chosenPath, name: null, hostKind: null, baseUrl: null }],
      });
      setReposOpenChoice(true);
    } catch (error) {
      setToast(`リポを追加できませんでした。${errorText(error)}`, "danger");
    }
  }

  // 行は memo で描き直しを省くので、渡す関数は同じ物のままにする。
  const setToastRef = useRef(setToast);
  useEffect(() => {
    setToastRef.current = setToast;
  }, [setToast]);
  const copyHash = useCallback((hash: string) => {
    void workspaceApi
      .copyText(hash)
      .then(() => setToastRef.current("ハッシュをコピーしました。", "success"));
  }, []);

  const showTimeline = totalCount > 0;
  return (
    <div className="page git-log-page">
      <PageHeader route="git-log">
        <Button variant="secondary" onClick={() => void update()} disabled={running || !hasRepos}>
          <IconRefresh
            size={15}
            aria-hidden="true"
            className={running ? "is-spinning" : undefined}
          />
          {running ? "更新中…" : "更新"}
        </Button>
        <Button
          variant="secondary"
          aria-expanded={reposOpen}
          onClick={() => setReposOpenChoice(!reposOpen)}
        >
          対象リポ
          {reposOpen ? (
            <IconChevronDown size={15} aria-hidden="true" />
          ) : (
            <IconChevronRight size={15} aria-hidden="true" />
          )}
        </Button>
      </PageHeader>

      {reposOpen && (
        <RepoPanel
          config={config}
          manifestRepos={manifestRepos}
          duplicates={projection?.manifest?.duplicates ?? []}
          addRepo={() => void addRepo()}
          writeConfig={writeConfig}
          rebuild={() => void update({ force: true })}
          running={running}
          setToast={setToast}
        />
      )}

      {configState?.error && (
        <p className="git-log-notice is-error" role="alert">
          <IconAlertTriangle size={14} aria-hidden="true" />
          {configState.error} 対象リポを追加し直すと、設定を書き直します。
        </p>
      )}
      {runError && (
        <p className="git-log-notice is-error" role="status">
          <IconAlertTriangle size={14} aria-hidden="true" />
          更新できませんでした。{runError}
        </p>
      )}
      {!reposOpen &&
        errorRepos.map((repo) => (
          <p key={repo.id || repo.path} className="git-log-notice">
            <IconAlertTriangle size={14} aria-hidden="true" />
            <strong>{repo.name}</strong>
            {repo.error}
          </p>
        ))}

      {showTimeline && (
        <div className="panel git-log-filters">
          <div className="git-log-filter-row">
            <label className="git-log-search">
              <IconSearch size={15} aria-hidden="true" />
              <input
                type="search"
                value={queryInput}
                onChange={(event) => setQueryInput(event.target.value)}
                placeholder="件名・本文・ハッシュ・ブランチでさがす"
                aria-label="コミットをさがす"
              />
            </label>
            <label className="toggle git-log-merge-toggle">
              <input
                type="checkbox"
                checked={filter.showMerges}
                onChange={(event) => setFilter({ showMerges: event.target.checked })}
              />
              マージを表示
            </label>
            <span className="git-log-count git-log-result-count" role="status">
              {filterActive ? `${visibleCount} / ${totalCount} 件` : `${totalCount} 件`}
            </span>
            {filterActive && (
              <Button variant="ghost" compact onClick={clearFilter}>
                絞り込みを解除
              </Button>
            )}
          </div>
          {okRepos.length > 1 && (
            <div className="git-log-chips" role="group" aria-label="リポで絞り込み">
              {okRepos.map((repo) => (
                <button
                  key={repo.id}
                  type="button"
                  className={`git-log-chip${filter.repoIds.includes(repo.id) ? " is-active" : ""}`}
                  aria-pressed={filter.repoIds.includes(repo.id)}
                  onClick={() => toggle("repoIds", repo.id)}
                >
                  {repo.name}
                </button>
              ))}
            </div>
          )}
          {authors.length > 1 && (
            <div className="git-log-chips" role="group" aria-label="作者で絞り込み">
              {authors.map((author) => (
                <button
                  key={author.key}
                  type="button"
                  className={`git-log-chip${filter.authorKeys.includes(author.key) ? " is-active" : ""}`}
                  aria-pressed={filter.authorKeys.includes(author.key)}
                  title={author.email || undefined}
                  style={
                    {
                      "--git-log-author": `var(--color-chart-${author.colorIndex + 1})`,
                    } as CSSProperties
                  }
                  onClick={() => toggle("authorKeys", author.key)}
                >
                  <span className="git-log-author-dot" aria-hidden="true" />
                  {author.name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {loadState === "loading" && !projection ? (
        <div className="empty-state" role="status">
          <span className="spinner" />
        </div>
      ) : loadState === "error" && !projection ? (
        <div className="empty-state" role="alert">
          <strong>作業ログを読めませんでした。{loadError}</strong>
          <Button variant="secondary" compact onClick={() => void update()}>
            読み直す
          </Button>
        </div>
      ) : !showTimeline ? (
        <div className="empty-state" role="status">
          {!hasRepos ? (
            <strong>リポを追加すると、コミットが日ごとに並びます</strong>
          ) : running ? (
            <>
              <span className="spinner" />
              <strong>リポを読んでいます</strong>
            </>
          ) : projection?.state === "unsupported-schema" || projection?.state === "invalid" ? (
            <>
              <strong>キャッシュを読めません。読み直すと作り直します</strong>
              <Button variant="secondary" compact onClick={() => void update({ force: true })}>
                全部を読み直す
              </Button>
            </>
          ) : (
            <strong>直近 {config.windowDays ?? 90} 日のコミットはありません</strong>
          )}
        </div>
      ) : visibleDays.length === 0 ? (
        <div className="empty-state" role="status">
          <strong>条件に合うコミットがありません</strong>
          <Button variant="secondary" compact onClick={clearFilter}>
            絞り込みを解除
          </Button>
        </div>
      ) : (
        <div className="git-log-timeline">
          {renderedDays.map((day) => (
            <DaySection
              key={day.day}
              day={day}
              today={today}
              repoById={repoById}
              authorByKey={authorByKey}
              copyHash={copyHash}
            />
          ))}
          {hasMoreDays && <div ref={sentinelRef} className="git-log-more" aria-hidden="true" />}
        </div>
      )}
    </div>
  );
}
