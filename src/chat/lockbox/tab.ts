/**
 * One tab of the browser at a time has the local data open. The tab that unlocks takes it; the one that had it is told and locks.
 */
const NAME = "chat-lockbox";
let release: (() => void) | null = null;

/** Resolves once this tab holds the data. `lost` is called if another tab takes it later. */
export function holdTab(lost: () => void): Promise<void> {
  releaseTab();
  return new Promise((held, failed) => {
    let mine = true;
    navigator.locks
      .request(NAME, { steal: true }, () => {
        return new Promise<void>((done) => {
          release = () => {
            mine = false;
            done();
          };
          held();
        });
      })
      .catch((e: unknown) => {
        failed(e);
        if (!mine) return;
        mine = false;
        release = null;
        lost();
      });
  });
}

export function releaseTab(): void {
  release?.();
  release = null;
}
