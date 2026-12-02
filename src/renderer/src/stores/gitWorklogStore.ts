import { create } from "zustand";

import type {
  GitWorklogCheckoutRequest,
  GitWorklogCheckoutResult,
  GitWorklogConfig,
  GitWorklogConfigState,
  GitWorklogFetchResult,
  GitWorklogProjection,
  GitWorklogRepoBranches,
  GitWorklogStatus,
} from "../../../shared/ipc/contracts";
import { EMPTY_WORKLOG_FILTER, type WorklogFilter } from "../features/workspace/lib/gitWorklogView";
import { gitWorklogApi } from "../services/gitWorklogApi";

type LoadState = "idle" | "loading" | "success" | "error";

interface GitWorklogState {
  projection: GitWorklogProjection | null;
  status: GitWorklogStatus | null;
  configState: GitWorklogConfigState | null;
  loadState: LoadState;
  loadError: string;
  /** リモート取得（git fetch）が進行中か（#885）。 */
  fetching: boolean;
  /** 絞り込みは画面を離れても保つ（別の画面から戻ったときに続きから読める）。 */
  filter: WorklogFilter;
  setFilter(patch: Partial<WorklogFilter>): void;
  resetFilter(): void;
  /** 広げて読むリポの列（null なら全部の列を同じ幅で並べる）。絞り込みと同じく画面を離れても保つ。 */
  focusedRepoId: string | null;
  setFocusedRepo(repoId: string | null): void;
  /**
   * 画面を出すときに呼ぶ。今ある射影をすぐ読み、裏の更新を頼み、更新が終わったら読み直す。
   * 返り値は購読の解除。
   */
  connect(): () => void;
  /** 更新を頼む。force は全部の作り直し。 */
  update(options?: { force?: boolean }): Promise<void>;
  /** リモートを fetch してから射影を読み直す（#885）。repoPath を省くと対象リポすべて。 */
  fetchAndUpdate(repoPath?: string): Promise<GitWorklogFetchResult>;
  /** リポ 1 件のブランチ一覧と作業ツリー安全状態を読む（#885）。 */
  listBranches(repoPath: string): Promise<GitWorklogRepoBranches>;
  /** ブランチを切り替えて射影を読み直す（#885）。 */
  checkoutBranch(request: GitWorklogCheckoutRequest): Promise<GitWorklogCheckoutResult>;
  /** 対象リポの設定を書く（本体が裏で更新を始める）。失敗は投げる（入力は呼び出し側が保つ）。 */
  writeConfig(config: GitWorklogConfig): Promise<void>;
}

/** Electron の IPC が付ける頭（「Error invoking remote method '…': Error: 」）を外し、理由だけを見せる。 */
const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/,
    "",
  );

export const useGitWorklogStore = create<GitWorklogState>((set, get) => {
  /** 後から始めた読み込みだけを反映する（更新の前後の読み込みが前後して届いても古い方で上書きしない）。 */
  let readSequence = 0;

  async function readProjection(): Promise<void> {
    const sequence = ++readSequence;
    try {
      const projection = await gitWorklogApi.read();
      if (sequence !== readSequence) return;
      set({ projection, loadState: "success", loadError: "" });
    } catch (error) {
      if (sequence !== readSequence) return;
      set({ loadState: "error", loadError: errorText(error) });
    }
  }

  async function readConfig(): Promise<void> {
    try {
      set({ configState: await gitWorklogApi.readConfig() });
    } catch {
      // 設定を読めなくても、タイムラインは今ある射影で出す。
    }
  }

  return {
    projection: null,
    status: null,
    configState: null,
    loadState: "idle",
    loadError: "",
    fetching: false,
    filter: EMPTY_WORKLOG_FILTER,
    setFilter: (patch) => set((state) => ({ filter: { ...state.filter, ...patch } })),
    resetFilter: () => set({ filter: EMPTY_WORKLOG_FILTER }),
    focusedRepoId: null,
    setFocusedRepo: (repoId) => set({ focusedRepoId: repoId }),
    connect() {
      if (get().loadState === "idle") set({ loadState: "loading" });
      void readProjection();
      void readConfig();
      const unsubscribe = gitWorklogApi.onChanged((status) => {
        const wasRunning = get().status?.running ?? false;
        set({ status });
        // 更新が終わったら、作り直された射影を読み直す。
        if (!status.running && wasRunning) void readProjection();
      });
      void get().update();
      return unsubscribe;
    },
    async update(options) {
      try {
        // 走り始めは通知でも届くが、通知より先に押した直後の表示を変える。
        set((state) => ({ status: state.status ? { ...state.status, running: true } : null }));
        const status = await gitWorklogApi.update(options);
        set({ status });
        await readProjection();
      } catch (error) {
        set((state) => ({
          status: state.status ? { ...state.status, running: false } : null,
          loadState: state.projection ? state.loadState : "error",
          loadError: errorText(error),
        }));
      }
    },
    async fetchAndUpdate(repoPath) {
      set({ fetching: true });
      try {
        const result = await gitWorklogApi.fetch(repoPath ? { repoPath } : undefined);
        set({ status: result.status });
        await readProjection();
        return result;
      } finally {
        set({ fetching: false });
      }
    },
    listBranches(repoPath) {
      return gitWorklogApi.listBranches(repoPath);
    },
    async checkoutBranch(request) {
      const result = await gitWorklogApi.checkout(request);
      if (result.ok) {
        if (result.status) set({ status: result.status });
        await readProjection();
      }
      return result;
    },
    async writeConfig(config) {
      const configState = await gitWorklogApi.writeConfig(config);
      set({ configState });
      // 設定を書くと本体が裏で更新する。終わりは通知で届くが、取りこぼしても読めるよう状態も確かめる。
      const status = await gitWorklogApi.status();
      set({ status });
      if (!status.running) await readProjection();
    },
  };
});
