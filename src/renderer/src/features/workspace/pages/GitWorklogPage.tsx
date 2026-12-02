import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClipboardText,
  IconFolderPlus,
  IconFolderShare,
  IconGitBranch,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconTag,
  IconX,
} from "@tabler/icons-react";

import type {
  GitWorklogBranchEntry,
  GitWorklogCheckoutRequest,
  GitWorklogCheckoutResult,
  GitWorklogCommit,
  GitWorklogConfig,
  GitWorklogFetchItemResult,
  GitWorklogFetchResult,
  GitWorklogManifestRepo,
  GitWorklogRepoBranches,
  GitWorklogRepoEntry,
  GitWorklogStatus,
} from "../../../../../shared/ipc/contracts";
import { workspaceApi } from "../../../services/workspaceApi";
import { useGitWorklogStore } from "../../../stores/gitWorklogStore";
import { Button, PageHeader } from "../components/common";
import { useCurrentLocalDate } from "../lib/currentLocalDate";
import {
  COMMIT_MESSAGE_RULE,
  GRAPH_MAX_COLUMNS,
  buildWorklogTimeline,
  commitAgents,
  commitTimeMs,
  countTimelineCommits,
  createWorklogMatcher,
  daysToRender,
  displayBody,
  findWorklogHead,
  isWorklogFilterActive,
  laneTemplate,
  linkifyWorklogText,
  normalizeRepoPath,
  parseWorklogBody,
  refLabels,
  repoFolderName,
  themeRepoCandidates,
  worklogLocalTime,
  type GraphRow,
  type GraphSegment,
  type ThemeRepoCandidate,
  type WorklogAgent,
  type WorklogBodyBlock,
  type WorklogBodyList,
  type WorklogChangeTotals,
  type WorklogDay,
  type WorklogHead,
  type WorklogLaneDay,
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

/** 同じ幅の列で使う短い数（1,234 → 1.2k）。 */
function shortCount(value: number): string {
  if (value < 1000) return String(value);
  if (value < 10_000) return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return `${Math.round(value / 1000)}k`;
}

function ChangeSize({
  totals,
  compact = false,
}: {
  totals: WorklogChangeTotals | null;
  compact?: boolean;
}) {
  if (!totals) {
    return (
      <span className="git-log-change is-empty" aria-label="変更量なし">
        —
      </span>
    );
  }
  const lines = totals.added + totals.deleted;
  const width = Math.round(changeWeight(lines) * 100);
  const addedShare = lines > 0 ? totals.added / lines : 0;
  return (
    <span
      className="git-log-change"
      title={`${totals.files} ファイル、${totals.added} 行追加、${totals.deleted} 行削除`}
    >
      {/* 棒の長さは量（対数）、緑と赤の割合は追加と削除の比。 */}
      <span className="git-log-change-bar" aria-hidden="true">
        <span style={{ width: `${width}%` }}>
          <span className="is-added" style={{ width: `${addedShare * 100}%` }} />
          <span className="is-deleted" />
        </span>
      </span>
      <span className={`git-log-change-added${totals.added === 0 ? " is-zero" : ""}`}>
        +{compact ? shortCount(totals.added) : totals.added}
      </span>
      <span className={`git-log-change-deleted${totals.deleted === 0 ? " is-zero" : ""}`}>
        −{compact ? shortCount(totals.deleted) : totals.deleted}
      </span>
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

// ---- 本文（見出しの節・箇条書き） ------------------------------------------------------

interface TextContext {
  commit: GitWorklogCommit;
  target: WorklogLinkTarget | undefined;
}

/** 文の中の `コード` を分け、残りを参照リンクにする。 */
function InlineText({ text, commit, target }: TextContext & { text: string }) {
  // 捕まえる組つきの split なので、奇数番目が `…` の中身。
  const parts = text.split(/`([^`\n]+)`/);
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <code key={index}>{part}</code>
        ) : part ? (
          <LinkedText key={index} text={part} commit={commit} target={target} />
        ) : null,
      )}
    </>
  );
}

function BodyList({ list, ...context }: TextContext & { list: WorklogBodyList }) {
  const items = list.items.map((item, index) => (
    <li key={index}>
      <InlineText text={item.text} {...context} />
      {item.children && <BodyList list={item.children} {...context} />}
    </li>
  ));
  return list.ordered ? (
    <ol className="git-log-body-list">{items}</ol>
  ) : (
    <ul className="git-log-body-list">{items}</ul>
  );
}

function BodyBlocks({ blocks, ...context }: TextContext & { blocks: readonly WorklogBodyBlock[] }) {
  return (
    <>
      {blocks.map((block, index) =>
        block.type === "list" ? (
          <BodyList key={index} list={block} {...context} />
        ) : block.type === "code" ? (
          <pre key={index} className="git-log-body-code">
            <code>{block.text}</code>
          </pre>
        ) : (
          <p key={index} className="git-log-body-text">
            <InlineText text={block.text} {...context} />
          </p>
        ),
      )}
    </>
  );
}

/**
 * コミットの本文。書き方（COMMIT_MESSAGE_RULE）の見出しは、種類ごとに色を分けた枠に入れる。
 * 見出しの無い本文（前の記録）は、箇条書きだけを箇条書きとして出す。
 */
function CommitBody({
  body,
  truncated,
  ...context
}: TextContext & { body: string; truncated: boolean }) {
  const sections = useMemo(() => parseWorklogBody(body), [body]);
  return (
    <div className="git-log-body">
      {sections.map((section, index) =>
        section.label === null ? (
          <BodyBlocks key={index} blocks={section.blocks} {...context} />
        ) : (
          <section
            key={index}
            className={`git-log-body-section is-${section.kind ?? "other"}`}
            aria-label={section.label}
          >
            <h3 className="git-log-body-label">{section.label}</h3>
            <BodyBlocks blocks={section.blocks} {...context} />
          </section>
        ),
      )}
      {truncated && <p className="git-log-truncated">（以下省略）</p>}
    </div>
  );
}

// ---- 枝の図 ----------------------------------------------------------------------

/** 列の幅の種類：広げた列・同じ幅の列・細い列。行に載せる物と、枝の図の列の上限が変わる。 */
type LaneMode = keyof typeof GRAPH_MAX_COLUMNS;

/** 列 1 本の幅と、行の 1 行目の高さ（点はその真ん中）。CSS の .git-log-row-line と揃える。 */
const GRAPH_COLUMN_PX = 14;
const GRAPH_ROW_PX = 30;
const GRAPH_MID_PX = GRAPH_ROW_PX / 2;

const graphColor = (index: number): string => `var(--color-chart-${(index % 6) + 1})`;
const columnX = (column: number, max: number): number =>
  Math.min(column, max - 1) * GRAPH_COLUMN_PX + GRAPH_COLUMN_PX / 2;

function segmentPath(segment: GraphSegment, y1: number, y2: number, max: number): string {
  const x1 = columnX(segment.from, max);
  const x2 = columnX(segment.to, max);
  if (x1 === x2) return `M${x1} ${y1}L${x2} ${y2}`;
  const mid = (y1 + y2) / 2;
  return `M${x1} ${y1}C${x1} ${mid} ${x2} ${mid} ${x2} ${y2}`;
}

/** 行の下へ続く線（行が開いて高くなっても、次の行まで途切れさせない）。 */
function GraphThrough({
  segments,
  top,
  max,
}: {
  segments: readonly GraphSegment[];
  top: number;
  max: number;
}) {
  return (
    <>
      {segments.map((segment) => (
        <span
          key={segment.from}
          className="git-log-graph-through"
          style={{
            left: columnX(segment.from, max) - 1,
            top,
            background: graphColor(segment.color),
          }}
        />
      ))}
    </>
  );
}

/** 行の上から入ってくる列（作業の切れ目の間に、そのまま線を通す）。 */
function columnsAbove(graph: GraphRow): GraphSegment[] {
  const seen = new Map<number, GraphSegment>();
  for (const segment of graph.top) {
    if (!seen.has(segment.from)) seen.set(segment.from, { ...segment, to: segment.from });
  }
  return [...seen.values()];
}

function GraphGutter({ graph, hollow, max }: { graph: GraphRow; hollow: boolean; max: number }) {
  const width = Math.min(graph.width, max) * GRAPH_COLUMN_PX;
  const x = columnX(graph.column, max);
  return (
    <span className="git-log-graph" aria-hidden="true">
      <svg width={width} height={GRAPH_ROW_PX} viewBox={`0 0 ${width} ${GRAPH_ROW_PX}`}>
        {graph.top.map((segment, index) => (
          <path
            key={`t${index}`}
            d={segmentPath(segment, 0, GRAPH_MID_PX, max)}
            style={{ stroke: graphColor(segment.color) }}
          />
        ))}
        {graph.bottom.map((segment, index) => (
          <path
            key={`b${index}`}
            d={segmentPath(segment, GRAPH_MID_PX, GRAPH_ROW_PX, max)}
            style={{ stroke: graphColor(segment.color) }}
          />
        ))}
        <circle
          cx={x}
          cy={GRAPH_MID_PX}
          r={hollow ? 4 : 4.5}
          className={hollow ? "is-head" : undefined}
          style={{
            stroke: graphColor(graph.color),
            fill: hollow ? undefined : graphColor(graph.color),
          }}
        />
      </svg>
      <GraphThrough segments={graph.through} top={GRAPH_ROW_PX} max={max} />
    </span>
  );
}

// ---- 1 行 -------------------------------------------------------------------------

/** 名札を出す順。名前の分かる今の場所・ローカルのブランチを先に、決めきれない HEAD は最後に。 */
const REF_PRIORITY = { head: 0, branch: 1, tag: 2, remote: 3 } as const;
/** 1 行に出す名札の数（列の幅ごと）。残りは「+N」にまとめ、名前は title で読める。 */
const REF_LIMIT: Record<LaneMode, number> = { focused: 3, even: 1, narrow: 0 };

function RefLabels({
  decorations,
  color,
  limit,
}: {
  decorations: readonly string[];
  color: number;
  limit: number;
}) {
  const labels = refLabels(decorations).sort(
    (a, b) =>
      Number(a.name === "HEAD") - Number(b.name === "HEAD") ||
      REF_PRIORITY[a.kind] - REF_PRIORITY[b.kind],
  );
  if (labels.length === 0 || limit === 0) return null;
  const hidden = labels.slice(limit);
  return (
    <>
      {labels.slice(0, limit).map((label) => (
        <span
          key={`${label.kind}:${label.name}`}
          className={`git-log-ref is-${label.kind}`}
          style={{ "--git-log-ref": graphColor(color) } as CSSProperties}
          title={
            label.kind === "head"
              ? `今いる場所（HEAD）${label.name === "HEAD" ? "" : `: ${label.name}`}`
              : label.kind === "remote"
                ? `リモートのブランチ ${label.name}`
                : label.kind === "tag"
                  ? `タグ ${label.name}`
                  : `ブランチ ${label.name}${label.remotes.length ? `（${label.remotes.join("・")} と同じ位置）` : ""}`
          }
        >
          {label.kind === "tag" ? (
            <IconTag size={11} aria-hidden="true" />
          ) : label.kind !== "remote" && label.name !== "HEAD" ? (
            <IconGitBranch size={11} aria-hidden="true" />
          ) : null}
          <span className="git-log-ref-name">{label.name}</span>
          {label.remotes.map((remote) => (
            <span key={remote} className="git-log-ref-remote">
              {remote}
            </span>
          ))}
        </span>
      ))}
      {hidden.length > 0 && (
        <span
          className="git-log-ref-more"
          title={hidden.map((label) => label.name).join("、")}
        >{`+${hidden.length}`}</span>
      )}
    </>
  );
}

function AgentBadge({ agent }: { agent: WorklogAgent }) {
  return (
    <span
      className="git-log-agent"
      title={`書いた AI: ${agent.name}`}
      style={{ "--git-log-agent": graphColor(agent.colorIndex) } as CSSProperties}
    >
      <span className="git-log-agent-dot" aria-hidden="true" />
      <span className="git-log-agent-label">{agent.label}</span>
    </span>
  );
}

const CommitRow = memo(function CommitRow({
  commit,
  graph,
  gapBefore,
  mode,
  target,
  copyHash,
  onActivate,
}: {
  commit: GitWorklogCommit;
  graph: GraphRow;
  gapBefore: boolean;
  mode: LaneMode;
  target: WorklogLinkTarget | undefined;
  copyHash(hash: string): void;
  onActivate(): void;
}) {
  const [open, setOpen] = useState(false);
  const { time } = worklogLocalTime(commitTimeMs(commit));
  const authoredMs = Date.parse(commit.authorDate);
  const authored =
    open && !Number.isNaN(authoredMs) && Math.abs(authoredMs - commitTimeMs(commit)) >= 60_000
      ? worklogLocalTime(authoredMs)
      : null;
  const authoredAt = authored ? `${authored.day} ${authored.time}` : "";
  const agents = commitAgents(commit);
  const body = open ? displayBody(commit.body) : "";
  const isHead = commit.decorations.includes("HEAD");
  const max = GRAPH_MAX_COLUMNS[mode];
  return (
    <>
      {/* 作業の切れ目（前の行から 60 分以上さかのぼる）。線は切らずに間だけ空ける。 */}
      {gapBefore && (
        <li className="git-log-gap" aria-hidden="true">
          <span className="git-log-graph">
            <GraphThrough segments={columnsAbove(graph)} top={0} max={max} />
          </span>
        </li>
      )}
      <li className={`git-log-row${commit.isMerge ? " is-merge" : ""}${open ? " is-open" : ""}`}>
        <GraphGutter graph={graph} hollow={isHead} max={max} />
        <div className="git-log-row-line">
          <button
            type="button"
            className="git-log-row-toggle"
            aria-expanded={open}
            aria-label={`${time} ${commit.subject || "（件名なし）"}`}
            onClick={() => {
              setOpen((current) => !current);
              onActivate();
            }}
          >
            <span className="git-log-time">{time}</span>
          </button>
          <span className="git-log-subject">
            <RefLabels
              decorations={commit.decorations}
              color={graph.color}
              limit={REF_LIMIT[mode]}
            />
            {commit.isRevert && <span className="git-log-badge">打ち消し</span>}
            {commit.cherryPickedFrom && <span className="git-log-badge">cherry-pick</span>}
            <span className="git-log-subject-text" title={commit.subject}>
              {commit.subject ? (
                <LinkedText text={commit.subject} commit={commit} target={target} />
              ) : (
                "（件名なし）"
              )}
            </span>
          </span>
          <span className="git-log-agents">
            {agents.map((agent) => (
              <AgentBadge key={agent.key} agent={agent} />
            ))}
          </span>
          <ChangeSize totals={commit.changes} compact={mode !== "focused"} />
        </div>
        {open && (
          <div className="git-log-commit-detail">
            {body && (
              <CommitBody
                body={body}
                truncated={commit.bodyTruncated}
                commit={commit}
                target={target}
              />
            )}
            <dl className="git-log-meta">
              {/* 行の時刻はコミット日時。rebase などで書いた時刻と違えば、書いた時刻も出す。 */}
              {authoredAt && (
                <div>
                  <dt>書いた時刻</dt>
                  <dd>{authoredAt}</dd>
                </div>
              )}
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
              {agents.length > 0 && (
                <div>
                  <dt>書いた AI</dt>
                  <dd>{agents.map((agent) => agent.name).join("、")}</dd>
                </div>
              )}
              {commit.branches.length > 0 && (
                <div>
                  <dt>ブランチ</dt>
                  <dd className="git-log-ref-names">
                    {commit.branches.map((name) => (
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
                    {commit.changes.files} ファイル（
                    <span className="git-log-change-added">+{commit.changes.added}</span>{" "}
                    <span className="git-log-change-deleted">−{commit.changes.deleted}</span>
                    {commit.changes.binary > 0 ? `、バイナリ ${commit.changes.binary}` : ""}）
                  </dd>
                </div>
              )}
            </dl>
          </div>
        )}
      </li>
    </>
  );
});

// ---- リポの列 ---------------------------------------------------------------------

const LaneCell = memo(function LaneCell({
  lane,
  target,
  focused,
  narrow,
  copyHash,
  focus,
}: {
  lane: WorklogLaneDay;
  target: WorklogLinkTarget | undefined;
  focused: boolean;
  narrow: boolean;
  copyHash(hash: string): void;
  focus(repoId: string): void;
}) {
  const mode: LaneMode = focused ? "focused" : narrow ? "narrow" : "even";
  const graphWidth =
    Math.min(Math.max(1, ...lane.rows.map((row) => row.graph.width)), GRAPH_MAX_COLUMNS[mode]) *
    GRAPH_COLUMN_PX;
  const activate = useCallback(() => {
    if (narrow) focus(lane.repoId);
  }, [narrow, focus, lane.repoId]);
  return (
    <div
      className={`git-log-lane-cell${focused ? " is-focused" : ""}${narrow ? " is-narrow" : ""}`}
      style={{ "--git-log-graph-w": `${graphWidth}px` } as CSSProperties}
    >
      <ol className="git-log-rows">
        {lane.rows.map((row) => (
          <CommitRow
            key={row.commit.hash}
            commit={row.commit}
            graph={row.graph}
            gapBefore={row.gapBefore}
            mode={mode}
            target={target}
            copyHash={copyHash}
            onActivate={activate}
          />
        ))}
      </ol>
    </div>
  );
});

const DaySection = memo(function DaySection({
  day,
  today,
  repoIds,
  focusedRepoId,
  repoById,
  copyHash,
  focus,
}: {
  day: WorklogDay;
  today: string;
  repoIds: readonly string[];
  focusedRepoId: string | null;
  repoById: Map<string, GitWorklogManifestRepo>;
  copyHash(hash: string): void;
  focus(repoId: string): void;
}) {
  const label = dayLabel(day.day, today);
  const laneById = new Map(day.lanes.map((lane) => [lane.repoId, lane]));
  return (
    <section className="git-log-day" aria-label={label.main}>
      <h2 className="git-log-day-head">
        <span className="git-log-day-label">
          {label.relative && <span className="git-log-day-relative">{label.relative}</span>}
          <span>{label.main}</span>
          <span className="git-log-count">{day.commitCount} 件</span>
        </span>
      </h2>
      <div className="git-log-day-lanes">
        {repoIds.map((repoId) => {
          const lane = laneById.get(repoId);
          if (!lane) return <div key={repoId} className="git-log-lane-cell is-empty" />;
          return (
            <LaneCell
              key={repoId}
              lane={lane}
              target={repoById.get(repoId)}
              focused={focusedRepoId === repoId}
              narrow={focusedRepoId !== null && focusedRepoId !== repoId}
              copyHash={copyHash}
              focus={focus}
            />
          );
        })}
      </div>
    </section>
  );
});

interface OpenBranchPopover {
  repoId: string;
  repoName: string;
  repoPath: string;
  rect: { left: number; bottom: number; width: number };
}

function BranchListButton({
  entry,
  disabled,
  switching,
  onSelect,
}: {
  entry: GitWorklogBranchEntry;
  disabled: boolean;
  switching: boolean;
  onSelect(entry: GitWorklogBranchEntry): void;
}) {
  return (
    <button
      type="button"
      className={`git-log-branch-item${entry.current ? " is-current" : ""}${
        entry.kind === "remote" ? " is-remote" : ""
      }`}
      disabled={disabled}
      onClick={() => onSelect(entry)}
      title={entry.subject ? `${entry.name} — ${entry.subject}` : entry.name}
    >
      <span className="git-log-branch-item-icon" aria-hidden="true">
        {entry.current ? <IconCheck size={14} /> : <IconGitBranch size={14} />}
      </span>
      <span className="git-log-branch-item-main">
        <span className="git-log-branch-item-name">{entry.name}</span>
        {entry.subject && <span className="git-log-branch-item-subject">{entry.subject}</span>}
      </span>
      <span className="git-log-branch-item-meta">
        {switching ? (
          "切替中…"
        ) : entry.current ? (
          <span className="git-log-branch-current-tag">現在</span>
        ) : (
          entry.headHash
        )}
      </span>
    </button>
  );
}

function BranchSwitcherPopover({
  target,
  onClose,
  onBranchKnown,
  listBranches,
  fetchAndUpdate,
  checkoutBranch,
  setToast,
}: {
  target: OpenBranchPopover;
  onClose(): void;
  onBranchKnown(repoId: string, branch: string | null): void;
  listBranches(repoPath: string): Promise<GitWorklogRepoBranches>;
  fetchAndUpdate(repoPath?: string): Promise<GitWorklogFetchResult>;
  checkoutBranch(request: GitWorklogCheckoutRequest): Promise<GitWorklogCheckoutResult>;
  setToast: PageProps["setToast"];
}) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [data, setData] = useState<GitWorklogRepoBranches | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [repoFetching, setRepoFetching] = useState(false);
  const [switchingKey, setSwitchingKey] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const next = await listBranches(target.repoPath);
      setData(next);
      onBranchKnown(target.repoId, next.currentBranch);
    } catch (error) {
      setLoadError(errorText(error));
    } finally {
      setLoading(false);
    }
  }, [listBranches, onBranchKnown, target.repoId, target.repoPath]);

  useEffect(() => {
    let active = true;
    void listBranches(target.repoPath)
      .then((next) => {
        if (!active) return;
        setData(next);
        onBranchKnown(target.repoId, next.currentBranch);
      })
      .catch((error) => {
        if (active) setLoadError(errorText(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [listBranches, onBranchKnown, target.repoId, target.repoPath]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const onMouseDown = (event: MouseEvent) => {
      const node = event.target as HTMLElement | null;
      if (!node) return;
      if (popoverRef.current?.contains(node)) return;
      if (node.closest(`[data-branch-trigger="${CSS.escape(target.repoId)}"]`)) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose, target.repoId]);

  async function handleFetchRepo() {
    setRepoFetching(true);
    setActionError("");
    try {
      const result = await fetchAndUpdate(target.repoPath);
      const item = result.results[0];
      if (item && !item.ok) {
        setActionError(item.error ?? "リモートから取得できませんでした。");
      } else if (item?.skipped) {
        setToast(`${target.repoName} はリモート未設定のためローカルのみ更新しました。`, "info");
      } else {
        setToast(`${target.repoName} のリモート情報を取得しました。`, "success");
      }
      await load();
    } catch (error) {
      setActionError(errorText(error));
    } finally {
      setRepoFetching(false);
    }
  }

  async function handleCheckout(entry: GitWorklogBranchEntry) {
    if (!data?.worktree.canCheckout) return;
    const key = `${entry.kind}:${entry.name}`;
    setSwitchingKey(key);
    setActionError("");
    try {
      const result = await checkoutBranch({
        repoPath: target.repoPath,
        branch: entry.name,
        kind: entry.kind,
      });
      if (result.ok) {
        const nextBranch = result.branch ?? entry.shortName;
        onBranchKnown(target.repoId, nextBranch);
        setToast(
          `${target.repoName} のブランチを「${nextBranch}」に切り替えました。`,
          "success",
        );
        onClose();
        return;
      }
      setActionError(result.error ?? "ブランチを切り替えられませんでした。");
      await load();
    } catch (error) {
      setActionError(errorText(error));
      await load();
    } finally {
      setSwitchingKey(null);
    }
  }

  const localNames = useMemo(
    () => new Set((data?.local ?? []).map((entry) => entry.name)),
    [data],
  );
  const remoteOnly = useMemo(
    () => (data?.remote ?? []).filter((entry) => !localNames.has(entry.shortName)),
    [data, localNames],
  );
  const normalizedQuery = query.trim().toLowerCase();
  const matchesQuery = useCallback(
    (entry: GitWorklogBranchEntry) =>
      !normalizedQuery ||
      entry.name.toLowerCase().includes(normalizedQuery) ||
      entry.subject.toLowerCase().includes(normalizedQuery),
    [normalizedQuery],
  );
  const visibleLocal = useMemo(
    () => (data?.local ?? []).filter(matchesQuery),
    [data, matchesQuery],
  );
  const visibleRemote = useMemo(
    () => remoteOnly.filter(matchesQuery),
    [remoteOnly, matchesQuery],
  );
  const totalBranchCount = (data?.local.length ?? 0) + remoteOnly.length;

  const width = 340;
  const margin = 12;
  const maxLeft = Math.max(margin, window.innerWidth - width - margin);
  const left = Math.min(Math.max(margin, target.rect.left), maxLeft);
  const top = Math.min(target.rect.bottom + 6, Math.max(margin, window.innerHeight - 240));
  const maxHeight = Math.max(200, Math.min(460, window.innerHeight - top - margin));

  return createPortal(
    <div
      ref={popoverRef}
      className="git-log-branch-popover"
      role="dialog"
      aria-label={`${target.repoName} のブランチ切り替え`}
      style={{ left: `${left}px`, top: `${top}px`, width: `${width}px`, maxHeight: `${maxHeight}px` }}
    >
      <div className="git-log-branch-popover-head">
        <div className="git-log-branch-popover-title">
          <strong>{target.repoName}</strong>
          {data?.detached && (
            <span className="git-log-branch-detached">
              detached ({data.headHash ?? "HEAD"})
            </span>
          )}
        </div>
        <div className="git-log-branch-popover-actions">
          <Button
            variant="ghost"
            compact
            disabled={repoFetching || switchingKey !== null}
            onClick={() => void handleFetchRepo()}
            title="このリポのリモート情報を取得（git fetch --all --prune）します"
          >
            <IconRefresh
              size={14}
              aria-hidden="true"
              className={repoFetching ? "is-spinning" : undefined}
            />
            {repoFetching ? "取得中…" : "fetch"}
          </Button>
          <button
            type="button"
            className="git-log-icon-button"
            aria-label="閉じる"
            onClick={onClose}
          >
            <IconX size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      {loading && !data ? (
        <div className="git-log-branch-popover-state" role="status">
          <span className="spinner" />
          <span>ブランチを読み込んでいます…</span>
        </div>
      ) : loadError ? (
        <div className="git-log-branch-popover-body">
          <p className="git-log-branch-alert is-error" role="alert">
            <IconAlertTriangle size={14} aria-hidden="true" />
            <span>{loadError}</span>
          </p>
          <Button variant="secondary" compact onClick={() => void load()}>
            読み直す
          </Button>
        </div>
      ) : data ? (
        <div className="git-log-branch-popover-body">
          {!data.worktree.canCheckout && data.worktree.blockedReason && (
            <p className="git-log-branch-alert is-warning" role="status">
              <IconAlertTriangle size={14} aria-hidden="true" />
              <span>{data.worktree.blockedReason}</span>
            </p>
          )}
          {data.worktree.canCheckout && data.worktree.untrackedCount > 0 && (
            <p className="git-log-branch-hint">
              未追跡のファイルが {data.worktree.untrackedCount} 件あります（同名のファイルが無ければ切り替え後も残ります）
            </p>
          )}
          {actionError && (
            <p className="git-log-branch-alert is-error" role="alert">
              <IconAlertTriangle size={14} aria-hidden="true" />
              <span>{actionError}</span>
            </p>
          )}
          {totalBranchCount >= 6 && (
            <label className="git-log-branch-search">
              <IconSearch size={14} aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="ブランチ名で絞り込む"
                aria-label="ブランチ名で絞り込む"
              />
            </label>
          )}
          <div className="git-log-branch-list">
            {visibleLocal.length > 0 && (
              <div className="git-log-branch-group">
                <div className="git-log-branch-group-label">ローカル</div>
                {visibleLocal.map((entry) => {
                  const key = `${entry.kind}:${entry.name}`;
                  return (
                    <BranchListButton
                      key={key}
                      entry={entry}
                      disabled={
                        entry.current ||
                        !data.worktree.canCheckout ||
                        switchingKey !== null ||
                        repoFetching
                      }
                      switching={switchingKey === key}
                      onSelect={(picked) => void handleCheckout(picked)}
                    />
                  );
                })}
              </div>
            )}
            {visibleRemote.length > 0 && (
              <div className="git-log-branch-group">
                <div className="git-log-branch-group-label">リモート（未チェックアウト）</div>
                {visibleRemote.map((entry) => {
                  const key = `${entry.kind}:${entry.name}`;
                  return (
                    <BranchListButton
                      key={key}
                      entry={entry}
                      disabled={
                        !data.worktree.canCheckout ||
                        switchingKey !== null ||
                        repoFetching
                      }
                      switching={switchingKey === key}
                      onSelect={(picked) => void handleCheckout(picked)}
                    />
                  );
                })}
              </div>
            )}
            {visibleLocal.length === 0 && visibleRemote.length === 0 && (
              <p className="git-log-branch-empty">
                {normalizedQuery ? "一致するブランチがありません" : "ブランチが見つかりません"}
              </p>
            )}
          </div>
        </div>
      ) : null}
    </div>,
    document.body,
  );
}

function LaneHeader({
  repoIds,
  focusedRepoId,
  repoById,
  headByRepo,
  liveBranchByRepo,
  countByRepo,
  openBranchRepoId,
  focus,
  onToggleBranchPopover,
}: {
  repoIds: readonly string[];
  focusedRepoId: string | null;
  repoById: Map<string, GitWorklogManifestRepo>;
  headByRepo: Map<string, WorklogHead>;
  liveBranchByRepo: Record<string, string | null>;
  countByRepo: Map<string, number>;
  openBranchRepoId: string | null;
  focus(repoId: string): void;
  onToggleBranchPopover(repo: GitWorklogManifestRepo, anchor: HTMLElement): void;
}) {
  return (
    <div className="git-log-lane-head" role="group" aria-label="リポの列">
      {repoIds.map((repoId) => {
        const repo = repoById.get(repoId);
        const head = headByRepo.get(repoId);
        const currentBranch =
          repoId in liveBranchByRepo ? liveBranchByRepo[repoId] : (head?.branch ?? null);
        const focused = focusedRepoId === repoId;
        const canSwitch = Boolean(repo && repo.status === "ok" && repo.path);
        const popoverOpen = openBranchRepoId === repoId;
        return (
          <div
            key={repoId}
            data-repo-id={repoId}
            className={`git-log-lane-title${focused ? " is-focused" : ""}${
              focusedRepoId !== null && !focused ? " is-narrow" : ""
            }`}
          >
            <button
              type="button"
              className="git-log-lane-focus"
              aria-pressed={focused}
              title={focused ? "全部の列を同じ幅に戻す" : "この列を広げて読む"}
              onClick={() => focus(repoId)}
            >
              <span className="git-log-lane-name">{repo?.name || repoId}</span>
            </button>
            {canSwitch && repo ? (
              <button
                type="button"
                data-branch-trigger={repoId}
                className={`git-log-lane-branch-btn${popoverOpen ? " is-open" : ""}`}
                aria-haspopup="dialog"
                aria-expanded={popoverOpen}
                title={
                  currentBranch
                    ? `今いるブランチ（HEAD）: ${currentBranch} — クリックしてブランチ切り替え / fetch`
                    : "ブランチの確認・切り替え / fetch"
                }
                onClick={(event) => onToggleBranchPopover(repo, event.currentTarget)}
              >
                <IconGitBranch size={12} aria-hidden="true" />
                <span className="git-log-lane-branch-text">{currentBranch ?? "ブランチ"}</span>
                <IconChevronDown size={11} aria-hidden="true" />
              </button>
            ) : currentBranch ? (
              <span
                className="git-log-lane-branch"
                title={`今いるブランチ（HEAD）: ${currentBranch}`}
              >
                <IconGitBranch size={12} aria-hidden="true" />
                {currentBranch}
              </span>
            ) : null}
            <span className="git-log-count">{countByRepo.get(repoId) ?? 0}</span>
          </div>
        );
      })}
    </div>
  );
}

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
  themeNames,
  save,
  remove,
}: {
  entry: GitWorklogRepoEntry;
  manifestRepo: GitWorklogManifestRepo | undefined;
  duplicateOf: string | undefined;
  /** この場所をつないだテーマ。つなぎを外しても対象からは外れない（名前が消えるだけ）。 */
  themeNames: string[] | undefined;
  save(next: GitWorklogRepoEntry): Promise<void>;
  remove(): void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(entry.name ?? "");
  const [hostKind, setHostKind] = useState<string>(entry.hostKind ?? "");
  const [baseUrl, setBaseUrl] = useState(entry.baseUrl ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [exportSaving, setExportSaving] = useState(false);
  const label = entry.name || manifestRepo?.name || repoFolderName(entry.path);

  // 同期フォルダへの書き出し（#854）は、行から 1 回で入れ外しする。
  async function toggleExport(next: boolean) {
    setExportSaving(true);
    try {
      await save({ ...entry, syncExport: next });
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setExportSaving(false);
    }
  }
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
        syncExport: entry.syncExport,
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
          {themeNames && themeNames.length > 0 && <ThemeNames names={themeNames} />}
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
        <label
          className="toggle git-log-repo-entry-export"
          title="同期フォルダの Logs/git に、月ごとの .md と .docx を書き出します"
        >
          <input
            type="checkbox"
            checked={entry.syncExport}
            disabled={exportSaving}
            onChange={(event) => void toggleExport(event.target.checked)}
          />
          Logs に出す
        </label>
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
      {error && !editing && (
        <p className="git-log-form-error" role="alert">
          {error}
        </p>
      )}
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

/** 同期フォルダへの書き出し（#854）の行き先と、この端末が書くか・前回の結果を 1 行で言う。 */
function ExportStatus({
  config,
  status,
}: {
  config: GitWorklogConfig;
  status: GitWorklogStatus | null;
}) {
  const target = status?.exportTarget;
  const chosen = config.repos.filter((entry) => entry.syncExport).length;
  if (!target || chosen === 0) return null;
  const last = status?.lastRun?.export;
  let message: string;
  let isError = false;
  if (!target.directory) {
    message = "書き出すには、設定で Tasken ルート（同期フォルダ）を決めてください。";
    isError = true;
  } else if (!target.writer) {
    message = `この端末は View の書き手ではないので書きません。書き手の端末が ${target.directory} に書きます。`;
  } else if (last?.state === "failed") {
    message = `${target.directory} に書き出せませんでした。${last.error ?? ""}`;
    isError = true;
  } else {
    message =
      `${chosen} 件のリポを ${target.directory} に月ごとに書き出します（.md と M365 向けの .docx）。` +
      (last?.state === "ok"
        ? last.written > 0
          ? `前回は ${last.written} ファイルを書きました。`
          : "前回から変わったファイルはありません。"
        : "");
  }
  return (
    <p className={`git-log-export-status${isError ? " is-error" : ""}`} role="status">
      <IconFolderShare size={14} aria-hidden="true" />
      <span>{message}</span>
    </p>
  );
}

function ThemeNames({ names }: { names: readonly string[] }) {
  return (
    <span className="git-log-theme-names" title={`テーマ: ${names.join("、")}`}>
      {names.map((name) => (
        <span key={name} className="git-log-theme-name">
          {name}
        </span>
      ))}
    </span>
  );
}

/**
 * テーマにつないだリポを、1 回で対象に入れる候補として並べる。対象（repos.json）を自動では追わない
 * （テーマのつなぎを外しても作業ログから消さない）ので、ここは「まだ入れていない物」の一覧になる。
 */
function ThemeRepoCandidates({
  addable,
  missingPath,
  add,
  openTheme,
}: {
  addable: ThemeRepoCandidate[];
  missingPath: ThemeRepoCandidate[];
  add(candidates: ThemeRepoCandidate[]): Promise<void>;
  openTheme(themeId: string): void;
}) {
  const [adding, setAdding] = useState<string | null>(null);
  if (addable.length === 0 && missingPath.length === 0) return null;
  async function run(key: string, candidates: ThemeRepoCandidate[]) {
    setAdding(key);
    try {
      await add(candidates);
    } finally {
      setAdding(null);
    }
  }
  return (
    <div className="git-log-theme-repos" aria-label="テーマにつないだリポ">
      <div className="git-log-theme-repos-head">
        <h3>テーマにつないだリポ</h3>
        {addable.length > 1 && (
          <Button
            variant="ghost"
            compact
            disabled={adding !== null}
            onClick={() => void run("*", addable)}
          >
            <IconPlus size={15} aria-hidden="true" />
            {addable.length} 件とも入れる
          </Button>
        )}
      </div>
      <ul className="git-log-repo-entries">
        {addable.map((candidate) => (
          <li key={candidate.key} className="git-log-repo-entry">
            <div className="git-log-repo-entry-row">
              <div className="git-log-repo-entry-main">
                <strong>{candidate.label}</strong>
                <span className="git-log-repo-entry-path" title={candidate.path ?? ""}>
                  {candidate.path}
                </span>
                <ThemeNames names={candidate.themes.map((theme) => theme.name)} />
              </div>
              <Button
                variant="secondary"
                compact
                disabled={adding !== null}
                onClick={() => void run(candidate.key, [candidate])}
              >
                <IconPlus size={15} aria-hidden="true" />
                対象に入れる
              </Button>
            </div>
          </li>
        ))}
        {missingPath.map((candidate) => (
          <li key={candidate.key} className="git-log-repo-entry is-unavailable">
            <div className="git-log-repo-entry-row">
              <div className="git-log-repo-entry-main">
                <strong>{candidate.label}</strong>
                <span className="git-log-repo-entry-path">この PC の場所が未登録</span>
                <ThemeNames names={candidate.themes.map((theme) => theme.name)} />
              </div>
              <Button
                variant="ghost"
                compact
                title="テーマの編集で、このリポの Local path を登録します"
                onClick={() => openTheme(candidate.themes[0].id)}
              >
                場所を登録
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function RepoPanel({
  config,
  status,
  manifestRepos,
  duplicates,
  themeCandidates,
  addThemeRepos,
  openTheme,
  addRepo,
  writeConfig,
  rebuild,
  running,
  setToast,
}: {
  config: GitWorklogConfig;
  status: GitWorklogStatus | null;
  manifestRepos: GitWorklogManifestRepo[];
  duplicates: Array<{ id: string; path: string; duplicateOf: string }>;
  themeCandidates: ReturnType<typeof themeRepoCandidates>;
  addThemeRepos(candidates: ThemeRepoCandidate[]): Promise<void>;
  openTheme(themeId: string): void;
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
              themeNames={themeCandidates.themesByPath.get(normalizeRepoPath(entry.path))}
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
      <ThemeRepoCandidates
        addable={themeCandidates.addable}
        missingPath={themeCandidates.missingPath}
        add={addThemeRepos}
        openTheme={openTheme}
      />
      <ExportStatus config={config} status={status} />
      <div className="git-log-repos-actions">
        <Button
          variant={config.repos.length || themeCandidates.addable.length ? "secondary" : "primary"}
          compact
          onClick={addRepo}
        >
          <IconFolderPlus size={15} aria-hidden="true" />
          フォルダーから追加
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

export function GitWorklogPage({ setToast, themes, domain, openDrawer }: PageProps) {
  const projection = useGitWorklogStore((state) => state.projection);
  const status = useGitWorklogStore((state) => state.status);
  const configState = useGitWorklogStore((state) => state.configState);
  const loadState = useGitWorklogStore((state) => state.loadState);
  const loadError = useGitWorklogStore((state) => state.loadError);
  const fetching = useGitWorklogStore((state) => state.fetching);
  const filter = useGitWorklogStore((state) => state.filter);
  const setFilter = useGitWorklogStore((state) => state.setFilter);
  const resetFilter = useGitWorklogStore((state) => state.resetFilter);
  const focusedRepoChoice = useGitWorklogStore((state) => state.focusedRepoId);
  const setFocusedRepo = useGitWorklogStore((state) => state.setFocusedRepo);
  const connect = useGitWorklogStore((state) => state.connect);
  const update = useGitWorklogStore((state) => state.update);
  const fetchAndUpdate = useGitWorklogStore((state) => state.fetchAndUpdate);
  const listBranches = useGitWorklogStore((state) => state.listBranches);
  const checkoutBranch = useGitWorklogStore((state) => state.checkoutBranch);
  const writeConfig = useGitWorklogStore((state) => state.writeConfig);
  const today = useCurrentLocalDate();
  const [openBranchPopover, setOpenBranchPopover] = useState<OpenBranchPopover | null>(null);
  const [liveBranchByRepo, setLiveBranchByRepo] = useState<Record<string, string | null>>({});
  const [fetchErrors, setFetchErrors] = useState<GitWorklogFetchItemResult[]>([]);
  const handleBranchKnown = useCallback((repoId: string, branch: string | null) => {
    setLiveBranchByRepo((current) =>
      current[repoId] === branch ? current : { ...current, [repoId]: branch },
    );
  }, []);

  useEffect(() => connect(), [connect]);

  const config = configState?.config ?? { windowDays: null, repos: [] };
  const hasRepos = config.repos.length > 0;
  const [reposOpenChoice, setReposOpenChoice] = useState<boolean | null>(null);
  // 対象リポが無いうちは、登録の欄を開いておく（最初の一手がそこにある）。
  const reposOpen = reposOpenChoice ?? (configState !== null && !hasRepos);
  const themeCandidates = useMemo(
    () =>
      themeRepoCandidates({
        themes,
        contexts: domain.repository_contexts,
        configuredPaths: config.repos.map((entry) => entry.path),
      }),
    [themes, domain.repository_contexts, config.repos],
  );

  async function addThemeRepos(candidates: ThemeRepoCandidate[]) {
    // 押す間に設定が書き換わっていても、今の設定に足す（同じ場所は二重に入れない）。
    const current = useGitWorklogStore.getState().configState?.config ?? config;
    const known = new Set(current.repos.map((entry) => normalizeRepoPath(entry.path)));
    const added = candidates.filter(
      (candidate): candidate is ThemeRepoCandidate & { path: string } =>
        candidate.path !== null && !known.has(normalizeRepoPath(candidate.path)),
    );
    if (added.length === 0) return;
    // 最初の 1 件で対象が空でなくなっても、欄は開いたままにする（続けて入れられる）。
    setReposOpenChoice(true);
    try {
      await writeConfig({
        ...current,
        repos: [
          ...current.repos,
          // 名前とホストは読み取り器に任せる（remote から決まる）。違えば行の「編集」で直す。
          ...added.map((candidate) => ({
            path: candidate.path,
            name: null,
            hostKind: null,
            baseUrl: null,
            syncExport: false,
          })),
        ],
      });
      setToast(
        added.length === 1
          ? `${added[0].label} を対象に入れました。`
          : `${added.length} 件のリポを対象に入れました。`,
        "success",
      );
    } catch (error) {
      setToast(`対象に入れられませんでした。${errorText(error)}`, "danger");
    }
  }

  function openTheme(themeId: string) {
    const theme = themes.find((entry) => entry.id === themeId);
    if (theme) openDrawer({ type: "theme", mode: "edit", entity: theme });
  }

  // 検索は打ち終わりを待ってから絞り込む（1 文字ごとに全件を数え直さない）。
  const [queryInput, setQueryInput] = useState(filter.query);
  useEffect(() => {
    if (queryInput === filter.query) return;
    const timer = window.setTimeout(() => setFilter({ query: queryInput }), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [queryInput, filter.query, setFilter]);

  const commits = projection?.commits;
  const manifestRepos = useMemo(() => projection?.manifest?.repos ?? [], [projection]);
  // 参照リンクの行き先。持ち主を省いた別リポの参照（awai#125）は、登録したリポの名前に当たるときだけつなぐ。
  const repoById = useMemo(() => {
    const knownRepos = new Set(manifestRepos.map((repo) => repo.name.toLowerCase()));
    return new Map(manifestRepos.map((repo) => [repo.id, { ...repo, knownRepos }]));
  }, [manifestRepos]);
  const filterActive = isWorklogFilterActive(filter);
  const visibleCommits = useMemo(
    () => (filterActive ? (commits ?? []).filter(createWorklogMatcher(filter)) : (commits ?? [])),
    [commits, filter, filterActive],
  );
  const timeline = useMemo(
    () =>
      buildWorklogTimeline(visibleCommits, {
        repoOrder: manifestRepos.map((repo) => repo.id),
        allCommits: commits ?? [],
      }),
    [visibleCommits, commits, manifestRepos],
  );
  const visibleDays = timeline.days;
  const visibleCount = useMemo(() => countTimelineCommits(visibleDays), [visibleDays]);
  const totalCount = commits?.length ?? 0;
  const countByRepo = useMemo(() => {
    const counts = new Map<string, number>();
    for (const commit of visibleCommits)
      counts.set(commit.repo, (counts.get(commit.repo) ?? 0) + 1);
    return counts;
  }, [visibleCommits]);
  const headByRepo = useMemo(() => {
    const byRepo = new Map<string, GitWorklogCommit[]>();
    for (const commit of commits ?? []) {
      const list = byRepo.get(commit.repo);
      if (list) list.push(commit);
      else byRepo.set(commit.repo, [commit]);
    }
    const heads = new Map<string, WorklogHead>();
    for (const [repoId, list] of byRepo) {
      const head = findWorklogHead(list);
      if (head) heads.set(repoId, head);
    }
    return heads;
  }, [commits]);

  // 広げる列は、その列が今の絞り込みで見えているときだけ効かせる（隠れた列を広げたままにしない）。
  const focusedRepoId =
    focusedRepoChoice !== null && timeline.repoIds.includes(focusedRepoChoice)
      ? focusedRepoChoice
      : null;
  const lanes = laneTemplate(timeline.repoIds, focusedRepoId);
  const focus = useCallback(
    (repoId: string) =>
      setFocusedRepo(useGitWorklogStore.getState().focusedRepoId === repoId ? null : repoId),
    [setFocusedRepo],
  );
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  // 広げた列が画面の外なら、横に送って見せる（幅が変わった後の配置で測る）。
  useEffect(() => {
    if (!focusedRepoId) return;
    const frame = window.requestAnimationFrame(() => {
      const title = scrollerRef.current?.querySelector<HTMLElement>(
        `[data-repo-id="${CSS.escape(focusedRepoId)}"]`,
      );
      title?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusedRepoId]);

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
      // 縦横に回る入れ物の中で読み進めるので、入れ物を基準に先読みする。
      { root: scrollerRef.current, rootMargin: "800px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreDays, renderedDayCount, visibleDays]);

  const errorRepos = manifestRepos.filter((repo) => repo.status === "error");
  const okRepos = manifestRepos.filter((repo) => repo.status === "ok");
  const running = status?.running ?? projection?.updating ?? false;
  const busy = running || fetching;
  const runError = status?.lastRun?.targets.find(
    (target) => target.outcome === "failed" && target.error,
  )?.error;

  const repoNameByPath = useMemo(() => {
    const map = new Map<string, string>();
    for (const repo of manifestRepos) {
      map.set(normalizeRepoPath(repo.path), repo.name || repo.id);
    }
    for (const entry of config.repos) {
      const key = normalizeRepoPath(entry.path);
      if (!map.has(key)) map.set(key, entry.name || repoFolderName(entry.path));
    }
    return map;
  }, [manifestRepos, config.repos]);

  const toggleBranchPopover = useCallback(
    (repo: GitWorklogManifestRepo, anchor: HTMLElement) => {
      setOpenBranchPopover((current) => {
        if (current?.repoId === repo.id) return null;
        const rect = anchor.getBoundingClientRect();
        return {
          repoId: repo.id,
          repoName: repo.name || repo.id,
          repoPath: repo.path,
          rect: { left: rect.left, bottom: rect.bottom, width: rect.width },
        };
      });
    },
    [],
  );

  async function handleRefreshWithFetch() {
    setFetchErrors([]);
    try {
      const { results } = await fetchAndUpdate();
      const failed = results.filter((item) => !item.ok);
      if (failed.length > 0) {
        setFetchErrors(failed);
        const firstName =
          repoNameByPath.get(normalizeRepoPath(failed[0].repoPath)) ??
          repoFolderName(failed[0].repoPath);
        setToast(
          failed.length === 1
            ? `${firstName} のリモート取得に失敗しました。${failed[0].error ?? ""}`
            : `${failed.length} 件のリポでリモート取得に失敗しました（ローカル分は更新済み）。`,
          "warning",
        );
        return;
      }
      const fetchedCount = results.filter((item) => !item.skipped).length;
      setToast(
        fetchedCount > 0
          ? "リモートから最新情報を取得して更新しました。"
          : "作業ログを更新しました。",
        "success",
      );
    } catch (error) {
      setToast(`更新できませんでした。${errorText(error)}`, "danger");
    }
  }

  function toggleRepo(repoId: string) {
    const current = filter.repoIds;
    setFilter({
      repoIds: current.includes(repoId)
        ? current.filter((item) => item !== repoId)
        : [...current, repoId],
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
        repos: [
          ...config.repos,
          { path: chosenPath, name: null, hostKind: null, baseUrl: null, syncExport: false },
        ],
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
  function copyRule() {
    void workspaceApi
      .copyText(COMMIT_MESSAGE_RULE)
      .then(() =>
        setToast("コミットメッセージの書き方をコピーしました。エージェントに渡せます。", "success"),
      )
      .catch((error) => setToast(`コピーできませんでした。${errorText(error)}`, "danger"));
  }

  const showTimeline = totalCount > 0;
  return (
    <div className="page git-log-page">
      <PageHeader route="git-log">
        <Button
          variant="ghost"
          onClick={copyRule}
          title="見出しと箇条書きを、この画面が色分けして読める書き方をコピーします（エージェントに渡す）"
        >
          <IconClipboardText size={15} aria-hidden="true" />
          書き方をコピー
        </Button>
        <Button
          variant="secondary"
          onClick={() => void handleRefreshWithFetch()}
          disabled={busy || !hasRepos}
          title="リモートから最新情報を取得（git fetch）して作業ログを更新します"
        >
          <IconRefresh
            size={15}
            aria-hidden="true"
            className={busy ? "is-spinning" : undefined}
          />
          {fetching ? "取得中…" : running ? "更新中…" : "更新"}
        </Button>
        <Button
          variant="secondary"
          aria-expanded={reposOpen}
          onClick={() => setReposOpenChoice(!reposOpen)}
        >
          対象リポ
          {!reposOpen && themeCandidates.addable.length > 0 && (
            <span
              className="git-log-candidate-count"
              title={`テーマにつないだリポのうち ${themeCandidates.addable.length} 件がまだ対象に入っていません`}
            >
              +{themeCandidates.addable.length}
            </span>
          )}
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
          status={status}
          manifestRepos={manifestRepos}
          duplicates={projection?.manifest?.duplicates ?? []}
          themeCandidates={themeCandidates}
          addThemeRepos={addThemeRepos}
          openTheme={openTheme}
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
      {fetchErrors.length > 0 && (
        <div className="git-log-notice is-warning" role="status">
          <IconAlertTriangle size={14} aria-hidden="true" />
          <span className="git-log-notice-body">
            リモート取得に失敗:{" "}
            {fetchErrors
              .map((item) => {
                const name =
                  repoNameByPath.get(normalizeRepoPath(item.repoPath)) ??
                  repoFolderName(item.repoPath);
                return `${name}（${item.error ?? "失敗"}）`;
              })
              .join(" / ")}
          </span>
          <button
            type="button"
            className="git-log-notice-dismiss"
            aria-label="リモート取得のエラーを閉じる"
            onClick={() => setFetchErrors([])}
          >
            <IconX size={13} aria-hidden="true" />
          </button>
        </div>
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
                  onClick={() => toggleRepo(repo.id)}
                >
                  {repo.name}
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
        <div className="git-log-scroller" ref={scrollerRef}>
          <div
            className="git-log-board"
            style={
              {
                "--git-log-lanes": lanes.columns,
                minWidth: `${lanes.minWidth}px`,
              } as CSSProperties
            }
          >
            <LaneHeader
              repoIds={timeline.repoIds}
              focusedRepoId={focusedRepoId}
              repoById={repoById}
              headByRepo={headByRepo}
              liveBranchByRepo={liveBranchByRepo}
              countByRepo={countByRepo}
              openBranchRepoId={openBranchPopover?.repoId ?? null}
              focus={focus}
              onToggleBranchPopover={toggleBranchPopover}
            />
            {renderedDays.map((day) => (
              <DaySection
                key={day.day}
                day={day}
                today={today}
                repoIds={timeline.repoIds}
                focusedRepoId={focusedRepoId}
                repoById={repoById}
                copyHash={copyHash}
                focus={focus}
              />
            ))}
            {hasMoreDays && <div ref={sentinelRef} className="git-log-more" aria-hidden="true" />}
          </div>
        </div>
      )}
      {openBranchPopover && (
        <BranchSwitcherPopover
          key={openBranchPopover.repoId}
          target={openBranchPopover}
          onClose={() => setOpenBranchPopover(null)}
          onBranchKnown={handleBranchKnown}
          listBranches={listBranches}
          fetchAndUpdate={fetchAndUpdate}
          checkoutBranch={checkoutBranch}
          setToast={setToast}
        />
      )}
    </div>
  );
}
