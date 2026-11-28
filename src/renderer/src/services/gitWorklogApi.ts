import type { GitWorklogConfig, GitWorklogStatus } from "../../../shared/ipc/contracts";

function desktopApi() {
  return window.api;
}

export const gitWorklogApi = {
  read() {
    return desktopApi().gitWorklog.read();
  },
  status() {
    return desktopApi().gitWorklog.status();
  },
  update(options?: { force?: boolean }) {
    return desktopApi().gitWorklog.update(options);
  },
  readConfig() {
    return desktopApi().gitWorklog.readConfig();
  },
  writeConfig(config: GitWorklogConfig) {
    return desktopApi().gitWorklog.writeConfig(config);
  },
  onChanged(callback: (status: GitWorklogStatus) => void) {
    return desktopApi().gitWorklog.onChanged(callback);
  },
};
